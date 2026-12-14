import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stubAws } from './aws-stub.mjs';
import { judgeExit, summary } from './load-check.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./load-check.mjs', import.meta.url));
const runnerSource = await readFile(
  new URL('../../pipeline/src/run/job-runner.ts', import.meta.url),
  'utf8',
);

const image = 'example/repo@sha256:new';
const taskArn = 'arn:aws:ecs:us-west-2:111122223333:task/randomify-jobs/0123456789abcdef';
const taskDefinition = {
  taskDefinitionArn: 'arn:aws:ecs:us-west-2:111122223333:task-definition/randomify-staging-load:7',
  family: 'randomify-staging-load',
  containerDefinitions: [
    {
      name: 'job',
      image,
      logConfiguration: {
        logDriver: 'awslogs',
        options: {
          'awslogs-group': '/randomify/jobs/staging/load',
          'awslogs-region': 'us-west-2',
          'awslogs-stream-prefix': 'load',
        },
      },
    },
  ],
};
const line = (outcome, exitCode) =>
  JSON.stringify({ job: 'load', outcome, exitCode, durationSeconds: 1, peakRssMb: 1 });

test('the summary keys match what the job runner writes', () => {
  assert.match(runnerSource, /outcome: ending\.outcome,/);
  assert.match(runnerSource, /'done' \| 'skipped'/);
});

test('summary reads the last JSON line that carries an outcome', () => {
  assert.deepEqual(summary(`{"a":1}\n${line('done', 0)}\ntrailing text`).outcome, 'done');
  assert.equal(summary('no json here\n[1,2]\nnull'), null);
});

test('exit 0 with a done summary passes', () => {
  assert.equal(judgeExit(0, undefined, line('done', 0)).outcome, 'pass');
});

test('exit 0 from a skipped load fails, since the image never ran', () => {
  const verdict = judgeExit(0, undefined, line('skipped', 0));
  assert.equal(verdict.outcome, 'fail');
  assert.match(verdict.message, /held the lock/);
});

test('exit 0 without a summary fails', () => {
  assert.equal(judgeExit(0, undefined, 'loaded').outcome, 'fail');
});

test('a failed load fails with its outcome and reason', () => {
  const verdict = judgeExit(1, 'Essential container exited', line('failed', 1));
  assert.equal(verdict.outcome, 'fail');
  assert.equal(verdict.message, 'load exited 1 (outcome failed, Essential container exited)');
});

const running = { tasks: [{ taskArn, lastStatus: 'RUNNING', containers: [] }], failures: [] };
const stopped = (exitCode) => ({
  tasks: [{ taskArn, lastStatus: 'STOPPED', containers: [{ name: 'job', exitCode }] }],
  failures: [],
});

const logRead = (...messages) => [
  { events: messages.map((message) => ({ message })), nextForwardToken: 'f/1' },
  { events: [], nextForwardToken: 'f/1' },
];

