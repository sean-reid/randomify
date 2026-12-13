import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const caps = { refresh: 14400, resolve: 18000, weights: 3600, thumbs: 3600 };
const headroom = 900;
const order = ['refresh', 'resolve', 'weights', 'thumbs'];
const names = { refresh: 'Refresh', resolve: 'Resolve', weights: 'Weights', thumbs: 'Thumbs' };
const total = order.reduce((sum, job) => sum + caps[job] + headroom, 0);

const steps = Object.fromEntries(
  order.map((job) => [
    `production-${job}`,
    {
      task_definition_arn: `arn:aws:ecs:us-west-2:111122223333:task-definition/randomify-production-${job}:3`,
      timeout_seconds: caps[job] + headroom,
      capacity_provider: job === 'refresh' ? 'FARGATE' : 'FARGATE_SPOT',
    },
  ]),
);
const scalars = {
  cluster_arn: 'arn:aws:ecs:us-west-2:111122223333:cluster/randomify-jobs',
  security_group_id: 'sg-0123',
  total_timeout_seconds: String(total),
  'jsonencode(subnet_ids)': JSON.stringify(['subnet-a', 'subnet-b']),
};

function render() {
  const text = readFileSync(new URL('./production-pipeline.asl.json', import.meta.url), 'utf8');
  return JSON.parse(
    text.replace(/\$\{([^}]+)\}/g, (_, expr) => {
      const step = expr.match(/^steps\["([^"]+)"\]\.(\w+)$/);
      const value = step ? steps[step[1]][step[2]] : scalars[expr];
      assert.notEqual(value, undefined, `unbound placeholder ${expr}`);
      return step && typeof value === 'string' ? value : String(value);
    }),
  );
}

const machine = render();
const run = (job) => machine.States[`Run${names[job]}`];
const check = (job) => machine.States[`Check${names[job]}`];

test('the four tasks run in order, ending in success', () => {
  assert.equal(machine.StartAt, 'RunRefresh');
  const path = [];
  let state = machine.StartAt;
  while (machine.States[state].Type !== 'Succeed') {
    path.push(state);
    const current = machine.States[state];
    state = current.Next ?? current.Choices[0].Next;
  }
  assert.deepEqual(path, [
    'RunRefresh', 'CheckRefresh', 'RunResolve', 'CheckResolve',
    'RunWeights', 'CheckWeights', 'RunThumbs', 'CheckThumbs',
  ]);
  assert.equal(state, 'Done');
});

test('every task state uses the ECS sync integration on its own task definition', () => {
  for (const job of order) {
    assert.equal(run(job).Type, 'Task');
    assert.equal(run(job).Resource, 'arn:aws:states:::ecs:runTask.sync');
    assert.equal(
      run(job).Arguments.TaskDefinition,
      steps[`production-${job}`].task_definition_arn,
    );
    assert.equal(run(job).Arguments.Cluster, scalars.cluster_arn);
  }
});

test('each task moves on only when the job container exited 0, else fails', () => {
  for (const job of order) {
    assert.equal(run(job).Next, `Check${names[job]}`);
    const { Choices, Default } = check(job);
    assert.equal(Choices.length, 1);
    assert.match(Choices[0].Condition, /Name = 'job'/);
    assert.match(Choices[0].Condition, /ExitCode = 0\b/);
    assert.match(Choices[0].Condition, /\) = 1 %\}$/);
    assert.equal(machine.States[Default].Type, 'Fail');
  }
});

test('retries cover only errors from starting the task', () => {
  const allowed = new Set(['ECS.AmazonECSException', 'ECS.ServerException', 'AmazonECS.Unknown']);
  for (const job of order) {
    const { Retry } = run(job);
    assert.ok(Retry.length > 0);
    for (const rule of Retry) {
      for (const error of rule.ErrorEquals) assert.ok(allowed.has(error), error);
      assert.ok(rule.MaxAttempts >= 2 && rule.MaxAttempts <= 5);
      assert.ok(rule.BackoffRate > 1);
    }
    assert.equal(run(job).Catch, undefined);
  }
});

test('each task state and the execution have timeouts', () => {
  for (const job of order) assert.equal(run(job).TimeoutSeconds, caps[job] + headroom);
  assert.equal(machine.TimeoutSeconds, total);
});

test('refresh runs on FARGATE and the rest on FARGATE_SPOT', () => {
  for (const job of order) {
    const strategy = run(job).Arguments.CapacityProviderStrategy;
    assert.deepEqual(strategy, [
      { CapacityProvider: job === 'refresh' ? 'FARGATE' : 'FARGATE_SPOT', Weight: 1 },
    ]);
  }
});

test('network settings match the schedules', () => {
  for (const job of order) {
    const { Arguments } = run(job);
    assert.equal(Arguments.PlatformVersion, 'LATEST');
    assert.deepEqual(Arguments.NetworkConfiguration.AwsvpcConfiguration, {
      AssignPublicIp: 'ENABLED',
      SecurityGroups: [scalars.security_group_id],
      Subnets: ['subnet-a', 'subnet-b'],
    });
  }
});
