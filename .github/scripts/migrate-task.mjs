import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const EXIT_INDEX_FAILED = 3;
export const EXIT_ROLES_FAILED = 4;

export const CONTAINER = 'migrate';
const POLL_MS = Number(process.env.POLL_MS) || 15_000;
const DEADLINE_MS = Number(process.env.DEADLINE_MS) || 3 * 60 * 60_000;
const RETRY_MS = Number(process.env.RETRY_MS) || 5_000;
const POLL_ATTEMPTS = 4;
const STOP_WAIT_MS = Number(process.env.STOP_WAIT_MS) || 2 * 60_000;
const MISSING_GRACE_POLLS = 2;

const REGISTER_KEYS = [
  'family',
  'taskRoleArn',
  'executionRoleArn',
  'networkMode',
  'containerDefinitions',
  'volumes',
  'placementConstraints',
  'requiresCompatibilities',
  'cpu',
  'memory',
  'pidMode',
  'ipcMode',
  'proxyConfiguration',
  'inferenceAccelerators',
  'ephemeralStorage',
  'runtimePlatform',
];

export function withImage(taskDefinition, image) {
  const input = Object.fromEntries(
    REGISTER_KEYS.filter((key) => taskDefinition[key] !== undefined).map((key) => [
      key,
      taskDefinition[key],
    ]),
  );
  if (!input.containerDefinitions.some((container) => container.name === CONTAINER)) {
    throw new Error(`${taskDefinition.family} has no container named ${CONTAINER}`);
  }
  input.containerDefinitions = input.containerDefinitions.map((container) =>
    container.name === CONTAINER ? { ...container, image } : container,
  );
  return input;
}

export function judge(response, poll = Infinity) {
  const failure = response.failures?.[0];
  if (failure?.reason === 'MISSING' && poll < MISSING_GRACE_POLLS)
    return { outcome: 'pending', message: 'the task is not visible yet' };
  if (failure)
    return { outcome: 'fail', message: `the task could not be described: ${failure.reason}` };
  const task = response.tasks?.[0];
  if (!task) return { outcome: 'fail', message: 'DescribeTasks returned no task' };
  if (task.lastStatus !== 'STOPPED')
    return { outcome: 'pending', message: `task is ${task.lastStatus}` };
  const container = task.containers?.find((c) => c.name === CONTAINER);
  const stopped = task.stoppedReason ? ` (${task.stoppedReason})` : '';
  if (!container)
    return {
      outcome: 'fail',
      message: `the task stopped without a ${CONTAINER} container${stopped}`,
    };
  if (/OutOfMemory/i.test(container.reason ?? '')) {
    return { outcome: 'fail', message: `the container ran out of memory: ${container.reason}` };
  }
  const { exitCode } = container;
  if (exitCode === undefined || exitCode === null) {
    return {
      outcome: 'fail',
      message: `the container has no exit code: ${container.reason ?? 'no reason given'}${stopped}`,
    };
  }
  if (exitCode === 0) return { outcome: 'pass', message: 'migrate finished' };
  if (exitCode === EXIT_ROLES_FAILED) {
    return {
      outcome: 'warn',
      message: `migrate applied the schema but could not update the job roles (exit ${exitCode})`,
    };
  }
  if (exitCode === EXIT_INDEX_FAILED) {
    return { outcome: 'fail', message: `the cover-thumb index build failed (exit ${exitCode})` };
  }
  return {
    outcome: 'fail',
    message: `migrate exited ${exitCode}${container.reason ? `: ${container.reason}` : ''}`,
  };
}

export async function awsCli(args) {
  const { stdout } = await run('aws', [...args, '--output', 'json'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

export async function readLog(aws, taskDefinition, taskArn) {
  const container = taskDefinition.containerDefinitions.find((c) => c.name === CONTAINER);
  const options = container?.logConfiguration?.options;
  if (!options) return '';
  const stream = `${options['awslogs-stream-prefix']}/${CONTAINER}/${taskArn.split('/').pop()}`;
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

export async function migrateEnvironment({
  aws,
  environment,
  image,
  cluster,
  subnets,
  securityGroup,
  sleep,
  log,
  now = Date.now,
}) {
  const family = `randomify-${environment}-migrate`;
  const current = (await aws(['ecs', 'describe-task-definition', '--task-definition', family]))
    .taskDefinition;
  const dir = await mkdtemp(join(tmpdir(), 'migrate-'));
  let registered;
  try {
    const file = join(dir, 'task-definition.json');
    await writeFile(file, JSON.stringify(withImage(current, image)));
    registered = (
      await aws(['ecs', 'register-task-definition', '--cli-input-json', `file://${file}`])
    ).taskDefinition;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  log(`registered ${registered.taskDefinitionArn}`);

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
    registered.taskDefinitionArn,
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

  const deadline = now() + DEADLINE_MS;
  let verdict;
  for (let poll = 0; ; poll++) {
    let exhausted = false;
    try {
      verdict = judge(
        await withRetries(
          () => aws(['ecs', 'describe-tasks', '--cluster', cluster, '--tasks', taskArn]),
          sleep,
        ),
        poll,
      );
    } catch (error) {
      exhausted = true;
      verdict = {
        outcome: 'fail',
        message: `could not poll the task after ${POLL_ATTEMPTS} attempts: ${error.message}`,
      };
    }
    const timedOut = verdict.outcome === 'pending' && now() > deadline;
    if (timedOut) {
      verdict = {
        outcome: 'fail',
        message: `the task was still running at the ${DEADLINE_MS / 60_000} minute deadline`,
      };
    }
    if (exhausted || timedOut) {
      const failed = await stopTask(aws, cluster, taskArn);
      if (failed) verdict.message += `, and stopping it failed: ${failed}`;
      else {
        verdict.message += ' and it was stopped';
        await waitStopped({ aws, cluster, taskArn, sleep, now });
      }
      break;
    }
    if (verdict.outcome !== 'pending') break;
    await sleep(POLL_MS);
  }
  try {
    log(await readLog(aws, registered, taskArn));
  } catch (error) {
    log(`could not read the task log: ${error.message}`);
  }
  return verdict;
}

async function stopTask(aws, cluster, taskArn) {
  try {
    await aws(['ecs', 'stop-task', '--cluster', cluster, '--task', taskArn, '--reason', 'migrate']);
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

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  try {
    const verdict = await migrateEnvironment({
      aws: awsCli,
      environment: required('ENVIRONMENT'),
      image: required('IMAGE'),
      cluster: process.env.CLUSTER || 'randomify-jobs',
      subnets: required('SUBNETS'),
      securityGroup: required('SECURITY_GROUP'),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: console.log,
    });
    if (verdict.outcome === 'warn') console.log(`::warning title=migrate::${verdict.message}`);
    else if (verdict.outcome === 'fail') {
      console.log(`::error title=migrate::${verdict.message}`);
      process.exitCode = 1;
    } else console.log(verdict.message);
  } catch (error) {
    console.log(`::error title=migrate::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
