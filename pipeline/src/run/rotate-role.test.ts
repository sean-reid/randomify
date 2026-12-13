import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RotateError,
  describeApiDryRun,
  describeDryRun,
  hyperdriveId,
  hyperdriveInstructions,
  rotateApi,
  jobDatabaseUrl,
  parameterName,
  readDatabaseUrl,
  realDeps,
  rotate,
  setSqlPassword,
  type RotateDeps,
} from './rotate-role.js';

const NEW_PASSWORD = 'NeonGenerated123';
const NEON = { apiKey: 'key', projectId: 'prj-1' };
const OWNER =
  'postgres://owner:owner-secret@ep-cool-123-pooler.us-west-2.aws.neon.tech/neondb?sslmode=require';

function fakeDeps(
  overrides: Partial<RotateDeps> = {},
): RotateDeps & { calls: string[]; url?: string } {
  const calls: string[] = [];
  const deps: RotateDeps & { calls: string[]; url?: string } = {
    calls,
    resetPassword: () => {
      calls.push('reset');
      return Promise.resolve(NEW_PASSWORD);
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
    expect(deps.calls).toEqual(['reset', 'put', 'login']);
    expect(new URL(deps.url!).username).toBe('job_weights');
    expect(new URL(deps.url!).password).toBe(NEW_PASSWORD);
  });

  it('writes nothing when the reset fails, and keeps the API key out of the message', async () => {
    const deps = fakeDeps({
      resetPassword: () => Promise.reject(new Error('Neon API refused key neon-key-secret')),
    });
    const error = await rotate({ ...options, secrets: ['neon-key-secret'] }, deps).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RotateError);
    expect((error as Error).message).toContain('keeps its old password');
    expect((error as Error).message).not.toContain('neon-key-secret');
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
    expect(deps.calls).toEqual(['reset']);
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
    await realDeps(OWNER, NEON, { AWS_REGION: 'us-west-2' }, script).putParameter(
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
    await expect(realDeps(OWNER, NEON, {}, script).putParameter('/x', 'v')).rejects.toThrow(
      /aws exited 254: ExpiredToken/,
    );
  });
});

describe('setSqlPassword', () => {
  it('refuses a role it does not manage before connecting', async () => {
    await expect(setSqlPassword(OWNER, 'neondb_owner', 'abc')).rejects.toThrow(/unknown role/);
  });

  it('refuses a password that could break out of the literal', async () => {
    await expect(setSqlPassword(OWNER, 'job_thumbs', "abc'; DROP ROLE x; --")).rejects.toThrow(
      /malformed password/,
    );
  });
});

describe('describeDryRun', () => {
  it('names the steps and holds no credentials', () => {
    const text = describeDryRun(options).join('\n');
    expect(text).toContain('/randomify/staging/weights/database-url');
    expect(text).toContain('job_weights');
    expect(text).toContain('endpoint ep-cool-123 ');
    expect(text).not.toContain('owner-secret');
    expect(text).not.toContain('owner:');
  });
});

