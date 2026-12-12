import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { CORPUS_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import type { SqlClient } from '../corpus/export.js';
import type { NormalizedRecording } from '../ingest/ingest.js';
import type { BinaryFetchLike } from '../resolvers/http.js';
import type { PlatformResolver } from '../resolvers/types.js';
import { populateBacklog } from './backlog.js';
import { createLoadClient, type LoadClient } from './db.js';
import { JOB_ROLE_NAMES, ROLE_SETTINGS, type JobRole } from './job-roles.js';
import { withJobLock, type JobName } from './job-lock.js';
import { migrate } from './migrate-schema.js';
import { PostgresResolutionCache } from './postgres-cache.js';
import { rebuildWeights } from './rebuild-weights.js';
import { realDeps, rotate, scramVerifier } from './rotate-role.js';
import { resolveBacklog } from './resolve-backlog.js';

const adminUrl = process.env.PG_TEST_URL;

const DATABASE = 'rnd_roles_test';
const OWNER = 'rnd_owner';
const API = 'rnd_api';
const PASSWORD = 'test-password';

function urlFor(user: string, password: string, database = DATABASE): string {
  const url = new URL(adminUrl!);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  url.search = '';
  return url.toString();
}

const ownerUrl = (): string => urlFor(OWNER, PASSWORD);
const roleUrl = (role: string): string => urlFor(role, PASSWORD);

async function adminQuery(sql: string, database = 'postgres'): Promise<Record<string, unknown>[]> {
  const client = new Client({
    connectionString: urlFor(
      new URL(adminUrl!).username,
      decodeURIComponent(new URL(adminUrl!).password),
      database,
    ),
  });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

async function dropFixtures(): Promise<void> {
  await adminQuery(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  for (const role of [...JOB_ROLE_NAMES, OWNER, API])
    await adminQuery(`DROP ROLE IF EXISTS ${role}`);
}

/** Run `fn` on a pooled client connected as `url`, the way each job opens its own. */
async function as<T>(url: string, fn: (client: LoadClient) => Promise<T>): Promise<T> {
  const client = createLoadClient(url, { max: 2 });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

/** Run a job body as `role`, holding the job's advisory lock on its own connection. */
async function asJob(
  role: JobRole,
  job: JobName,
  fn: (client: SqlClient) => Promise<void>,
): Promise<void> {
  const held = await withJobLock(roleUrl(role), job, () => as(roleUrl(role), fn));
  expect(held).toBe(true);
}

async function refused(url: string, sql: string, params?: unknown[]): Promise<string> {
  const message = await as(url, (c) => c.query(sql, params)).then(
    () => 'ALLOWED',
    (e: Error) => e.message,
  );
  return message;
}

async function expectRefused(role: JobRole, sql: string): Promise<void> {
  expect(await refused(roleUrl(role), sql), `${role}: ${sql}`).toMatch(
    /permission denied|must be owner/,
  );
}

function rec(id: string, artistId: string, isrc: string | null): NormalizedRecording {
  return {
    recordingId: id,
    title: id,
    artistId,
    artist: artistId,
    releaseGroupId: `rg-${id}`,
    releaseTitle: 'RG',
    year: 1999,
    durationMs: 200000,
    isrc,
    country: 'US',
    language: 'eng',
    genres: ['rock'],
  };
}

const exactIfIsrc: PlatformResolver = {
  platform: 'deezer',
  approach: 'isrc-api',
  strategies: [
    {
      name: 'fake',
      run: (fp) =>
        Promise.resolve(
          fp.isrc
            ? {
                url: `https://deezer/${fp.isrc}`,
                matched: fp,
                trusted: true,
                previewUrl: 'p',
                coverArtUrl:
                  'https://cdn-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg',
              }
            : null,
        ),
    },
  ],
};

const webp: BinaryFetchLike = () =>
  Promise.resolve({
    ok: true,
    status: 200,
    contentType: 'image/webp',
    bytes: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    discard: () => Promise.resolve(),
  } as Awaited<ReturnType<BinaryFetchLike>>);

async function count(table: string): Promise<number> {
  const rows = await as(ownerUrl(), (c) => c.query(`SELECT count(*)::int AS n FROM ${table}`));
  return Number(rows.rows[0]!.n);
}

async function apiCanRead(): Promise<void> {
  for (const table of CORPUS_TABLES) {
    const message = await refused(urlFor(API, PASSWORD), `SELECT 1 FROM ${table} LIMIT 1`);
    expect(message, `${API} reading ${table}`).toBe('ALLOWED');
  }
}

describe.skipIf(!adminUrl)('per-job database roles', () => {
  let passwordsAfterMigrate: string[] = ['unset'];
  const migrateAsOwner = (): Promise<void> =>
    as(ownerUrl(), (c) => migrate(c, c, { apiRole: API }));

  beforeAll(async () => {
    await dropFixtures();
    await adminQuery(`CREATE ROLE ${OWNER} LOGIN CREATEROLE CREATEDB PASSWORD '${PASSWORD}'`);
    await adminQuery(`CREATE ROLE ${API} LOGIN PASSWORD '${PASSWORD}'`);
    await adminQuery(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    await migrateAsOwner();
    passwordsAfterMigrate = (
      await adminQuery(
        `SELECT rolname FROM pg_authid WHERE rolname LIKE 'job\\_%' AND rolpassword IS NOT NULL`,
      )
    ).map((r) => String(r.rolname));
    for (const role of JOB_ROLE_NAMES) {
      await adminQuery(`ALTER ROLE ${role} PASSWORD '${PASSWORD}'`);
    }
  });

  afterAll(async () => {
    if (adminUrl) await dropFixtures();
  });

  it('creates unprivileged login roles with their limits', async () => {
    const rows = await adminQuery(
      `SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolinherit,
              r.rolreplication, r.rolbypassrls, r.rolconnlimit, r.rolconfig
       FROM pg_roles r WHERE r.rolname LIKE 'job\\_%' ORDER BY 1`,
    );
    expect(rows.map((r) => r.rolname)).toEqual([...JOB_ROLE_NAMES].sort());
    for (const row of rows) {
      const settings = ROLE_SETTINGS[row.rolname as JobRole];
      expect(row).toMatchObject({
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolinherit: false,
        rolreplication: false,
        rolbypassrls: false,
        rolconnlimit: settings.connectionLimit,
      });
      expect(row.rolconfig).toEqual(
        expect.arrayContaining([
          `statement_timeout=${settings.statementTimeout}`,
          `idle_in_transaction_session_timeout=${settings.idleInTransactionTimeout}`,
        ]),
      );
    }
  });

  it('sets no password when it creates the roles', () => {
    expect(passwordsAfterMigrate).toEqual([]);
  });

  it('applies each role setting at login', async () => {
    for (const role of JOB_ROLE_NAMES) {
      const { rows } = await as(roleUrl(role), (c) =>
        c.query(
          `SELECT current_setting('statement_timeout') AS s, current_setting('idle_in_transaction_session_timeout') AS i`,
        ),
      );
      expect(rows[0]).toEqual({
        s: ROLE_SETTINGS[role].statementTimeout,
        i: ROLE_SETTINGS[role].idleInTransactionTimeout,
      });
    }
  });

  it('refuses a connection past the role limit', async () => {
    const limit = ROLE_SETTINGS.job_refresh.connectionLimit;
    const open: Client[] = [];
    try {
      for (let i = 0; i < limit; i++) {
        const c = new Client({ connectionString: roleUrl('job_refresh') });
        await c.connect();
        open.push(c);
      }
      const extra = new Client({ connectionString: roleUrl('job_refresh') });
      await expect(extra.connect()).rejects.toThrow(/too many connections for role/);
    } finally {
      await Promise.all(open.map((c) => c.end()));
    }
  });

  it('runs the advisory lock functions as every role through PUBLIC', async () => {
    const rows = await adminQuery(
      `SELECT bool_and(has_function_privilege(r, 'pg_try_advisory_lock(int, int)', 'EXECUTE')) AS ok
       FROM unnest(ARRAY['job_refresh','job_resolve','job_thumbs','job_weights']) r`,
    );
    expect(rows[0]!.ok).toBe(true);
    const acl = await adminQuery(
      `SELECT proacl IS NULL AS default_acl FROM pg_proc WHERE oid = 'pg_try_advisory_lock(int, int)'::regprocedure`,
    );
    expect(acl[0]!.default_acl).toBe(true);
  });

  it('takes CREATE on schema public from PUBLIC and gives it to job_weights alone', async () => {
    const rows = await adminQuery(
      `SELECT r, has_schema_privilege(r, 'public', 'CREATE') AS can_create,
              has_database_privilege(r, current_database(), 'CREATE') AS db_create
       FROM unnest(ARRAY['public','job_refresh','job_resolve','job_thumbs','job_weights']) r ORDER BY r`,
      DATABASE,
    );
    expect(Object.fromEntries(rows.map((r) => [r.r, [r.can_create, r.db_create]]))).toEqual({
      public: [false, false],
      job_refresh: [false, false],
      job_resolve: [false, false],
      job_thumbs: [false, false],
      job_weights: [true, true],
    });
  });

  it('has no sequences, so no job role needs a sequence grant', async () => {
    const rows = await adminQuery(
      `SELECT count(*)::int AS n FROM pg_class WHERE relkind = 'S'`,
      DATABASE,
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('refresh: fills and refreshes the backlog, and touches nothing else', async () => {
    const recordings = [rec('a', 'art1', 'AAA'), rec('b', 'art2', null), rec('c', 'art1', 'CCC')];
    await asJob('job_refresh', 'refresh', (c) => populateBacklog(c, recordings));
    await asJob('job_refresh', 'refresh', (c) => populateBacklog(c, recordings));
    expect(await count('recording_backlog')).toBe(3);

    for (const sql of [
      'SELECT resolved_at FROM recording_backlog',
      'UPDATE recording_backlog SET resolved_at = now()',
      'DELETE FROM recording_backlog',
      'TRUNCATE recording_backlog',
      'SELECT 1 FROM recording',
      'INSERT INTO recording (id, artist_id, release_group_id, title) VALUES (1, 1, 1, 1)',
      'SELECT 1 FROM resolution_cache',
      'SELECT 1 FROM platform_link',
      'CREATE TABLE refresh_scratch (id int)',
      'DROP TABLE recording_backlog',
    ]) {
      await expectRefused('job_refresh', sql);
    }
    expect(await refused(roleUrl('job_refresh'), 'SELECT version FROM schema_version')).toBe(
      'ALLOWED',
    );
  });

  it('resolve: resolves the backlog into the corpus and cache, and cannot delete or reshape', async () => {
    await asJob('job_resolve', 'resolve', async (c) => {
      const summary = await resolveBacklog(c, {
        limit: 10,
        resolvers: [exactIfIsrc],
        cache: new PostgresResolutionCache(c),
      });
      expect(summary).toMatchObject({ processed: 3, streamable: 2 });
    });
    await asJob('job_resolve', 'resolve', async (c) => {
      const cache = new PostgresResolutionCache(c);
      await cache.preload(['AAA']);
      await cache.set('AAA', 'deezer', {
        platform: 'deezer',
        url: 'u',
        kind: 'exact',
        confidence: 1,
        strategy: null,
      });
      await cache.flush();
    });
    expect(await count('recording')).toBe(2);
    expect(await count('platform_link')).toBe(2);
    expect(await count('resolution_cache')).toBeGreaterThan(0);

    for (const sql of [
      'DELETE FROM recording',
      'DELETE FROM recording_backlog',
      'DELETE FROM resolution_cache',
      'TRUNCATE artist',
      "UPDATE recording_backlog SET title = 'x'",
      "INSERT INTO recording_backlog (recording_id, artist_id, artist, release_group_id, title, priority) VALUES ('z','z','z','z','z',1)",
      'SELECT 1 FROM facet_value',
      'SELECT 1 FROM sample_recording',
      'ALTER TABLE recording ADD COLUMN scratch int',
      'CREATE TABLE resolve_scratch (id int)',
      'DROP TABLE artist',
    ]) {
      await expectRefused('job_resolve', sql);
    }
  });

  it('thumbs: reads covers and writes cover_thumb, and nothing more', async () => {
    await asJob('job_thumbs', 'thumbs', async (c) => {
      const summary = await fillCoverThumbs(c, { fetch: webp });
      expect(summary.filled).toBe(2);
    });
    const filled = await as(ownerUrl(), (c) =>
      c.query('SELECT count(*)::int AS n FROM recording WHERE cover_thumb IS NOT NULL'),
    );
    expect(filled.rows[0]!.n).toBe(2);

    for (const sql of [
      "UPDATE recording SET title = 'x'",
      "UPDATE recording SET cover_art_url = 'x'",
      'DELETE FROM recording',
      'TRUNCATE recording',
      'SELECT title FROM recording',
      "INSERT INTO recording (id, artist_id, release_group_id, title) VALUES ('z','z','z','z')",
      'SELECT 1 FROM recording_backlog',
      'SELECT 1 FROM artist',
      'CREATE TABLE thumbs_scratch (id int)',
    ]) {
      await expectRefused('job_thumbs', sql);
    }
    expect(
      await refused(
        roleUrl('job_thumbs'),
        "UPDATE recording SET cover_thumb = 'x' WHERE id = 'none'",
      ),
    ).toBe('ALLOWED');
  });

  it('weights: swaps twice, owns the tables, and keeps the API role able to read them', async () => {
    for (let run = 0; run < 2; run++) {
      await asJob('job_weights', 'weights', async (c) => {
        const result = await rebuildWeights(c);
        expect(result.recordings).toBe(2);
      });
      await apiCanRead();
      const owners = await adminQuery(
        `SELECT DISTINCT pg_get_userbyid(relowner) AS owner FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND relname = ANY(ARRAY['${WEIGHT_TABLES.join("','")}'])`,
        DATABASE,
      );
      expect(owners).toEqual([{ owner: 'job_weights' }]);
      expect(await count('sample_recording')).toBe(2);
    }
    const scratch = await adminQuery(
      `SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'weights_next'`,
      DATABASE,
    );
    expect(scratch[0]!.n).toBe(0);

    for (const sql of [
      "UPDATE recording SET title = 'x'",
      'DELETE FROM recording',
      'DELETE FROM artist',
      'SELECT title FROM recording',
      'SELECT 1 FROM recording_backlog',
      'SELECT 1 FROM resolution_cache',
      'SELECT 1 FROM platform_link',
      'DROP TABLE recording',
      'DROP TABLE recording_backlog',
      'CREATE SCHEMA other_scratch',
    ]) {
      if (sql.startsWith('CREATE SCHEMA')) {
        expect(await refused(roleUrl('job_weights'), sql)).toBe('ALLOWED');
        await as(roleUrl('job_weights'), (c) => c.query('DROP SCHEMA other_scratch'));
      } else {
        await expectRefused('job_weights', sql);
      }
    }
  });

  it('keeps the API role reading after the owner runs the weights job, and takes ownership back on migrate', async () => {
    await as(ownerUrl(), async (c) => {
      await rebuildWeights(c);
    });
    await apiCanRead();
    await migrateAsOwner();
    await asJob('job_weights', 'weights', async (c) => {
      await rebuildWeights(c);
    });
    await apiCanRead();
  });

  it('issues no DDL or grant statement when migrate reruns', async () => {
    const seen: string[] = [];
    await as(ownerUrl(), (c) =>
      migrate(
        {
          query: (sql, params) => {
            seen.push(sql);
            return c.query(sql, params);
          },
          ...(c.transaction
            ? {
                transaction: (fn) =>
                  c.transaction!((tx) =>
                    fn({
                      query: (sql, params) => {
                        seen.push(sql);
                        return tx.query(sql, params);
                      },
                    }),
                  ),
              }
            : {}),
        },
        c,
        { apiRole: API },
      ),
    );
    expect(seen.filter((q) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|BEGIN)\b/i.test(q))).toEqual([]);
  });

  it('revokes a privilege added outside the grant table', async () => {
    await adminQuery('GRANT DELETE ON recording_backlog TO job_refresh', DATABASE);
    await adminQuery('GRANT UPDATE (resolved_at) ON recording_backlog TO job_refresh', DATABASE);
    await adminQuery('GRANT CREATE ON SCHEMA public TO job_thumbs', DATABASE);
    await migrateAsOwner();
    await expectRefused('job_refresh', 'DELETE FROM recording_backlog');
    await expectRefused('job_refresh', 'UPDATE recording_backlog SET resolved_at = now()');
    await expectRefused('job_thumbs', 'CREATE TABLE thumbs_scratch (id int)');
  });

  it('fails clearly when API_ROLE names a role that does not exist', async () => {
    await expect(as(ownerUrl(), (c) => migrate(c, c, { apiRole: 'rnd_missing' }))).rejects.toThrow(
      /API_ROLE rnd_missing does not exist/,
    );
  });

  it('warns and skips the API grants when API_ROLE is unset', async () => {
    const warnings: string[] = [];
    await as(ownerUrl(), (c) => migrate(c, c, { warn: (m) => warnings.push(m) }));
    expect(warnings).toEqual([expect.stringContaining('API_ROLE is not set')]);
  });
  it('logs in over SCRAM with the plaintext behind a locally computed verifier', async () => {
    const password = 'p4ss-w0rd_for-the-test';
    await adminQuery(`ALTER ROLE job_thumbs PASSWORD '${scramVerifier(password)}'`);
    const stored = await adminQuery(
      `SELECT rolpassword FROM pg_authid WHERE rolname = 'job_thumbs'`,
    );
    expect(String(stored[0]!.rolpassword)).toMatch(/^SCRAM-SHA-256\$4096:/);
    const good = new Client({ connectionString: urlFor('job_thumbs', password) });
    await good.connect();
    expect((await good.query('SELECT current_user AS u')).rows[0]).toEqual({ u: 'job_thumbs' });
    await good.end();
    const bad = new Client({ connectionString: urlFor('job_thumbs', `${password}x`) });
    await expect(bad.connect()).rejects.toThrow(/password authentication failed/);
  });

  it('rotates a role end to end: the stored URL logs in and the old password stops working', async () => {
    const written: Record<string, string> = {};
    const local = (url: string): string => {
      const u = new URL(url);
      const target = new URL(adminUrl!);
      u.host = target.host;
      u.search = '';
      return u.toString();
    };
    const real = realDeps(ownerUrl());
    await rotate(
      { environment: 'dev', job: 'resolve', ownerUrl: ownerUrl() },
      {
        setRolePassword: real.setRolePassword,
        putParameter: (name, value) => {
          written[name] = value;
          return Promise.resolve();
        },
        checkLogin: async (url) => {
          const client = new Client({ connectionString: local(url) });
          await client.connect();
          try {
            return String((await client.query('SELECT current_user AS u')).rows[0]!.u);
          } finally {
            await client.end();
          }
        },
      },
    );
    const url = written['/randomify/dev/resolve/database-url']!;
    expect(new URL(url).username).toBe('job_resolve');
    expect(new URL(url).searchParams.get('sslmode')).toBe('verify-full');
    expect(new URL(url).searchParams.get('channel_binding')).toBe('require');
    await expect(
      new Client({ connectionString: roleUrl('job_resolve') }).connect(),
    ).rejects.toThrow(/password authentication failed/);
    expect(await refused(local(url), 'SELECT 1')).toBe('ALLOWED');
  });
});
