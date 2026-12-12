import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { directUrl } from './db.js';
import { ConfigError } from './env.js';
import { JOB_ROLE_NAMES, type JobRole } from './job-roles.js';

export const ENVIRONMENTS = ['dev', 'staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const ROTATE_JOBS = ['refresh', 'resolve', 'thumbs', 'weights'] as const;
export type RotateJob = (typeof ROTATE_JOBS)[number];

const SCRAM_ITERATIONS = 4096;
const KMS_ALIAS = 'alias/randomify-jobs';
const DEFAULT_REGION = 'us-west-2';
const VERIFIER_SHAPE = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

const hmac = (key: Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/** A fresh 32-byte password, URL-safe so it needs no escaping in a connection string. */
export function generatePassword(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The SCRAM-SHA-256 verifier Postgres stores for a password, so the server
 * never sees the plaintext. The password must be ASCII, which SASLprep leaves unchanged.
 */
export function scramVerifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations: number = SCRAM_ITERATIONS,
): string {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('password must be printable ASCII');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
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
  /** Run ALTER ROLE through the owner connection. */
  setRolePassword(role: string, verifier: string): Promise<void>;
  /** Store the job's connection string as a SecureString. */
  putParameter(name: string, value: string): Promise<void>;
  /** Open the job's own connection and return the role the server reports. */
  checkLogin(url: string): Promise<string>;
}

export interface RotateOptions {
  environment: Environment;
  job: RotateJob;
  ownerUrl: string;
  log?: (message: string) => void;
}

/** A failed step, with what it left behind in words an operator can act on. */
export class RotateError extends Error {}

function scrub(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

/**
 * Give a job role a new random password and publish its connection string.
 * Order: ALTER ROLE with a locally computed verifier, then the SSM write, then
 * a login check. The plaintext lives only in this process and in the SSM value.
 */
export async function rotate(options: RotateOptions, deps: RotateDeps): Promise<void> {
  const { environment, job } = options;
  const log = options.log ?? (() => {});
  const role = roleFor(job);
  const name = parameterName(environment, job);
  const password = generatePassword();
  const url = jobDatabaseUrl(options.ownerUrl, role, password);
  const secrets = [password, url, options.ownerUrl];
  const fail = (message: string, error: unknown): never => {
    const reason = scrub(error instanceof Error ? error.message : String(error), secrets);
    throw new RotateError(`${message}\n  cause: ${reason}`);
  };

  try {
    await deps.setRolePassword(role, scramVerifier(password));
  } catch (error) {
    return fail(
      `${role} on ${environment}: could not set the password. Nothing changed: the role keeps its old password and ${name} is untouched. If the role does not exist, run migrate first.`,
      error,
    );
  }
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

export function describeDryRun(options: RotateOptions): string[] {
  const role = roleFor(options.job);
  const target = new URL(directUrl(options.ownerUrl));
  return [
    `environment: ${options.environment}`,
    `role: ${role}`,
    `database: ${target.host}${target.pathname}`,
    '1. generate a 32-byte random password and compute its SCRAM-SHA-256 verifier locally',
    `2. connect as the owner and run ALTER ROLE ${role} PASSWORD '<verifier>'`,
    `3. put SSM parameter ${parameterName(options.environment, options.job)} (SecureString, key ${KMS_ALIAS}, value on stdin)`,
    `4. connect as ${role} with sslmode=verify-full and channel_binding=require to confirm the login`,
  ];
}

export function realDeps(
  ownerUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  command = 'aws',
): RotateDeps {
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || DEFAULT_REGION;
  return {
    async setRolePassword(role, verifier) {
      if (!JOB_ROLE_NAMES.includes(role as JobRole)) throw new Error(`unknown role ${role}`);
      if (!VERIFIER_SHAPE.test(verifier)) throw new Error('malformed verifier');
      const client = new Client({ connectionString: directUrl(ownerUrl) });
      await client.connect();
      try {
        await client.query(`ALTER ROLE ${role} PASSWORD '${verifier}'`);
      } finally {
        await client.end().catch(() => {});
      }
    },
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
