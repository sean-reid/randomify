import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';
import { directUrl } from './db.js';
import { ConfigError } from './env.js';
import { API_ROLE, MANAGED_ROLE_NAMES, type JobRole } from './job-roles.js';
import { endpointId, resetRolePassword } from './neon-password.js';

export const ENVIRONMENTS = ['dev', 'staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const ROTATE_JOBS = ['refresh', 'resolve', 'thumbs', 'weights'] as const;
export type RotateJob = (typeof ROTATE_JOBS)[number];

/** `api` rotates the API role, whose connection string goes to Hyperdrive instead of SSM. */
export const API_TARGET = 'api';
export const ROTATE_TARGETS = [...ROTATE_JOBS, API_TARGET] as const;
export type RotateTarget = (typeof ROTATE_TARGETS)[number];

const KMS_ALIAS = 'alias/randomify-jobs';
const DEFAULT_REGION = 'us-west-2';

/** A fresh 32-byte password, URL-safe so it needs no escaping in a connection string. */
export function generatePassword(): string {
  return randomBytes(32).toString('base64url');
}

/** The job's connection string: the direct host, its own role, and a verified TLS channel. */
export function jobDatabaseUrl(ownerUrl: string, role: string, password: string): string {
  const url = new URL(directUrl(ownerUrl));
  url.username = role;
  url.password = password;
  url.search = '';
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('channel_binding', 'require');
  return url.toString();
}

export function parameterName(environment: Environment, job: RotateJob): string {
  return `/randomify/${environment}/${job}/database-url`;
}

export function roleFor(job: RotateJob): JobRole {
  return `job_${job}`;
}

/** DATABASE_URL from a dotenv-style file, tolerating `export` and quotes. */
export function readDatabaseUrl(envFile: string): string {
  let text: string;
  try {
    text = readFileSync(envFile, 'utf8');
  } catch {
    throw new ConfigError(`cannot read ${envFile}`);
  }
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/.exec(line);
    if (match) return match[1]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  throw new ConfigError(`${envFile} has no DATABASE_URL`);
}

export interface RotateDeps {
  /** Have Neon set a new password for the role and return it once it applies. */
  resetPassword(role: string): Promise<string>;
  /** Store the job's connection string as a SecureString. */
  putParameter(name: string, value: string): Promise<void>;
  /** Open the job's own connection and return the role the server reports. */
  checkLogin(url: string): Promise<string>;
}

export interface RotateOptions {
  environment: Environment;
  job: RotateJob;
  ownerUrl: string;
  /** Kept out of error messages, such as the Neon API key. */
  secrets?: readonly string[];
  log?: (message: string) => void;
}

/** A failed step, with what it left behind in words an operator can act on. */
export class RotateError extends Error {}

function scrub(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

/**
 * Give a job role a new random password and publish its connection string.
 * Order: the Neon API reset, then the SSM write, then a login check. The
 * plaintext lives only in Neon, this process and the SSM value.
 */
export async function rotate(options: RotateOptions, deps: RotateDeps): Promise<void> {
  const { environment, job } = options;
  const log = options.log ?? (() => {});
  const role = roleFor(job);
  const name = parameterName(environment, job);
  const secrets = [options.ownerUrl, ...(options.secrets ?? [])];
  const fail = (message: string, error: unknown): never => {
    const reason = scrub(error instanceof Error ? error.message : String(error), secrets);
    throw new RotateError(`${message}\n  cause: ${reason}`);
  };

  let password: string;
  try {
    password = await deps.resetPassword(role);
  } catch (error) {
    return fail(
      `${role} on ${environment}: could not set the password. The role keeps its old password and ${name} is untouched. If the role does not exist, run migrate first.`,
      error,
    );
  }
  const url = jobDatabaseUrl(options.ownerUrl, role, password);
  secrets.push(password, url);
  log(`${role}: password set in the database`);

  try {
    await deps.putParameter(name, url);
  } catch (error) {
    return fail(
      `${role} on ${environment}: the new password is set in the database but ${name} was not written. The parameter still holds the old connection string, which no longer works. Run the same command again to set a new password and write it.`,
      error,
    );
  }
  log(`${name}: written`);

  try {
    const who = await deps.checkLogin(url);
    if (who !== role) throw new Error(`connected as ${who}`);
  } catch (error) {
    return fail(
      `${role} on ${environment}: the password is set and ${name} is written, but a login with the stored URL failed. Check that the host is reachable and the role can connect, then run the command again if it keeps failing.`,
      error,
    );
  }
  log(`${role}: login verified`);
}

export interface RotateApiOptions {
  environment: Environment;
  ownerUrl: string;
  /** Where the new connection URL is written, mode 600. Must not exist. */
  out: string;
  /** Kept out of error messages, such as the Neon API key. */
  secrets?: readonly string[];
  log?: (message: string) => void;
}

/**
 * Give the API role a new random password and write its connection string to a
 * new owner-only file. The file is created empty first so a path that cannot
 * be written fails before the password changes, and is removed again when the
 * password cannot be set. The plaintext reaches the terminal nowhere.
 */
export async function rotateApi(
  options: RotateApiOptions,
  deps: Pick<RotateDeps, 'resetPassword' | 'checkLogin'>,
): Promise<void> {
  const { environment, out } = options;
  const log = options.log ?? (() => {});
  const secrets = [options.ownerUrl, ...(options.secrets ?? [])];
  const fail = (message: string, error: unknown): never => {
    const reason = scrub(error instanceof Error ? error.message : String(error), secrets);
    throw new RotateError(`${message}\n  cause: ${reason}`);
  };

  try {
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    return fail(
      `${API_ROLE} on ${environment}: could not create ${out}. Nothing changed: the role keeps its old password. The file must not already exist.`,
      error,
    );
  }
  log(`${out}: created with mode 600`);

  let password: string;
  try {
    password = await deps.resetPassword(API_ROLE);
  } catch (error) {
    unlinkSync(out);
    return fail(
      `${API_ROLE} on ${environment}: could not set the password. The role keeps its old password and ${out} was removed. If the role does not exist, run migrate first.`,
      error,
    );
  }
  const url = jobDatabaseUrl(options.ownerUrl, API_ROLE, password);
  secrets.push(password, url);
  try {
    writeFileSync(out, `${url}\n`, { mode: 0o600 });
  } catch (error) {
    try {
      unlinkSync(out);
    } catch {
      // Already gone or not removable; the message says to delete it.
    }
    return fail(
      `${API_ROLE} on ${environment}: the password was reset but ${out} could not be written, so the new password is lost and the old one no longer works. Delete ${out} if it is still there and run the command again.`,
      error,
    );
  }
  log(`${API_ROLE}: password set in the database`);

  try {
    const who = await deps.checkLogin(url);
    if (who !== API_ROLE) throw new Error(`connected as ${who}`);
  } catch (error) {
    return fail(
      `${API_ROLE} on ${environment}: the password is set and ${out} is written, but a login with that URL failed. Check that the host is reachable and the role can connect, then run the command again with a new --out path.`,
      error,
    );
  }
  log(`${API_ROLE}: login verified`);
}

/** The `[[hyperdrive]]` id for an environment in apps/api/wrangler.toml; dev is the top-level binding. */
export function hyperdriveId(wranglerToml: string, environment: Environment): string {
  const header = environment === 'dev' ? '[[hyperdrive]]' : `[[env.${environment}.hyperdrive]]`;
  const start = wranglerToml.split('\n').findIndex((line) => line.trim() === header);
  if (start >= 0) {
    for (const line of wranglerToml.split('\n').slice(start + 1)) {
      if (line.trim().startsWith('[')) break;
      const id = /^\s*id\s*=\s*"([0-9a-f]{32})"/.exec(line);
      if (id) return id[1]!;
    }
  }
  throw new ConfigError(`apps/api/wrangler.toml has no ${header} id`);
}

/** A POSIX shell word that expands to exactly `value`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What the operator runs next. Reads the password out of the file so it never appears in this output. */
export function hyperdriveInstructions(id: string, out: string): string[] {
  const password = `"$(sed -E 's#^[^:]+://[^:]+:([^@]*)@.*#\\1#' ${shellQuote(out)})"`;
  return [
    `Point Hyperdrive config ${id} at ${API_ROLE}:`,
    `  pnpm --dir apps/api exec wrangler hyperdrive update ${id} --origin-user ${API_ROLE} --origin-password ${password}`,
    'The password is visible in local process arguments while wrangler runs; the dashboard avoids that.',
    `Or in the dashboard: Workers & Pages, Hyperdrive, the config with id ${id}, Edit, set the user to ${API_ROLE} and the password to the one after the second colon in ${out}.`,
    'Then delete the file:',
    `  rm ${shellQuote(out)}`,
    `The previous password stopped working when the role was rotated, so on a live ${API_ROLE} run the update right away.`,
  ];
}

function resetStep(role: string, ownerUrl: string): string {
  return `ask the Neon API to reset ${role}'s password on endpoint ${endpointId(ownerUrl)} and wait for it to apply`;
}

function throwawayNote(role: string): string[] {
  return [
    `   (if ${role} has no password yet, a random throwaway is set first with ALTER ROLE, since Neon resets only an existing one)`,
  ];
}

export function describeApiDryRun(options: RotateApiOptions): string[] {
  const target = new URL(directUrl(options.ownerUrl));
  return [
    `environment: ${options.environment}`,
    `role: ${API_ROLE}`,
    `database: ${target.host}${target.pathname}`,
    `1. create ${options.out} with mode 600, failing if it exists`,
    `2. ${resetStep(API_ROLE, options.ownerUrl)}, then write the connection URL to ${options.out}`,
    ...throwawayNote(API_ROLE),
    `3. connect as ${API_ROLE} with sslmode=verify-full and channel_binding=require to confirm the login`,
    '4. print the wrangler command that points Hyperdrive at the role',
  ];
}

export function describeDryRun(options: RotateOptions): string[] {
  const role = roleFor(options.job);
  const target = new URL(directUrl(options.ownerUrl));
  return [
    `environment: ${options.environment}`,
    `role: ${role}`,
    `database: ${target.host}${target.pathname}`,
    `1. ${resetStep(role, options.ownerUrl)}`,
    ...throwawayNote(role),
    `2. put SSM parameter ${parameterName(options.environment, options.job)} (SecureString, key ${KMS_ALIAS}, value on stdin)`,
    `3. connect as ${role} with sslmode=verify-full and channel_binding=require to confirm the login`,
  ];
}

/** ALTER ROLE through the owner connection, for the throwaway a role without a password needs. */
export async function setSqlPassword(
  ownerUrl: string,
  role: string,
  password: string | null,
): Promise<void> {
  if (!MANAGED_ROLE_NAMES.includes(role as JobRole)) throw new Error(`unknown role ${role}`);
  if (password !== null && !/^[A-Za-z0-9_-]+$/.test(password))
    throw new Error('malformed password');
  const client = new Client({ connectionString: directUrl(ownerUrl) });
  await client.connect();
  try {
    await client.query(
      `ALTER ROLE ${role} PASSWORD ${password === null ? 'NULL' : `'${password}'`}`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

export function realDeps(
  ownerUrl: string,
  neon: { apiKey: string; projectId: string },
  env: NodeJS.ProcessEnv = process.env,
  command = 'aws',
  log: (message: string) => void = () => {},
): RotateDeps {
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || DEFAULT_REGION;
  return {
    resetPassword: (role) =>
      resetRolePassword(
        {
          fetch,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          setSqlPassword: (r, password) => setSqlPassword(ownerUrl, r, password),
          throwaway: generatePassword,
          log,
        },
        neon.apiKey,
        neon.projectId,
        endpointId(ownerUrl),
        role,
      ),
    putParameter(name, value) {
      return new Promise((resolve, reject) => {
        const child = spawn(
          command,
          [
            'ssm',
            'put-parameter',
            '--region',
            region,
            '--overwrite',
            '--type',
            'SecureString',
            '--name',
            name,
            '--key-id',
            KMS_ALIAS,
            '--value',
            'file:///dev/stdin',
          ],
          { stdio: ['pipe', 'ignore', 'pipe'], env },
        );
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`aws exited ${code}: ${stderr.trim()}`)),
        );
        child.stdin.end(value);
      });
    },
    async checkLogin(url) {
      const client = new Client({ connectionString: url, enableChannelBinding: true });
      await client.connect();
      try {
        const { rows } = await client.query<{ who: string }>('SELECT current_user AS who');
        return rows[0]!.who;
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
}
