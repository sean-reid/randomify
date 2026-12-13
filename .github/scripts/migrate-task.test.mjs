import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  EXIT_INDEX_FAILED,
  EXIT_ROLES_FAILED,
  judge,
  migrateEnvironment,
  readLog,
  withImage,
} from './migrate-task.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./migrate-task.mjs', import.meta.url));
const schemaSource = await readFile(
  new URL('../../pipeline/src/run/migrate-schema.ts', import.meta.url),
  'utf8',
);

const taskArn = 'arn:aws:ecs:us-west-2:111122223333:task/randomify-jobs/0123456789abcdef';

const stopped = (container, task = {}) => ({
  tasks: [
    {
      taskArn,
      lastStatus: 'STOPPED',
      stopCode: 'EssentialContainerExited',
      containers: [{ name: 'migrate', lastStatus: 'STOPPED', ...container }],
      ...task,
    },
  ],
  failures: [],
});

const taskDefinition = {
  taskDefinitionArn: 'arn:aws:ecs:us-west-2:111122223333:task-definition/randomify-dev-migrate:1',
  revision: 1,
  status: 'ACTIVE',
  compatibilities: ['EC2', 'FARGATE'],
  registeredAt: '2026-01-01T00:00:00Z',
  registeredBy: 'arn:aws:iam::111122223333:user/example',
  requiresAttributes: [{ name: 'ecs.capability.execution-role-awslogs' }],
  family: 'randomify-dev-migrate',
  taskRoleArn: 'arn:aws:iam::111122223333:role/task',
  executionRoleArn: 'arn:aws:iam::111122223333:role/execution',
  networkMode: 'awsvpc',
  cpu: '256',
  memory: '1024',
  volumes: [{ name: 'tmp' }],
  placementConstraints: [],
  requiresCompatibilities: ['FARGATE'],
  runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' },
  ephemeralStorage: { sizeInGiB: 21 },
  containerDefinitions: [
    {
      name: 'migrate',
      image: 'example.dkr.ecr.us-west-2.amazonaws.com/randomify-pipeline@sha256:old',
      command: ['dist/run/migrate.js'],
      logConfiguration: {
        logDriver: 'awslogs',
        options: {
          'awslogs-group': '/randomify/jobs/dev/migrate',
          'awslogs-region': 'us-west-2',
          'awslogs-stream-prefix': 'migrate',
        },
      },
    },
  ],
};

test('the mirrored exit codes match migrate-schema.ts', () => {
  const read = (name) =>
    Number(new RegExp(`export const ${name} = (\\d+);`).exec(schemaSource)?.[1]);
  assert.equal(EXIT_INDEX_FAILED, read('EXIT_INDEX_FAILED'));
  assert.equal(EXIT_ROLES_FAILED, read('EXIT_ROLES_FAILED'));
});

test('exit 0 passes', () => {
  assert.equal(judge(stopped({ exitCode: 0 })).outcome, 'pass');
});

test('the roles exit code passes with a warning', () => {
  assert.equal(judge(stopped({ exitCode: EXIT_ROLES_FAILED })).outcome, 'warn');
});

test('the index exit code fails', () => {
  const verdict = judge(stopped({ exitCode: EXIT_INDEX_FAILED }));
  assert.equal(verdict.outcome, 'fail');
  assert.match(verdict.message, /index/);
});

test('any other exit code fails', () => {
  for (const exitCode of [1, 2, 5, 137]) assert.equal(judge(stopped({ exitCode })).outcome, 'fail');
});

test('a missing exit code fails and carries the reason', () => {
  const verdict = judge(stopped({ reason: 'CannotPullContainerError: pull access denied' }));
  assert.equal(verdict.outcome, 'fail');
  assert.match(verdict.message, /CannotPullContainerError/);
});

test('an out of memory reason fails', () => {
  const verdict = judge(
    stopped({ exitCode: 137, reason: 'OutOfMemoryError: Container killed due to memory usage' }),
  );
  assert.equal(verdict.outcome, 'fail');
  assert.match(verdict.message, /memory/);
});

test('a task that is still running is pending', () => {
  assert.equal(
    judge({ tasks: [{ taskArn, lastStatus: 'RUNNING', containers: [] }], failures: [] }).outcome,
    'pending',
  );
});

test('a DescribeTasks failure or an empty response fails', () => {
  assert.equal(
    judge({ tasks: [], failures: [{ arn: taskArn, reason: 'MISSING' }] }).outcome,
    'fail',
  );
  assert.equal(judge({ tasks: [], failures: [] }).outcome, 'fail');
});

test('a stopped task without the migrate container fails', () => {
  const response = stopped({}, { stoppedReason: 'Task failed to start' });
  response.tasks[0].containers = [];
  assert.match(judge(response).message, /Task failed to start/);
});