describe('rotateApi', () => {
  const scratch = (): string => join(mkdtempSync(join(tmpdir(), 'rotate-api-')), 'api.url');
  const apiDeps = (
    overrides: Partial<Pick<RotateDeps, 'resetPassword' | 'checkLogin'>> = {},
  ): Pick<RotateDeps, 'resetPassword' | 'checkLogin'> & { resets: string[] } => {
    const resets: string[] = [];
    return {
      resets,
      resetPassword: (role) => {
        resets.push(role);
        return Promise.resolve(NEW_PASSWORD);
      },
      checkLogin: () => Promise.resolve('api_reader'),
      ...overrides,
    };
  };

  it('writes the URL to a new owner-only file and logs no secret', async () => {
    const out = scratch();
    const deps = apiDeps();
    const logs: string[] = [];
    await rotateApi(
      { environment: 'staging', ownerUrl: OWNER, out, log: (m) => logs.push(m) },
      deps,
    );
    const url = new URL(readFileSync(out, 'utf8').trim());
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(url.username).toBe('api_reader');
    expect(url.host).toBe('ep-cool-123.us-west-2.aws.neon.tech');
    expect(url.password).toBe(NEW_PASSWORD);
    expect(deps.resets).toEqual(['api_reader']);
    expect(logs.join('\n')).not.toContain(NEW_PASSWORD);
    expect(logs.join('\n')).not.toContain('owner-secret');
  });

  it('refuses to overwrite and leaves the role and the file alone', async () => {
    const out = scratch();
    writeFileSync(out, 'keep me\n');
    const deps = apiDeps();
    await expect(rotateApi({ environment: 'staging', ownerUrl: OWNER, out }, deps)).rejects.toThrow(
      /could not create .*Nothing changed/s,
    );
    expect(deps.resets).toEqual([]);
    expect(readFileSync(out, 'utf8')).toBe('keep me\n');
  });

  it('removes the file when the password cannot be set', async () => {
    const out = scratch();
    const deps = apiDeps({
      resetPassword: () => Promise.reject(new Error('role does not exist')),
    });
    await expect(rotateApi({ environment: 'dev', ownerUrl: OWNER, out }, deps)).rejects.toThrow(
      /could not set the password.*role does not exist/s,
    );
    expect(existsSync(out)).toBe(false);
  });

  it('removes the file and scrubs the API key when the password cannot be set', async () => {
    const out = scratch();
    const deps = apiDeps({
      resetPassword: () => Promise.reject(new Error('Neon API refused key neon-key-secret')),
    });
    const error = (await rotateApi(
      { environment: 'dev', ownerUrl: OWNER, out, secrets: ['neon-key-secret'] },
      deps,
    ).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain('neon-key-secret');
    expect(existsSync(out)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'says the password is lost and removes the file when the URL cannot be written',
    async () => {
      const out = scratch();
      const deps = apiDeps({
        resetPassword: () => {
          chmodSync(out, 0o400);
          return Promise.resolve(NEW_PASSWORD);
        },
      });
      const error = (await rotateApi({ environment: 'dev', ownerUrl: OWNER, out }, deps).catch(
        (e: unknown) => e,
      )) as Error;
      expect(error).toBeInstanceOf(RotateError);
      expect(error.message).toMatch(/password was reset but .* could not be written/);
      expect(error.message).not.toContain(NEW_PASSWORD);
      expect(existsSync(out)).toBe(false);
    },
  );

  it('keeps the file and scrubs secrets when the login check fails', async () => {
    const out = scratch();
    const deps = apiDeps({
      checkLogin: (url) => Promise.reject(new Error(`cannot reach ${url}`)),
    });
    const error = (await rotateApi({ environment: 'dev', ownerUrl: OWNER, out }, deps).then(
      () => new Error('did not fail'),
      (e: unknown) => e,
    )) as Error;
    const password = new URL(readFileSync(out, 'utf8').trim()).password;
    expect(error.message).toMatch(/login with that URL failed/);
    expect(error.message).not.toContain(password);
    expect(error.message).toContain('[redacted]');
  });

  it('dry run names the steps and holds no credentials', () => {
    const text = describeApiDryRun({ environment: 'staging', ownerUrl: OWNER, out: '/tmp/x' }).join(
      '\n',
    );
    expect(text).toContain('api_reader');
    expect(text).toContain('/tmp/x');
    expect(text).not.toContain('owner-secret');
  });
});

describe('hyperdriveId', () => {
  const toml = readFileSync(new URL('../../../apps/api/wrangler.toml', import.meta.url), 'utf8');

  it('finds a distinct id for each environment in the API config', () => {
    const ids = (['dev', 'staging', 'production'] as const).map((e) => hyperdriveId(toml, e));
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(3);
    expect(toml).toContain(`id = "${ids[1]}"`);
  });

  it('reads the id under its own header only', () => {
    const text =
      '[[hyperdrive]]\nbinding = "H"\n[[env.staging.hyperdrive]]\nid = "' + 'a'.repeat(32) + '"\n';
    expect(hyperdriveId(text, 'staging')).toBe('a'.repeat(32));
    expect(() => hyperdriveId(text, 'dev')).toThrow(/no \[\[hyperdrive\]\] id/);
    expect(() => hyperdriveId(text, 'production')).toThrow(/env\.production\.hyperdrive/);
  });
});

describe('hyperdriveInstructions quoting', () => {
  it('survives quotes, spaces and substitutions in the path', () => {
    const dir = mkdtempSync(join(tmpdir(), "rotate-api-it's $(touch pwned) `x` "));
    const out = join(dir, "a'b; touch pwned2 #.url");
    const password = 'Zy-_0123456789abcXYZ';
    writeFileSync(out, `postgres://api_reader:${password}@host.example/neondb\n`);
    const lines = hyperdriveInstructions('c'.repeat(32), out);
    const command = lines.find((l) => l.includes('hyperdrive update'))!;
    const substitution = /--origin-password (.*)$/.exec(command)![1]!;
    const echoed = execFileSync('sh', ['-c', `printf %s ${substitution}`], {
      encoding: 'utf8',
      cwd: dir,
    });
    expect(echoed).toBe(password);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
    expect(existsSync(join(dir, 'pwned2'))).toBe(false);
    const rm = lines.find((l) => l.trim().startsWith('rm '))!;
    execFileSync('sh', ['-c', rm.trim()], { cwd: dir });
    expect(existsSync(out)).toBe(false);
    expect(lines.join('\n')).toMatch(/visible in local process arguments/);
  });
});

describe('hyperdriveInstructions', () => {
  it('names the update command and extracts the password from the file by itself', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'rotate-api-')), 'api.url');
    const password = 'Ab-_0123456789xyzXYZ';
    writeFileSync(
      out,
      `postgres://api_reader:${password}@host.example/neondb?sslmode=verify-full\n`,
    );
    const lines = hyperdriveInstructions('b'.repeat(32), out);
    const command = lines.find((l) => l.includes('hyperdrive update'))!;
    expect(command).toContain(`hyperdrive update ${'b'.repeat(32)} --origin-user api_reader`);
    expect(lines.join('\n')).not.toContain(password);
    const substitution = /--origin-password (.*)$/.exec(command)![1]!;
    const echoed = execFileSync('sh', ['-c', `printf %s ${substitution}`], { encoding: 'utf8' });
    expect(echoed).toBe(password);
  });
});