async function runCli({
  definition = taskDefinition,
  exitCode = 0,
  log = line('done', 0),
  responses = {},
  env = {},
} = {}) {
  const dir = await stubAws({
    'ecs describe-task-definition': [{ taskDefinition: definition }],
    'ecs run-task': [{ tasks: [{ taskArn }], failures: [] }],
    'ecs describe-tasks': [running, stopped(exitCode)],
    'ecs stop-task': [{ __repeat: true }],
    'logs get-log-events': logRead('loading', log),
    ...responses,
  });
  const result = await run(process.execPath, [script], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      ENVIRONMENT: 'staging',
      IMAGE: image,
      SUBNETS: 'subnet-a',
      SECURITY_GROUP: 'sg-1',
      POLL_MS: '10',
      RETRY_MS: '5',
      LOG_RETRY_MS: '5',
      SKIP_WAIT_MS: '5',
      STOP_WAIT_MS: '50',
      ...env,
    },
  }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  const calls = (await readFile(join(dir, 'calls.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((text) => JSON.parse(text));
  return { ...result, calls };
}

test('the CLI runs the latest load revision and passes on a done load', async () => {
  const { code, stdout, calls } = await runCli();
  assert.equal(code, 0);
  assert.match(stdout, /load finished/);
  const describe = calls.find((c) => c[1] === 'describe-task-definition');
  assert.equal(describe[describe.indexOf('--task-definition') + 1], 'randomify-staging-load');
  const runTask = calls.find((c) => c[1] === 'run-task');
  assert.ok(runTask.includes(taskDefinition.taskDefinitionArn));
  const logs = calls.find((c) => c[0] === 'logs');
  assert.equal(logs[logs.indexOf('--log-stream-name') + 1], 'load/job/0123456789abcdef');
  assert.equal(
    calls.some((c) => c[1] === 'register-task-definition'),
    false,
  );
});

test('the CLI fails a failed load', async () => {
  const { code, stdout } = await runCli({ exitCode: 75, log: line('lock_lost', 75) });
  assert.equal(code, 1);
  assert.match(stdout, /load exited 75 \(outcome lock_lost\)/);
});

test('the CLI refuses a revision that does not run the release image', async () => {
  const stale = {
    ...taskDefinition,
    containerDefinitions: [
      { ...taskDefinition.containerDefinitions[0], image: 'example/repo@sha256:old' },
    ],
  };
  const { code, stdout, calls } = await runCli({ definition: stale });
  assert.equal(code, 1);
  assert.match(stdout, /runs example\/repo@sha256:old, not example\/repo@sha256:new/);
  assert.equal(
    calls.some((c) => c[1] === 'run-task'),
    false,
  );
});

test('the CLI waits for a summary line that reaches the log late', async () => {
  const { code, calls } = await runCli({
    responses: {
      'logs get-log-events': [...logRead('loading'), ...logRead('loading', line('done', 0))],
    },
  });
  assert.equal(code, 0);
  assert.equal(calls.filter((c) => c[0] === 'logs').length, 4);
});

test('the CLI fails a clean exit whose log never shows a summary', async () => {
  const { code, stdout, calls } = await runCli({
    responses: { 'logs get-log-events': [{ events: [{ message: 'loading' }], __repeat: true }] },
  });
  assert.equal(code, 1);
  assert.match(stdout, /log has no summary line/);
  assert.equal(calls.filter((c) => c[1] === 'run-task').length, 1);
});

test('the CLI tries again after a held lock and passes once the load runs', async () => {
  const { code, calls } = await runCli({
    responses: {
      'ecs run-task': [
        { tasks: [{ taskArn }], failures: [] },
        { tasks: [{ taskArn }], failures: [] },
      ],
      'ecs describe-tasks': [running, stopped(0), running, stopped(0)],
      'logs get-log-events': [...logRead(line('skipped', 0)), ...logRead(line('done', 0))],
    },
  });
  assert.equal(code, 0);
  const runs = calls.filter((c) => c[1] === 'run-task');
  assert.equal(runs.length, 2);
  for (const call of runs) {
    assert.equal(call[call.indexOf('--task-definition') + 1], taskDefinition.taskDefinitionArn);
  }
});

test('a held lock is not retried when the budget has no room for another run', async () => {
  const { code, stdout, calls } = await runCli({
    env: { BUDGET_MS: '60000' },
    responses: {
      'ecs describe-tasks': [stopped(0)],
      'logs get-log-events': logRead(line('skipped', 0)),
    },
  });
  assert.equal(code, 1);
  assert.match(stdout, /held the lock/);
  assert.equal(calls.filter((c) => c[1] === 'run-task').length, 1);
});

test('a log read that errors is tried again', async () => {
  const { code, stdout } = await runCli({
    responses: {
      'logs get-log-events': [
        { __error: 'ResourceNotFoundException' },
        ...logRead(line('done', 0)),
      ],
    },
  });
  assert.equal(code, 0);
  assert.match(stdout, /could not read the task log: [^]*ResourceNotFoundException/);
});

test('a log that never reads fails a clean exit', async () => {
  const { code, stdout } = await runCli({
    responses: { 'logs get-log-events': [{ __error: 'AccessDenied', __repeat: true }] },
  });
  assert.equal(code, 1);
  assert.match(stdout, /could not read the task log/);
  assert.match(stdout, /log has no summary line/);
});

test('the CLI gives up after three held locks', async () => {
  const { code, stdout, calls } = await runCli({
    responses: {
      'ecs run-task': [{ tasks: [{ taskArn }], failures: [], __repeat: true }],
      'ecs describe-tasks': [running, stopped(0), running, stopped(0), running, stopped(0)],
      'logs get-log-events': [{ events: [{ message: line('skipped', 0) }], __repeat: true }],
    },
  });
  assert.equal(code, 1);
  assert.match(stdout, /held the lock/);
  assert.equal(calls.filter((c) => c[1] === 'run-task').length, 3);
});

test('the CLI stops a load still running at the deadline', async () => {
  const { code, stdout, calls } = await runCli({
    env: { BUDGET_MS: '1' },
    responses: {
      'ecs describe-tasks': [{ ...running, __repeat: true }],
      'after stop-task': [{ ...stopped(143), __repeat: true }],
      'logs get-log-events': [{ events: [{ message: 'loading' }], __repeat: true }],
    },
  });
  assert.equal(code, 1);
  assert.match(stdout, /still running at the .* deadline and it was stopped/);
  const stop = calls.find((c) => c[1] === 'stop-task');
  assert.equal(stop[stop.indexOf('--reason') + 1], 'load check');
  assert.equal(calls.filter((c) => c[0] === 'logs').length, 1);
  assert.equal(calls.filter((c) => c[1] === 'run-task').length, 1);
});

test('only the staging deploy in a release runs the load, after the smoke check', async () => {
  const release = await readFile(new URL('../workflows/release.yml', import.meta.url), 'utf8');
  const deploy = await readFile(new URL('../workflows/deploy-env.yml', import.meta.url), 'utf8');
  assert.equal(release.match(/check_load: true/g)?.length, 1);
  assert.ok(release.indexOf('check_load: true') < release.indexOf('\n  production:'));
  assert.match(release, /production:\n {4}needs: \[staging, image\]/);
  assert.ok(
    deploy.indexOf('Smoke check the live API') < deploy.indexOf('Run the load on the new image'),
  );
  assert.ok(Number(deploy.match(/BUDGET_MS: '(\d+)'/)[1]) <= 50 * 60_000);
  assert.doesNotMatch(deploy, /DEADLINE_MS/);
});
