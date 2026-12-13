import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import jsonata from 'jsonata';

const jobs = ['refresh', 'resolve', 'weights', 'thumbs'];
const spotJobs = jobs.slice(1);
const title = (job) => job[0].toUpperCase() + job.slice(1);
const maxReruns = 2;

const steps = Object.fromEntries(
  jobs.map((job) => [
    `production-${job}`,
    {
      task_definition_arn: `arn:aws:ecs:us-west-2:111122223333:task-definition/randomify-production-${job}:3`,
      timeout_seconds: 1000,
      capacity_provider: job === 'refresh' ? 'FARGATE' : 'FARGATE_SPOT',
    },
  ]),
);
const scalars = {
  cluster_arn: 'arn:aws:ecs:us-west-2:111122223333:cluster/randomify-jobs',
  security_group_id: 'sg-0123',
  total_timeout_seconds: '99999',
  retry_interval_seconds: '30',
  retry_max_attempts: '3',
  retry_backoff_rate: '2',
  max_reruns: String(maxReruns),
  'jsonencode(subnet_ids)': JSON.stringify(['subnet-a', 'subnet-b']),
};

const text = readFileSync(new URL('./production-pipeline.asl.json', import.meta.url), 'utf8');
const machine = JSON.parse(
  text.replace(/\$\{([^}]+)\}/g, (_, expr) => {
    const step = expr.match(/^steps\["([^"]+)"\]\.(\w+)$/);
    const value = step ? steps[step[1]][step[2]] : scalars[expr];
    assert.notEqual(value, undefined, `unbound placeholder ${expr}`);
    return String(value);
  }),
);
const run = (job) => machine.States[`Run${title(job)}`];
const check = (job) => machine.States[`Check${title(job)}`];

const evaluate = async (expression, states, counters = {}) => {
  const compiled = jsonata(expression.match(/^\{%(.*)%\}$/s)[1]);
  compiled.registerFunction('parse', (text) => JSON.parse(text));
  return compiled.evaluate({}, { states, ...counters });
};

async function route(job, input, counters) {
  const { Choices, Default } = check(job);
  for (const rule of Choices) {
    if ((await evaluate(rule.Condition, { input }, counters)) === true) {
      const assigned = {};
      for (const [name, expression] of Object.entries(rule.Assign ?? {})) {
        assigned[name] = await evaluate(expression, { input }, counters);
      }
      return { next: rule.Next, counters: { ...counters, ...assigned } };
    }
  }
  return { next: Default, counters };
}

const fresh = { resolveReruns: 0, weightsReruns: 0, thumbsReruns: 0 };
const exited = (code, name = 'job') => ({ Containers: [{ Name: name, ExitCode: code }] });
const failedStart = { StopCode: 'TaskFailedToStart', Containers: [{ Name: 'job' }] };
const after = {
  refresh: 'RunResolve',
  resolve: 'RunWeights',
  weights: 'RunThumbs',
  thumbs: 'Done',
};

test('the tasks run in order from Init to Done', () => {
  assert.equal(machine.StartAt, 'Init');
  assert.deepEqual(machine.States.Init.Assign, fresh);
  const path = [];
  let state = machine.States.Init.Next;
  while (machine.States[state].Type !== 'Succeed') {
    path.push(state);
    const current = machine.States[state];
    state = current.Next ?? current.Choices[0].Next;
  }
  assert.deepEqual(
    path,
    jobs.flatMap((job) => [`Run${title(job)}`, `Check${title(job)}`]),
  );
});

test('every task uses the ECS sync integration with a timeout', () => {
  assert.ok(machine.TimeoutSeconds > 0);
  for (const job of jobs) {
    assert.equal(run(job).Resource, 'arn:aws:states:::ecs:runTask.sync');
    assert.equal(run(job).TimeoutSeconds, steps[`production-${job}`].timeout_seconds);
    assert.equal(run(job).Arguments.Count, undefined);
    assert.equal(run(job).Next, `Check${title(job)}`);
  }
});

test('a clean exit moves on in every step', async () => {
  for (const job of jobs) {
    assert.equal((await route(job, exited(0), fresh)).next, after[job]);
  }
});

