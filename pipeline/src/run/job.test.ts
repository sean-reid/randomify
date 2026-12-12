import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOOL_OID,
  startFakeServer,
  type FakeServer,
  type Reply,
} from '../testing/fake-pg-server.js';
import { SCHEMA_VERSION } from '../corpus/schema-version.js';
import { EXIT_CODES } from './exit-codes.js';
import { ConfigError } from './env.js';
import { TransientJobError } from './job-types.js';
import {
  DEFAULT_PING_DEADLINE_SECONDS,
  DEFAULT_STOP_GRACE_SECONDS,
  runJob as runJobInProcess,
} from './job-runner.js';

const JOB_JS = fileURLToPath(new URL('../../dist/run/job.js', import.meta.url));
const TOPIC = 'topic-s3cret';
const DB_PASSWORD = 'db-s3cret';

interface Hit {
  method: string;
  path: string;
  title?: string;
  body: string;
}

let http: Server;
let hits: Hit[];
let httpBase: string;
let pg: FakeServer | undefined;

const locked = (value: boolean) => ({ column: 'locked', value: value ? 't' : 'f', oid: BOOL_OID });
const happy = (sql: string): Reply => {
  if (isLock(sql)) return locked(true);
  if (sql.includes('count(*)')) return { column: 'n', value: '0', oid: 23 };
  if (sql.includes("to_regclass('schema_version')")) {
    return { column: 'present', value: 't', oid: BOOL_OID };
  }
  if (sql.includes('FROM schema_version')) {
    return { column: 'version', value: String(SCHEMA_VERSION), oid: 23 };
  }
  return 'ok';
};
const except =
  (match: string, action: Reply) =>
  (sql: string): Reply =>
    sql.includes(match) ? action : happy(sql);
const isLock = (sql: string) => sql.includes('pg_try_advisory_lock');

beforeEach(async () => {
  hits = [];
  http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({
        method: req.method ?? '',
        path: req.url ?? '',
        ...(typeof req.headers.title === 'string' ? { title: req.headers.title } : {}),
        body: Buffer.concat(chunks).toString(),
      });
      res.end('OK');
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  httpBase = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await pg?.close();
  pg = undefined;
  vi.restoreAllMocks();
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  summary: Record<string, unknown>;
  elapsedMs: number;
}

async function startPg(reply: (sql: string, conn: number) => Reply): Promise<string> {
  pg = await startFakeServer((conn, sql) => reply(sql, conn));
  return pg.url.replace('pass', DB_PASSWORD);
}

function runJob(
  args: string[],
  env: Record<string, string>,
  onStarted?: (kill: (signal: NodeJS.Signals) => void) => void,
  script = JOB_JS,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        HEALTHCHECK_URL: `${httpBase}/hc`,
        NTFY_TOPIC: TOPIC,
        NTFY_SERVER: httpBase,
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      let summary: Record<string, unknown> = {};
      try {
        summary = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
      } catch {
        // A crash prints no summary line.
      }
      resolve({ code, stdout, stderr, summary, elapsedMs: Date.now() - began });
    });
    onStarted?.((signal) => child.kill(signal));
  });
}

const pings = () => hits.filter((h) => h.path.startsWith('/hc')).map((h) => h.path);

