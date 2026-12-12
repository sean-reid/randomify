import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ConfigError } from './env.js';
import { runCli } from './cli.js';
import {
  ENVIRONMENTS,
  ROTATE_JOBS,
  describeDryRun,
  readDatabaseUrl,
  realDeps,
  rotate,
  type Environment,
  type RotateJob,
} from './rotate-role.js';

const USAGE = `usage: rotate-neon-role <${ENVIRONMENTS.join('|')}> <${ROTATE_JOBS.join('|')}> [--dry-run] [--env-file <path>]`;

function pick<T extends string>(value: string | undefined, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) {
    throw new ConfigError(`${what} must be one of ${allowed.join(', ')}\n${USAGE}`);
  }
  return value as T;
}

/** data/musicbrainz/<env>.env under the repo root, or under the main checkout when run from a worktree. */
function defaultEnvFile(environment: Environment): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..', '..');
  const relative = join('data', 'musicbrainz', `${environment}.env`);
  const candidates = [join(repoRoot, relative)];
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    candidates.push(join(resolve(repoRoot, common, '..'), relative));
  } catch {
    // Not a git checkout; the repo-root path is the only candidate.
  }
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

await runCli(async () => {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const envFileAt = args.indexOf('--env-file');
  const envFile = envFileAt >= 0 ? args[envFileAt + 1] : undefined;
  if (envFileAt >= 0 && !envFile) throw new ConfigError(`--env-file needs a path\n${USAGE}`);
  const positional = args.filter(
    (a, i) => !a.startsWith('--') && (envFileAt < 0 || i !== envFileAt + 1),
  );
  const environment = pick(positional[0], ENVIRONMENTS, 'environment');
  const job: RotateJob = pick(positional[1], ROTATE_JOBS, 'job');
  const ownerUrl = readDatabaseUrl(envFile ?? defaultEnvFile(environment));
  const options = { environment, job, ownerUrl, log: console.log };

  if (args.includes('--dry-run')) {
    console.log(['dry run, nothing will change:', ...describeDryRun(options)].join('\n'));
    return;
  }
  if (!process.env.AWS_PROFILE) throw new ConfigError('AWS_PROFILE must name the profile to use');
  await rotate(options, realDeps(ownerUrl));
  console.log(`done: ${job} on ${environment}`);
});
