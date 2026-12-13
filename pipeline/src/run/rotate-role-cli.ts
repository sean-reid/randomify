import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ConfigError } from './env.js';
import { runCli } from './cli.js';
import {
  API_TARGET,
  ENVIRONMENTS,
  ROTATE_TARGETS,
  describeApiDryRun,
  describeDryRun,
  hyperdriveId,
  hyperdriveInstructions,
  readDatabaseUrl,
  realDeps,
  rotate,
  rotateApi,
  type Environment,
  type RotateJob,
} from './rotate-role.js';

const USAGE = `usage: rotate-neon-role <${ENVIRONMENTS.join('|')}> <${ROTATE_TARGETS.join('|')}> [--dry-run] [--env-file <path>] [--out <path>]
  api needs --out, a new file the connection URL is written to (mode 600); the other targets write to SSM
  NEON_API_KEY and NEON_PROJECT_ID name a Neon API key and the project it can manage, since Neon sets the password`;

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

function valueOf(args: string[], flagName: string): string | undefined {
  const at = args.indexOf(flagName);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith('--')) throw new ConfigError(`${flagName} needs a path\n${USAGE}`);
  return value;
}

/** apps/api/wrangler.toml, read from the same checkout as the pipeline. */
function readWranglerToml(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(
    join(resolve(here, '..', '..', '..'), 'apps', 'api', 'wrangler.toml'),
    'utf8',
  );
}

await runCli(async () => {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const envFile = valueOf(args, '--env-file');
  const out = valueOf(args, '--out');
  const positional = args.filter(
    (a, i) => !a.startsWith('--') && !['--env-file', '--out'].includes(args[i - 1] ?? ''),
  );
  const environment = pick(positional[0], ENVIRONMENTS, 'environment');
  const target = pick(positional[1], ROTATE_TARGETS, 'target');
  const ownerUrl = readDatabaseUrl(envFile ?? defaultEnvFile(environment));
  const dryRun = args.includes('--dry-run');
  const apiKey = process.env.NEON_API_KEY ?? '';
  const projectId = process.env.NEON_PROJECT_ID ?? '';
  if (!dryRun && (!apiKey || !projectId)) {
    throw new ConfigError(`NEON_API_KEY and NEON_PROJECT_ID are required\n${USAGE}`);
  }
  const deps = (): ReturnType<typeof realDeps> =>
    realDeps(ownerUrl, { apiKey, projectId }, process.env, 'aws', console.log);

  if (target === API_TARGET) {
    if (!out) throw new ConfigError(`api needs --out <path>\n${USAGE}`);
    const id = hyperdriveId(readWranglerToml(), environment);
    const options = {
      environment,
      ownerUrl,
      out: resolve(out),
      secrets: [apiKey],
      log: console.log,
    };
    if (dryRun) {
      console.log(['dry run, nothing will change:', ...describeApiDryRun(options)].join('\n'));
      return;
    }
    await rotateApi(options, deps());
    console.log(
      ['', `done: api on ${environment}`, ...hyperdriveInstructions(id, options.out)].join('\n'),
    );
    return;
  }

  if (out) throw new ConfigError(`--out applies to api only\n${USAGE}`);
  const job: RotateJob = target;
  const options = { environment, job, ownerUrl, secrets: [apiKey], log: console.log };

  if (dryRun) {
    console.log(['dry run, nothing will change:', ...describeDryRun(options)].join('\n'));
    return;
  }
  if (!process.env.AWS_PROFILE) throw new ConfigError('AWS_PROFILE must name the profile to use');
  await rotate(options, deps());
  console.log(`done: ${job} on ${environment}`);
});