describe('job entrypoint', () => {
  it.each(['resolve', 'weights', 'thumbs'])(
    'pings start then success and exits 0 when %s finishes',
    async (job) => {
      const DATABASE_URL = await startPg(happy);
      const run = await runJob([job], { DATABASE_URL });

      expect(run.code).toBe(EXIT_CODES.ok);
      expect(pings()).toEqual(['/hc/start', '/hc']);
      expect(hits.some((h) => h.path.includes(TOPIC))).toBe(false);
      expect(run.summary).toMatchObject({ job, outcome: 'done', exitCode: 0 });
    },
  );

  it('sends start but no success when another run holds the lock', async () => {
    const DATABASE_URL = await startPg((sql) => locked(!isLock(sql)));
    const run = await runJob(['weights'], { DATABASE_URL });

    expect(run.code).toBe(EXIT_CODES.ok);
    expect(pings()).toEqual(['/hc/start']);
    expect(run.summary).toMatchObject({ outcome: 'skipped', exitCode: 0 });
  });

  it('pings fail, pushes to ntfy and exits 1 when the job throws', async () => {
    const DATABASE_URL = await startPg(except('DROP SCHEMA', 'error'));
    const run = await runJob(['weights'], { DATABASE_URL });

    expect(run.code).toBe(EXIT_CODES.failure);
    expect(pings()).toEqual(['/hc/start', '/hc/fail']);
    const push = hits.find((h) => h.path === `/${TOPIC}`);
    expect(push).toMatchObject({ method: 'POST', title: 'randomify weights failed' });
    expect(push?.body).not.toContain(DB_PASSWORD);
    expect(run.summary).toMatchObject({ outcome: 'failed', exitCode: 1 });
    for (const secret of [TOPIC, DB_PASSWORD]) {
      expect(run.stdout + run.stderr).not.toContain(secret);
    }
  });

  it('exits 75 within the grace period when SIGTERM arrives mid-run', async () => {
    const DATABASE_URL = await startPg(except('DROP SCHEMA', 'hang'));
    const run = await runJob(['weights'], { DATABASE_URL, STOP_GRACE_SECONDS: '1' }, (kill) => {
      const wait = setInterval(() => {
        if (pg?.queries.some((q) => q.sql.includes('DROP SCHEMA'))) {
          clearInterval(wait);
          kill('SIGTERM');
        }
      }, 20);
    });

    expect(run.code).toBe(EXIT_CODES.transient);
    expect(run.elapsedMs).toBeLessThan(8_000);
    expect(pings()).toEqual(['/hc/start', '/hc/fail']);
    expect(hits.some((h) => h.path === `/${TOPIC}`)).toBe(false);
    expect(run.summary).toMatchObject({ outcome: 'stopped', exitCode: 75 });
  });

  it('exits 75 when the runtime cap is reached', async () => {
    const DATABASE_URL = await startPg(except('DROP SCHEMA', 'hang'));
    const run = await runJob(['weights'], {
      DATABASE_URL,
      MAX_RUNTIME_SECONDS: '1',
      STOP_GRACE_SECONDS: '1',
    });

    expect(run.code).toBe(EXIT_CODES.transient);
    expect(run.summary).toMatchObject({ outcome: 'stopped', exitCode: 75 });
  });

  it('exits 2 for an unknown job name and for none, without pinging', async () => {
    for (const args of [['bogus'], []]) {
      const run = await runJob(args, { DATABASE_URL: 'postgres://unused' });
      expect(run.code).toBe(EXIT_CODES.usage);
      expect(run.stderr).toContain('usage: job <refresh|resolve|weights|thumbs|load>');
    }
    expect(hits).toEqual([]);
  });

  it('prints one summary line with the duration and peak RSS', async () => {
    const DATABASE_URL = await startPg(happy);
    const run = await runJob(['weights'], { DATABASE_URL });

    const lines = run.stdout.trim().split('\n');
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      job: 'weights',
      outcome: 'done',
      exitCode: 0,
      durationSeconds: expect.any(Number),
      peakRssMb: expect.any(Number),
    });
    const rss = run.summary.peakRssMb as number;
    expect(rss).toBeGreaterThan(20);
    expect(rss).toBeLessThan(2_000);
  });

  it('keeps the job exit code when healthchecks and ntfy are unreachable', async () => {
    const DATABASE_URL = await startPg(except('DROP SCHEMA', 'error'));
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadBase = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => dead.close(() => resolve()));

    const failed = await runJob(['weights'], {
      DATABASE_URL,
      HEALTHCHECK_URL: `${deadBase}/hc`,
      NTFY_SERVER: deadBase,
    });
    expect(failed.code).toBe(EXIT_CODES.failure);

    const ok = await startPg(happy);
    const done = await runJob(['weights'], { DATABASE_URL: ok, HEALTHCHECK_URL: `${deadBase}/hc` });
    expect(done.code).toBe(EXIT_CODES.ok);
    expect(done.summary).toMatchObject({ outcome: 'done' });
  }, 60_000);

  it('exits 75 for a connection error pg-retry classifies as transient, 1 for any other', async () => {
    const throwing = (error: Error) => ({
      capSeconds: 60,
      run: () => Promise.reject(error),
    });
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const jobs = {
      reset: throwing(reset),
      held: throwing(new TransientJobError('held')),
      syntax: throwing(new Error('syntax error')),
      config: throwing(new ConfigError('LIMIT is required')),
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(runJobInProcess('reset', {}, jobs)).resolves.toBe(EXIT_CODES.transient);
    await expect(runJobInProcess('held', {}, jobs)).resolves.toBe(EXIT_CODES.transient);
    const printed = vi.mocked(console.error);
    printed.mockClear();
    await expect(runJobInProcess('config', {}, jobs)).resolves.toBe(EXIT_CODES.failure);
    expect(printed.mock.calls.flat().join('\n')).toBe('config failed: LIMIT is required');
    await expect(runJobInProcess('syntax', {}, jobs)).resolves.toBe(EXIT_CODES.failure);
  });

  it("redacts a load step's role URL from a failure", async () => {
    const url = 'postgres://job_thumbs:thumb5-s3cret@ep-x.neon.tech/app';
    const jobs = {
      load: { capSeconds: 60, run: () => Promise.reject(new Error(`cannot reach ${url}`)) },
    };
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(runJobInProcess('load', { DATABASE_URL_THUMBS: url }, jobs)).resolves.toBe(
      EXIT_CODES.failure,
    );
    const out = printed.mock.calls.flat().join('\n');
    expect(out).toContain('[redacted]');
    expect(out).not.toContain('thumb5-s3cret');
  });

  async function runLeaking(mode: string) {
    const secrets = [
      'postgres://us3r:p%40ssw0rd%21@db-host-pooler.internal:5432/app',
      'p@ssw0rd!',
      'p%40ssw0rd%21',
      'us3r',
      'db-host-pooler.internal',
      'db-host.internal',
      `${httpBase}/hc`,
      TOPIC,
    ];
    const run = await runJob(
      [mode],
      { DATABASE_URL: secrets[0]! },
      undefined,
      fileURLToPath(new URL('../testing/leaking-job.mjs', import.meta.url)),
    );
    return { run, secrets };
  }

  it('keeps every secret out of stdout, stderr and the ntfy push', async () => {
    const { run, secrets } = await runLeaking('throw');

    expect(run.code).toBe(EXIT_CODES.failure);
    const push = hits.find((h) => h.path === `/${TOPIC}`);
    expect(push).toBeDefined();
    for (const secret of secrets) {
      expect(run.stdout).not.toContain(secret);
      expect(run.stderr).not.toContain(secret);
      expect(push?.body).not.toContain(secret);
    }
    expect(run.stderr).toContain('[redacted]');
  });

  it("keeps the secrets out of Node's own crash output on an unhandled rejection", async () => {
    const { run, secrets } = await runLeaking('unhandled');

    expect(run.code).toBe(EXIT_CODES.failure);
    expect(run.stderr).toContain('crashed');
    for (const secret of secrets) {
      expect(run.stdout).not.toContain(secret);
      expect(run.stderr).not.toContain(secret);
    }
  });

  it('keeps the summary keys intact when the database user is a short word like job', async () => {
    const DATABASE_URL = (await startPg(happy)).replace('user:', 'job:');
    const run = await runJob(['weights'], { DATABASE_URL });

    expect(run.stdout).toContain('"job":"weights"');
    expect(run.summary).toMatchObject({ job: 'weights', outcome: 'done' });
  });

  describe('with a healthcheck host that never answers', () => {
    let silent: Server;
    let silentUrl: string;

    beforeEach(async () => {
      silent = createServer(() => {});
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}/hc`;
    });

    afterEach(async () => {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    });

    it('stops at once and exits 75 when the lock connection dies mid-run', async () => {
      let queriesAtLoss = -1;
      let lockConn = -1;
      const DATABASE_URL = await startPg((sql, conn) => {
        if (sql.includes('pg_try_advisory_lock')) lockConn = conn;
        if (!sql.includes('DROP SCHEMA')) return happy(sql);
        if (queriesAtLoss < 0) queriesAtLoss = pg!.queries.length;
        pg!.reset(lockConn);
        return 'hang';
      });
      const run = await runJob(['weights'], { DATABASE_URL, HEALTHCHECK_URL: silentUrl });

      expect(run.code).toBe(EXIT_CODES.transient);
      expect(run.summary).toMatchObject({ outcome: 'lock_lost', exitCode: 75 });
      expect(run.elapsedMs).toBeLessThan(5_000);
      expect(queriesAtLoss).toBeGreaterThan(0);
      expect(pg!.queries).toHaveLength(queriesAtLoss);
    });

    it('keeps stop, grace and pings inside the 120 s stopTimeout', async () => {
      expect(DEFAULT_STOP_GRACE_SECONDS + DEFAULT_PING_DEADLINE_SECONDS).toBeLessThan(120);
      const DATABASE_URL = await startPg(except('DROP SCHEMA', 'hang'));
      const run = await runJob(
        ['weights'],
        {
          DATABASE_URL,
          HEALTHCHECK_URL: silentUrl,
          STOP_GRACE_SECONDS: '1',
          PING_DEADLINE_SECONDS: '2',
        },
        (kill) => {
          const wait = setInterval(() => {
            if (pg?.queries.some((q) => q.sql.includes('DROP SCHEMA'))) {
              clearInterval(wait);
              kill('SIGTERM');
            }
          }, 20);
        },
      );

      expect(run.code).toBe(EXIT_CODES.transient);
      expect(run.elapsedMs).toBeLessThan(1_000 + 2_000 + 3_000);
    });

    it('exits with the decided code when SIGTERM arrives during the pings', async () => {
      const DATABASE_URL = await startPg(except('DROP SCHEMA', 'error'));
      const run = await runJob(
        ['weights'],
        { DATABASE_URL, HEALTHCHECK_URL: silentUrl, PING_DEADLINE_SECONDS: '30' },
        (kill) => void setTimeout(() => kill('SIGTERM'), 1_500),
      );

      expect(run.code).toBe(EXIT_CODES.failure);
      expect(run.elapsedMs).toBeLessThan(5_000);
    });
  });
});
