import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const workflow = (name) => readFile(new URL(`../workflows/${name}`, import.meta.url), 'utf8');

async function pattern(name) {
  const match = (await workflow(name)).match(/^ *pattern: '(.*)'$/m);
  assert.ok(match, `${name} has no single-quoted pattern`);
  return new RegExp(match[1]);
}

const cases = {
  'infra/jobs/ssm.tf': ['infra'],
  'infra/README.md': ['infra'],
  'pipeline/src/run/job.ts': ['image'],
  'pipeline/Dockerfile': ['image'],
  'packages/shared/src/index.ts': ['image'],
  'turbo.json': ['image'],
  '.dockerignore': ['image'],
  'package.json': ['infra', 'image'],
  'pnpm-lock.yaml': ['infra', 'image'],
  'pnpm-workspace.yaml': ['infra', 'image'],
  '.github/workflows/changes.yml': ['infra', 'image'],
  '.github/workflows/infra.yml': ['infra'],
  '.github/workflows/pipeline-image.yml': ['image'],
  'apps/web/src/routes/+page.svelte': [],
  'apps/api/package.json': [],
  'README.md': [],
  '.github/workflows/ci.yml': [],
};

test('each required check wakes for its own paths and no others', async () => {
  const patterns = {
    infra: await pattern('infra.yml'),
    image: await pattern('pipeline-image.yml'),
  };
  for (const [path, expected] of Object.entries(cases)) {
    const woken = Object.keys(patterns).filter((check) => patterns[check].test(path));
    assert.deepEqual(woken, expected, path);
  }
});

async function detect({ pr = '7', rows, changed, pattern }) {
  const script = (await workflow('changes.yml'))
    .split('run: |\n')[1]
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'changes-'));
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh\ncase "$*" in *"/files"*) printf '%s' "$ROWS" ;; *) echo "$CHANGED" ;; esac\n`,
  );
  await chmod(join(dir, 'gh'), 0o755);
  const output = join(dir, 'output');
  await writeFile(output, '');
  await run('bash', ['-e', '-c', script], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      PR: pr,
      PATTERN: pattern,
      ROWS: rows.map((row) => row.join('\t')).join('\n') + '\n',
      CHANGED: String(changed),
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'owner/repo',
    },
  });
  return (await readFile(output, 'utf8')).trim();
}

const rows = [
  ['apps/web/a.ts', ''],
  ['infra/new.tf', 'infra/old.tf'],
];

test('a matching path makes the pull request relevant', async () => {
  assert.equal(await detect({ rows, changed: 2, pattern: '^infra/' }), 'relevant=true');
});

test('a renamed file matches on its old path too', async () => {
  assert.equal(await detect({ rows, changed: 2, pattern: '^infra/old' }), 'relevant=true');
});

test('no matching path skips the check', async () => {
  assert.equal(await detect({ rows, changed: 2, pattern: '^pipeline/' }), 'relevant=false');
});

test('a file list cut short by the API counts as relevant', async () => {
  assert.equal(
    await detect({ rows: rows.slice(0, 1), changed: 3001, pattern: '^pipeline/' }),
    'relevant=true',
  );
});

test('an event without a pull request is always relevant', async () => {
  assert.equal(
    await detect({ pr: '', rows: [], changed: 0, pattern: '^nothing$' }),
    'relevant=true',
  );
});
