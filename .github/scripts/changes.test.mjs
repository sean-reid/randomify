import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./relevant.sh', import.meta.url));
const workflow = (name) => readFile(new URL(`../workflows/${name}`, import.meta.url), 'utf8');

async function pattern(name) {
  const matches = [...(await workflow(name)).matchAll(/^ *pattern: '(.*)'$/gm)];
  assert.equal(matches.length, 1, `${name} should pass exactly one pattern`);
  return matches[0][1];
}

async function grepE(regex, path) {
  const child = execFile('grep', ['-Eq', regex]);
  child.stdin.end(`${path}\n`);
  return new Promise((resolve) => child.on('exit', (code) => resolve(code === 0)));
}

const cases = {
  'infra/jobs/ssm.tf': ['infra'],
  'infra/README.md': ['infra'],
  'pipeline/src/run/job.ts': ['image'],
  'pipeline/Dockerfile': ['image'],
  'packages/shared/src/index.ts': ['image'],
  'turbo.json': ['image'],
  'tsconfig.base.json': ['image'],
  '.dockerignore': ['image'],
  'package.json': ['infra', 'image'],
  'pnpm-lock.yaml': ['infra', 'image'],
  'pnpm-workspace.yaml': ['infra', 'image'],
  '.github/workflows/changes.yml': ['infra', 'image'],
  '.github/scripts/relevant.sh': ['infra', 'image'],
  '.github/scripts/migrate-task.mjs': [],
  '.github/workflows/infra.yml': ['infra'],
  '.github/workflows/pipeline-image.yml': ['image'],
  'apps/web/src/routes/+page.svelte': [],
  'apps/api/package.json': [],
  'README.md': [],
  '.github/workflows/ci.yml': [],
};

test('each required check wakes for its own paths and no others, as grep -E sees them', async () => {
  const patterns = {
    infra: await pattern('infra.yml'),
    image: await pattern('pipeline-image.yml'),
  };
  for (const [path, expected] of Object.entries(cases)) {
    const woken = [];
    for (const [check, regex] of Object.entries(patterns)) {
      if (await grepE(regex, path)) woken.push(check);
    }
    assert.deepEqual(woken, expected, path);
  }
});

test('the workflow runs the script with the variables it reads', async () => {
  const text = await workflow('changes.yml');
  assert.match(text, /run: \.github\/scripts\/relevant\.sh \| tee -a "\$GITHUB_OUTPUT"/);
  assert.match(text, /shell: bash\n/);
  assert.match(text, /PATTERN: \$\{\{ inputs\.pattern \}\}/);
  assert.match(text, /PR: \$\{\{ github\.event\.pull_request\.number \}\}/);
  assert.match(text, /GH_TOKEN: \$\{\{ github\.token \}\}/);
});

// The fake gh answers from API-shaped JSON and applies the script's own --jq filter with jq.
async function detect({ pr = '7', files, changed = files.length, regex }) {
  const dir = await mkdtemp(join(tmpdir(), 'relevant-'));
  await writeFile(join(dir, 'files.json'), JSON.stringify(files));
  await writeFile(join(dir, 'pull.json'), JSON.stringify({ number: 7, changed_files: changed }));
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh
fixture=${dir}/pull.json
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) shift; filter="$1" ;;
    */files) fixture=${dir}/files.json ;;
  esac
  shift
done
jq -r "$filter" "$fixture"
`,
  );
  await chmod(join(dir, 'gh'), 0o755);
  const { stdout } = await run('bash', [script], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      PR: pr,
      PATTERN: regex,
      GITHUB_REPOSITORY: 'owner/repo',
    },
  });
  return stdout.trim();
}

const files = [
  { filename: 'apps/web/a.ts' },
  { filename: 'infra/new.tf', previous_filename: 'infra/old.tf' },
];

test('a matching path makes the pull request relevant', async () => {
  assert.equal(await detect({ files, regex: '^infra/new' }), 'relevant=true');
});

test('a renamed file matches on its old path too', async () => {
  assert.equal(await detect({ files, regex: '^infra/old' }), 'relevant=true');
});

test('no matching path skips the check', async () => {
  assert.equal(await detect({ files, regex: '^pipeline/' }), 'relevant=false');
});

test('a file list cut short by the API counts as relevant', async () => {
  assert.equal(await detect({ files, changed: 3001, regex: '^pipeline/' }), 'relevant=true');
});

test('a pull request with no changed files skips the check', async () => {
  assert.equal(await detect({ files: [], regex: '^infra/' }), 'relevant=false');
});

test('an event without a pull request is always relevant', async () => {
  assert.equal(await detect({ pr: '', files: [], regex: '^nothing$' }), 'relevant=true');
});
