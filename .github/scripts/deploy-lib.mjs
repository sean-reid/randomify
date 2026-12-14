import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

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

export function withImage(taskDefinition, image, container) {
  const input = Object.fromEntries(
    REGISTER_KEYS.filter((key) => taskDefinition[key] !== undefined).map((key) => [
      key,
      taskDefinition[key],
    ]),
  );
  if (!input.containerDefinitions.some((definition) => definition.name === container)) {
    throw new Error(`${taskDefinition.family} has no container named ${container}`);
  }
  input.containerDefinitions = input.containerDefinitions.map((definition) =>
    definition.name === container ? { ...definition, image } : definition,
  );
  return input;
}

export async function revisionWithImage(aws, family, image, container) {
  const { taskDefinition, tags } = await aws([
    'ecs',
    'describe-task-definition',
    '--task-definition',
    family,
    '--include',
    'TAGS',
  ]);
  const input = withImage(taskDefinition, image, container);
  return tags?.length ? { ...input, tags } : input;
}

export async function register(aws, input) {
  const dir = await mkdtemp(join(tmpdir(), 'task-definition-'));
  try {
    const file = join(dir, 'task-definition.json');
    await writeFile(file, JSON.stringify(input));
    return (await aws(['ecs', 'register-task-definition', '--cli-input-json', `file://${file}`]))
      .taskDefinition;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function registerWithImage(aws, family, image, container) {
  return register(aws, await revisionWithImage(aws, family, image, container));
}

export async function awsCli(args) {
  const { stdout } = await run('aws', [...args, '--output', 'json'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
