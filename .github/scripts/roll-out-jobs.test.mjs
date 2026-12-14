import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stubAws } from './aws-stub.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./roll-out-jobs.mjs', import.meta.url));
const image = 'example/repo@sha256:new';

const tags = [{ key: 'project', value: 'randomify' }];
const definition = (family) => ({
  tags,
  taskDefinition: {
    taskDefinitionArn: `arn:aws:ecs:us-west-2:111122223333:task-definition/${family}:7`,
    revision: 7,
    status: 'ACTIVE',
    family,
    executionRoleArn: 'arn:aws:iam::111122223333:role/execution',
    networkMode: 'awsvpc',
    cpu: '1024',
    memory: '4096',
    requiresCompatibilities: ['FARGATE'],
    containerDefinitions: [
      { name: 'job', image: 'example/repo@sha256:old', command: ['dist/run/job.js', family] },
    ],
  },
});
const registered = (family) => ({
  taskDefinition: {
    ...definition(family).taskDefinition,
    revision: 8,
    taskDefinitionArn: `arn:aws:ecs:us-west-2:111122223333:task-definition/${family}:8`,
  },
});

async function runCli(responses, env = {}) {
  const dir = await stubAws(responses);
  const result = await run(process.execPath, [script], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      ENVIRONMENT: 'production',
      IMAGE: image,
      ...env,
    },
  }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  const calls = await readFile(join(dir, 'calls.log'), 'utf8').then(
    (text) =>
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    () => [],
  );
  const registrations = await readFile(join(dir, 'registered.jsonl'), 'utf8').then(
    (text) =>
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    () => [],
  );
  return { ...result, calls, registrations };
}

const families = ['randomify-production-refresh', 'randomify-production-thumbs'];

test('every listed family gets a revision with the image, then the parameter records it', async () => {
  const { code, stdout, calls, registrations } = await runCli({
    'ssm get-parameter': [{ Parameter: { Value: families.join(',') } }],
    'ecs describe-task-definition': families.map(definition),
    'ecs register-task-definition': families.map(registered),
    'ssm put-parameter': [{ Version: 2 }],
  });
  assert.equal(code, 0, stdout);
  assert.deepEqual(
    registrations.map((input) => [input.family, input.containerDefinitions[0].image]),
    families.map((family) => [family, image]),
  );
  assert.equal('revision' in registrations[0], false);
  assert.deepEqual(registrations[0].tags, tags);
  const describe = calls.find((c) => c[1] === 'describe-task-definition');
  assert.equal(describe[describe.indexOf('--include') + 1], 'TAGS');
  const getParameter = calls.find((c) => c[1] === 'get-parameter');
  assert.equal(
    getParameter[getParameter.indexOf('--name') + 1],
    '/randomify/production/job-families',
  );
  const put = calls.at(-1);
  assert.equal(put[1], 'put-parameter');
  assert.equal(put[put.indexOf('--name') + 1], '/randomify/production/pipeline-image');
  assert.equal(put[put.indexOf('--value') + 1], image);
  assert.match(stdout, /task-definition\/randomify-production-thumbs:8/);
});

test('a failed registration fails the run and leaves the parameter alone', async () => {
  const { code, stdout, calls } = await runCli({
    'ssm get-parameter': [{ Parameter: { Value: families.join(',') } }],
    'ecs describe-task-definition': families.map(definition),
    'ecs register-task-definition': [registered(families[0]), { __error: 'AccessDeniedException' }],
  });
  assert.equal(code, 1);
  assert.match(stdout, /::error title=jobs::/);
  assert.equal(
    calls.some((c) => c[1] === 'put-parameter'),
    false,
  );
});

test('a family without a job container fails before any family is registered', async () => {
  const broken = definition(families[1]);
  broken.taskDefinition.containerDefinitions[0].name = 'other';
  const { code, stdout, calls } = await runCli({
    'ssm get-parameter': [{ Parameter: { Value: families.join(',') } }],
    'ecs describe-task-definition': [definition(families[0]), broken],
  });
  assert.equal(code, 1);
  assert.match(stdout, /has no container named job/);
  assert.equal(
    calls.some((c) => c[1] === 'register-task-definition'),
    false,
  );
});

test('an empty family list fails', async () => {
  const { code, stdout } = await runCli({ 'ssm get-parameter': [{ Parameter: { Value: '' } }] });
  assert.equal(code, 1);
  assert.match(stdout, /lists no job families/);
});

test('a missing environment variable is annotated', async () => {
  const { code, stdout, calls } = await runCli({}, { IMAGE: '' });
  assert.equal(code, 1);
  assert.match(stdout, /IMAGE is required/);
  assert.deepEqual(calls, []);
});
