const POLL_MS = Number(process.env.POLL_MS) || 15_000;
const DEADLINE_MS = Number(process.env.DEADLINE_MS) || 3 * 60 * 60_000;
const RETRY_MS = Number(process.env.RETRY_MS) || 5_000;
const POLL_ATTEMPTS = 4;
const STOP_WAIT_MS = Number(process.env.STOP_WAIT_MS) || 2 * 60_000;
const MISSING_GRACE_POLLS = 2;
const LOG_READS = 5;
const LOG_RETRY_MS = Number(process.env.LOG_RETRY_MS) || 10_000;

// pending and fail are final answers about the task; stopped hands the exit code to the caller.
export function taskState(response, container, poll = Infinity) {
  const failure = response.failures?.[0];
  if (failure?.reason === 'MISSING' && poll < MISSING_GRACE_POLLS)
    return { outcome: 'pending', message: 'the task is not visible yet' };
  if (failure)
    return { outcome: 'fail', message: `the task could not be described: ${failure.reason}` };
  const task = response.tasks?.[0];
  if (!task) return { outcome: 'fail', message: 'DescribeTasks returned no task' };
  if (task.lastStatus !== 'STOPPED')
    return { outcome: 'pending', message: `task is ${task.lastStatus}` };
  const found = task.containers?.find((c) => c.name === container);
  const stopped = task.stoppedReason ? ` (${task.stoppedReason})` : '';
  if (!found)
    return {
      outcome: 'fail',
      message: `the task stopped without a ${container} container${stopped}`,
    };
  if (/OutOfMemory/i.test(found.reason ?? '')) {
    return { outcome: 'fail', message: `the container ran out of memory: ${found.reason}` };
  }
  if (found.exitCode === undefined || found.exitCode === null) {
    return {
      outcome: 'fail',
      message: `the container has no exit code: ${found.reason ?? 'no reason given'}${stopped}`,
    };
  }
  return { outcome: 'stopped', exitCode: found.exitCode, reason: found.reason };
}

export async function readLog(aws, taskDefinition, taskArn, container) {
  const definition = taskDefinition.containerDefinitions.find((c) => c.name === container);
  const options = definition?.logConfiguration?.options;
  if (!options) return '';
  const stream = `${options['awslogs-stream-prefix']}/${container}/${taskArn.split('/').pop()}`;
  const lines = [];
  let token;
  for (;;) {
    const page = await aws([
      'logs',
      'get-log-events',
      '--log-group-name',
      options['awslogs-group'],
      '--log-stream-name',
      stream,
      '--start-from-head',
      ...(token ? ['--next-token', token] : []),
    ]);
    lines.push(...(page.events ?? []).map((event) => event.message));
    if (!page.nextForwardToken || page.nextForwardToken === token) return lines.join('\n');
    token = page.nextForwardToken;
  }
}

/**
 * Runs one task, waits for it to stop, prints its log, and lets judgeExit turn the container's
 * exit code and log into a verdict. A task still running at the deadline is stopped and fails.
 * logComplete says whether the log holds everything judgeExit needs, since CloudWatch can lag the stop.
 */
export async function runTask({
  aws,
  cluster,
  taskDefinition,
  container,
  subnets,
  securityGroup,
  judgeExit,
  logComplete = () => true,
  deadlineMs = DEADLINE_MS,
  stopReason,
  sleep,
  log,
  now = Date.now,
}) {
  const network = JSON.stringify({
    awsvpcConfiguration: {
      subnets: subnets.split(',').map((subnet) => subnet.trim()),
      securityGroups: [securityGroup],
      assignPublicIp: 'ENABLED',
    },
  });
  const started = await aws([
    'ecs',
    'run-task',
    '--cluster',
    cluster,
    '--task-definition',
    taskDefinition.taskDefinitionArn,
    '--launch-type',
    'FARGATE',
    '--network-configuration',
    network,
  ]);
  if (started.failures?.length || !started.tasks?.length) {
    const reason = started.failures?.map((f) => f.reason).join(', ') || 'no task returned';
    return { outcome: 'fail', message: `the task failed to start: ${reason}` };
  }
  const taskArn = started.tasks[0].taskArn;
  log(`started ${taskArn}`);

  const deadline = now() + deadlineMs;
  let state;
  for (let poll = 0; ; poll++) {
    let exhausted = false;
    try {
      state = taskState(
        await withRetries(
          () => aws(['ecs', 'describe-tasks', '--cluster', cluster, '--tasks', taskArn]),
          sleep,
        ),
        container,
        poll,
      );
    } catch (error) {
      exhausted = true;
      state = {
        outcome: 'fail',
        message: `could not poll the task after ${POLL_ATTEMPTS} attempts: ${error.message}`,
      };
    }
    const timedOut = state.outcome === 'pending' && now() > deadline;
    if (timedOut) {
      state = {
        outcome: 'fail',
        message: `the task was still running at the ${Math.round(deadlineMs / 60_000)} minute deadline`,
      };
    }
    if (exhausted || timedOut) {
      const failed = await stopTask(aws, cluster, taskArn, stopReason);
      if (failed) state.message += `, and stopping it failed: ${failed}`;
      else {
        state.message += ' and it was stopped';
        await waitStopped({ aws, cluster, taskArn, sleep, now });
      }
      break;
    }
    if (state.outcome !== 'pending') break;
    await sleep(POLL_MS);
  }
  let text = '';
  for (let read = 1; ; read++) {
    try {
      text = await readLog(aws, taskDefinition, taskArn, container);
    } catch (error) {
      log(`could not read the task log: ${error.message}`);
    }
    if (state.outcome !== 'stopped' || logComplete(text) || read >= LOG_READS) break;
    await sleep(LOG_RETRY_MS);
  }
  log(text);
  return state.outcome === 'stopped' ? judgeExit(state.exitCode, state.reason, text) : state;
}

async function stopTask(aws, cluster, taskArn, reason) {
  try {
    await aws(['ecs', 'stop-task', '--cluster', cluster, '--task', taskArn, '--reason', reason]);
    return null;
  } catch (error) {
    return error.message;
  }
}

async function waitStopped({ aws, cluster, taskArn, sleep, now }) {
  const limit = now() + STOP_WAIT_MS;
  while (now() < limit) {
    try {
      const response = await aws([
        'ecs',
        'describe-tasks',
        '--cluster',
        cluster,
        '--tasks',
        taskArn,
      ]);
      if (response.tasks?.[0]?.lastStatus === 'STOPPED') return;
    } catch {
      // the log is still worth reading
    }
    await sleep(POLL_MS);
  }
}

async function withRetries(call, sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= POLL_ATTEMPTS) throw error;
      await sleep(RETRY_MS * attempt);
    }
  }
}
