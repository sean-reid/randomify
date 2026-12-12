import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RotateError,
  describeDryRun,
  jobDatabaseUrl,
  parameterName,
  readDatabaseUrl,
  realDeps,
  rotate,
  scramVerifier,
  type RotateDeps,
} from './rotate-role.js';

const OWNER =
  'postgres://owner:owner-secret@ep-cool-123-pooler.us-west-2.aws.neon.tech/neondb?sslmode=require';

function fakeDeps(
  overrides: Partial<RotateDeps> = {},
): RotateDeps & { calls: string[]; url?: string; verifier?: string } {
  const calls: string[] = [];
  const deps: RotateDeps & { calls: string[]; url?: string; verifier?: string } = {
    calls,
    setRolePassword: (_role, verifier) => {
      calls.push('alter');
      deps.verifier = verifier;
      return Promise.resolve();
    },
    putParameter: (_name, value) => {
      calls.push('put');
      deps.url = value;
      return Promise.resolve();
    },
    checkLogin: () => {
      calls.push('login');
      return Promise.resolve('job_weights');
    },
    ...overrides,
  };
  return deps;
}

const options = { environment: 'staging', job: 'weights', ownerUrl: OWNER } as const;

describe('scramVerifier', () => {
  it('has the shape Postgres stores and is deterministic for a salt', () => {
    const salt = Buffer.from('0123456789abcdef');
    const verifier = scramVerifier('secret', salt);
    expect(verifier).toMatch(
      /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/,
    );
    expect(scramVerifier('secret', salt)).toBe(verifier);
    expect(scramVerifier('secret')).not.toBe(verifier);
    expect(verifier).not.toContain('secret');
  });

  it('refuses a password it cannot encode as SASLprep leaves it', () => {
    expect(() => scramVerifier('pass word')).toThrow(/printable ASCII/);
  });
});

describe('jobDatabaseUrl', () => {
  it('points at the direct host as the job role with a verified channel', () => {
    const url = new URL(jobDatabaseUrl(OWNER, 'job_weights', 'pw'));
    expect(url.username).toBe('job_weights');
    expect(url.password).toBe('pw');
    expect(url.hostname).toBe('ep-cool-123.us-west-2.aws.neon.tech');
    expect(url.pathname).toBe('/neondb');
    expect([...url.searchParams]).toEqual([
      ['sslmode', 'verify-full'],
      ['channel_binding', 'require'],
    ]);
  });
});

describe('readDatabaseUrl', () => {
  it('reads DATABASE_URL among other settings, quoted or not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rotate-'));
    const file = join(dir, 'dev.env');
    writeFileSync(file, `LIMIT=5\nexport DATABASE_URL="${OWNER}"\n`);
    expect(readDatabaseUrl(file)).toBe(OWNER);
    writeFileSync(file, `DATABASE_URL=${OWNER}\n`);
    expect(readDatabaseUrl(file)).toBe(OWNER);
    writeFileSync(file, 'LIMIT=5\n');
    expect(() => readDatabaseUrl(file)).toThrow(/no DATABASE_URL/);
  });
});

describe('rotate', () => {
  it('sets the password, writes the parameter, then checks the login', async () => {
    const deps = fakeDeps();
    await rotate(options, deps);
    expect(deps.calls).toEqual(['alter', 'put', 'login']);
    expect(new URL(deps.url!).username).toBe('job_weights');
  });

  it('stores a password that matches the verifier it sent', async () => {
    const deps = fakeDeps();
    await rotate(options, deps);
    const password = decodeURIComponent(new URL(deps.url!).password);
    const [, params] = deps.verifier!.split('$');
    const [iterations, salt] = params!.split(':');
    expect(scramVerifier(password, Buffer.from(salt!, 'base64'), Number(iterations))).toBe(
      deps.verifier,
    );
  });

  it('writes nothing when the ALTER ROLE fails', async () => {
    const deps = fakeDeps({
      setRolePassword: () => Promise.reject(new Error('role "job_weights" does not exist')),
    });
    const error = await rotate(options, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RotateError);
    expect((error as Error).message).toContain('Nothing changed');
    expect((error as Error).message).toContain('run migrate first');
    expect(deps.calls).toEqual([]);
  });

  it('says the database changed when the parameter write fails, without leaking secrets', async () => {
    let secretUrl = '';
    const deps = fakeDeps({
      putParameter: (_name, value) => {
        secretUrl = value;
        return Promise.reject(new Error(`AccessDenied while writing ${value}`));
      },
    });
    const error = (await rotate(options, deps).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(
      'set in the database but /randomify/staging/weights/database-url was not written',
    );
    expect(error.message).toContain('still holds the old connection string');
    expect(error.message).toContain('Run the same command again');
    expect(error.message).not.toContain(secretUrl);
    expect(error.message).not.toContain(new URL(secretUrl).password);
    expect(deps.calls).toEqual(['alter']);
  });

  it('reports a failed login check as written but unverified', async () => {
    const deps = fakeDeps({ checkLogin: () => Promise.reject(new Error('timeout')) });
    const error = (await rotate(options, deps).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(
      'the password is set and /randomify/staging/weights/database-url is written, but a login',
    );
  });
});

describe('putParameter', () => {
  it('passes the value on stdin and never in argv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-aws-'));
    const script = join(dir, 'aws');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\n`);
    chmodSync(script, 0o755);
    const value = 'postgres://job_weights:s3cr3t@host/db';
    await realDeps(OWNER, { AWS_REGION: 'us-west-2' }, script).putParameter(
      parameterName('dev', 'weights'),
      value,
    );
    const argv = readFileSync(join(dir, 'argv'), 'utf8').trim().split('\n');
    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(value);
    expect(argv.join(' ')).not.toContain('s3cr3t');
    expect(argv).toEqual([
      'ssm',
      'put-parameter',
      '--region',
      'us-west-2',
      '--overwrite',
      '--type',
      'SecureString',
      '--name',
      '/randomify/dev/weights/database-url',
      '--key-id',
      'alias/randomify-jobs',
      '--value',
      'file:///dev/stdin',
    ]);
  });

  it('turns a failing aws into an error carrying its stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-aws-'));
    const script = join(dir, 'aws');
    writeFileSync(script, '#!/bin/sh\ncat > /dev/null\necho "ExpiredToken" >&2\nexit 254\n');
    chmodSync(script, 0o755);
    await expect(realDeps(OWNER, {}, script).putParameter('/x', 'v')).rejects.toThrow(
      /aws exited 254: ExpiredToken/,
    );
  });
});

describe('describeDryRun', () => {
  it('names the steps and holds no credentials', () => {
    const text = describeDryRun(options).join('\n');
    expect(text).toContain('/randomify/staging/weights/database-url');
    expect(text).toContain('job_weights');
    expect(text).not.toContain('owner-secret');
    expect(text).not.toContain('owner:');
  });
});