test('exit 1, a missing exit code, no containers and another container fail the step', async () => {
  const bad = [exited(1), { Containers: [{ Name: 'job' }] }, {}, exited(0, 'sidecar')];
  for (const job of jobs) {
    for (const input of bad) {
      assert.equal(
        (await route(job, input, fresh)).next,
        `${title(job)}Failed`,
        JSON.stringify(input),
      );
    }
  }
});

test('refresh fails on exit 75 and on a failed start', async () => {
  for (const input of [exited(75), failedStart]) {
    assert.equal((await route('refresh', input, fresh)).next, 'RefreshFailed');
  }
  assert.equal(check('refresh').Choices.length, 1);
  assert.equal(run('refresh').Catch, undefined);
});

test('Spot steps rerun on exit 75 or a failed start, then give up after the limit', async () => {
  for (const job of spotJobs) {
    const counter = `${job}Reruns`;
    for (const input of [exited(75), failedStart]) {
      let counters = fresh;
      for (let rerun = 1; rerun <= maxReruns; rerun++) {
        const result = await route(job, input, counters);
        assert.equal(result.next, `Run${title(job)}`);
        assert.equal(result.counters[counter], rerun);
        counters = result.counters;
      }
      assert.equal((await route(job, input, counters)).next, `${title(job)}Failed`);
    }
  }
});

test('a counter belongs to its own step', async () => {
  const result = await route('resolve', exited(75), fresh);
  assert.deepEqual(result.counters, { ...fresh, resolveReruns: 1 });
});

const taskFailed = (cause) => ({ Error: 'States.TaskFailed', Cause: cause });
const caught = (job, errorOutput) => evaluate(run(job).Catch[0].Output, { errorOutput });

test('Spot steps catch a failed task and send it to the same check', () => {
  for (const job of spotJobs) {
    const [rule] = run(job).Catch;
    assert.deepEqual(rule.ErrorEquals, ['States.TaskFailed']);
    assert.equal(rule.Next, `Check${title(job)}`);
  }
});

test('a JSON task failure is parsed and can rerun', async () => {
  for (const job of spotJobs) {
    const output = await caught(job, taskFailed(JSON.stringify(exited(75))));
    assert.deepEqual(output, exited(75));
    assert.equal((await route(job, output, fresh)).next, `Run${title(job)}`);
  }
});

test('a plain-text cause keeps the error and fails the step with it', async () => {
  const cause = 'AccessDeniedException: User is not authorized';
  for (const job of spotJobs) {
    for (const error of ['States.TaskFailed', 'ECS.AmazonECSException']) {
      const output = await caught(job, { Error: error, Cause: cause });
      assert.deepEqual({ ...output }, { Error: error, Cause: cause });
      assert.equal((await route(job, output, fresh)).next, `${title(job)}Failed`);
      const fail = machine.States[`${title(job)}Failed`];
      assert.equal(await evaluate(fail.Error, { input: output }), error);
      assert.equal(await evaluate(fail.Cause, { input: output }), cause);
    }
  }
});

test('a failure without a caught error uses the step defaults', async () => {
  for (const job of jobs) {
    const fail = machine.States[`${title(job)}Failed`];
    assert.equal(await evaluate(fail.Error, { input: exited(1) }), `${title(job)}Failed`);
    assert.match(await evaluate(fail.Cause, { input: exited(1) }), /did not finish cleanly/);
  }
});

test('retries cover only ECS API errors from starting the task', () => {
  for (const job of jobs) {
    const { Retry } = run(job);
    assert.equal(Retry.length, 1);
    assert.deepEqual(Retry[0].ErrorEquals, ['ECS.AmazonECSException', 'ECS.ServerException']);
    assert.equal(Retry[0].MaxAttempts, 3);
    assert.ok(Retry[0].BackoffRate > 1);
  }
});

test('the network settings match the schedules', () => {
  for (const job of jobs) {
    const { Arguments } = run(job);
    assert.equal(Arguments.PlatformVersion, 'LATEST');
    assert.deepEqual(Arguments.NetworkConfiguration.AwsvpcConfiguration, {
      AssignPublicIp: 'ENABLED',
      SecurityGroups: [scalars.security_group_id],
      Subnets: ['subnet-a', 'subnet-b'],
    });
  }
});