test('withImage swaps only the migrate image and drops read-only fields', () => {
  const input = withImage(taskDefinition, 'example/repo@sha256:new');
  assert.equal(input.containerDefinitions[0].image, 'example/repo@sha256:new');
  assert.deepEqual(input.containerDefinitions[0].command, ['dist/run/migrate.js']);
  for (const key of [
    'taskDefinitionArn',
    'revision',
    'status',
    'compatibilities',
    'registeredAt',
    'registeredBy',
    'requiresAttributes',
  ]) {
    assert.equal(key in input, false);
  }
  assert.equal(input.taskRoleArn, taskDefinition.taskRoleArn);
  assert.ok(taskDefinition.containerDefinitions[0].image.endsWith('@sha256:old'));
});

test('withImage refuses a definition without the migrate container', () => {
  assert.throws(
    () => withImage({ ...taskDefinition, containerDefinitions: [{ name: 'other' }] }, 'x'),
    /no container named migrate/,
  );
});

test('readLog follows pages and builds the awslogs stream name', async () => {
  const calls = [];
  const pages = [
    { events: [{ message: 'one' }], nextForwardToken: 'f/1' },
    { events: [{ message: 'two' }], nextForwardToken: 'f/2' },
    { events: [], nextForwardToken: 'f/2' },
  ];
  const aws = async (args) => {
    calls.push(args);
    return pages[calls.length - 1];
  };
  assert.equal(await readLog(aws, taskDefinition, taskArn), 'one\ntwo');
  assert.equal(
    calls[0][calls[0].indexOf('--log-stream-name') + 1],
    'migrate/migrate/0123456789abcdef',
  );
  assert.equal(calls[1][calls[1].indexOf('--next-token') + 1], 'f/1');
});

async function stubAws(responses) {
  const dir = await mkdtemp(join(tmpdir(), 'aws-stub-'));
  await writeFile(join(dir, 'responses.json'), JSON.stringify(responses));
  await writeFile(
    join(dir, 'aws'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
fs.appendFileSync(dir + '/calls.log', JSON.stringify(process.argv.slice(2)) + '\\n');
const key = process.argv[2] + ' ' + process.argv[3];
const queue = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'));
const next = (queue[key] || []).shift();
fs.writeFileSync(dir + '/responses.json', JSON.stringify(queue));
console.log(JSON.stringify(next ?? {}));
`,
  );
  await chmod(join(dir, 'aws'), 0o755);
  return dir;
}

async function runCli(exitCode) {
  const dir = await stubAws({
    'ecs describe-task-definition': [{ taskDefinition }],
    'ecs register-task-definition': [
      {
        taskDefinition: {
          ...taskDefinition,
          revision: 2,
          taskDefinitionArn: taskDefinition.taskDefinitionArn.replace(':1', ':2'),
        },
      },
    ],
    'ecs run-task': [{ tasks: [{ taskArn }], failures: [] }],
    'ecs describe-tasks': [
      { tasks: [{ taskArn, lastStatus: 'RUNNING', containers: [] }], failures: [] },
      stopped({ exitCode }),
    ],
    'logs get-log-events': [
      { events: [{ message: 'schema is up to date' }], nextForwardToken: 'f/1' },
      { events: [], nextForwardToken: 'f/1' },
    ],
  });
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    ENVIRONMENT: 'dev',
    IMAGE: 'example/repo@sha256:new',
    SUBNETS: 'subnet-a,subnet-b',
    SECURITY_GROUP: 'sg-1',
    POLL_MS: '10',
  };
  const result = await run(process.execPath, [script], { env }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  const calls = (await readFile(join(dir, 'calls.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  return { ...result, calls };
}

test('the CLI runs the task end to end through the aws binary', { timeout: 60_000 }, async () => {
  const { code, stdout, calls } = await runCli(0);
  assert.equal(code, 0);
  assert.match(stdout, /schema is up to date/);
  const runTask = calls.find((c) => c[1] === 'run-task');
  assert.ok(runTask.includes(taskDefinition.taskDefinitionArn.replace(':1', ':2')));
  assert.ok(
    runTask.some((arg) => arg.includes('subnets=[subnet-a,subnet-b],securityGroups=[sg-1]')),
  );
});

test('the CLI exits non-zero and annotates an error on exit 3', { timeout: 60_000 }, async () => {
  const { code, stdout } = await runCli(EXIT_INDEX_FAILED);
  assert.equal(code, 1);
  assert.match(stdout, /::error title=migrate::/);
});

test('the CLI exits zero and annotates a warning on exit 4', { timeout: 60_000 }, async () => {
  const { code, stdout } = await runCli(EXIT_ROLES_FAILED);
  assert.equal(code, 0);
  assert.match(stdout, /::warning title=migrate::/);
});

test('a task that fails to start fails the run', async () => {
  const aws = async (args) => {
    if (args[1] === 'describe-task-definition') return { taskDefinition };
    if (args[1] === 'register-task-definition') return { taskDefinition };
    return { tasks: [], failures: [{ reason: 'RESOURCE:MEMORY' }] };
  };
  const verdict = await migrateEnvironment({
    aws,
    environment: 'dev',
    image: 'x',
    cluster: 'c',
    subnets: 'a',
    securityGroup: 'g',
    sleep: async () => {},
    log: () => {},
  });
  assert.equal(verdict.outcome, 'fail');
  assert.match(verdict.message, /RESOURCE:MEMORY/);
});
