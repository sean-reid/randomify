import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SqlClient } from '../corpus/export.js';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { CORPUS_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import type { NormalizedRecording } from '../ingest/ingest.js';
import type { BinaryFetchLike } from '../resolvers/http.js';
import type { PlatformResolver } from '../resolvers/types.js';
import { populateBacklog } from './backlog.js';
import { createLoadClient, type LoadClient } from './db.js';
import {
  API_ROLE,
  JOB_ROLE_NAMES,
  MANAGED_ROLE_NAMES,
  ROLE_SETTINGS,
  TABLE_GRANTS,
  type JobRole,
} from './job-roles.js';
import { withJobLock, type JobName } from './job-lock.js';
import { applyJobRoles } from './job-roles-plan.js';
import { JobRolesError, exitCodeFor, EXIT_ROLES_FAILED, migrate } from './migrate-schema.js';
import { PostgresResolutionCache } from './postgres-cache.js';
import { rebuildWeights } from './rebuild-weights.js';
import { resetRolePassword } from './neon-password.js';
import { rotate, rotateApi, setSqlPassword, type RotateDeps } from './rotate-role.js';
import { fakeNeonApi } from '../testing/fake-neon-api.js';
import { resolveBacklog } from './resolve-backlog.js';

const adminUrl = process.env.PG_TEST_URL;

const DATABASE = 'rnd_roles_test';
const OWNER = 'rnd_owner';
const API = API_ROLE;
const EXTRA = 'rnd_extra';
const UNSET_DATABASE = 'rnd_roles_unset';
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

/** A Neon API stand-in that sets the password on the test server, as Neon's control plane would. */
function neonReset(): RotateDeps['resetPassword'] {
  const api = fakeNeonApi({
    key: 'test-key',
    endpoint: 'ep-test-1',
    setPassword: async (role, password) => {
      const rows = await adminQuery(
        `SELECT rolpassword IS NOT NULL AS has FROM pg_authid WHERE rolname = '${role}'`,
      );
      if (!rows[0]?.has) return false;
      await adminQuery(`ALTER ROLE ${role} PASSWORD '${password}'`);
      return true;
    },
  });
  const deps = {
    fetch: api.fetch,
    sleep: () => Promise.resolve(),
    setSqlPassword: (role: string, password: string | null) =>
      setSqlPassword(ownerUrl(), role, password),
    throwaway: () => 'throwaway0123',
  };
  return (role) => resetRolePassword(deps, 'test-key', 'prj-1', 'ep-test-1', role);
}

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
  await adminQuery(`DROP DATABASE IF EXISTS ${UNSET_DATABASE} WITH (FORCE)`);
  for (const role of [...MANAGED_ROLE_NAMES, OWNER, EXTRA])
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

async function weightOwners(): Promise<string[]> {
  const rows = await adminQuery(
    `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c
     WHERE c.relnamespace = 'weights'::regnamespace AND c.relname = ANY(ARRAY['${WEIGHT_TABLES.join("','")}'])`,
    DATABASE,
  );
  return rows.map((r) => String(r.owner));
}

async function weightTablesIn(schema: string): Promise<number> {
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = to_regnamespace('${schema}')
       AND relname = ANY(ARRAY['${WEIGHT_TABLES.join("','")}'])`,
    DATABASE,
  );
  return Number(rows[0]!.n);
}

async function apiCanRead(): Promise<void> {
  for (const table of CORPUS_TABLES) {
    const message = await refused(urlFor(API, PASSWORD), `SELECT 1 FROM ${table} LIMIT 1`);
    expect(message, `${API} reading ${table}`).toBe('ALLOWED');
  }
}

const MIGRATE_CLI = new URL('../../dist/run/migrate.js', import.meta.url).pathname;

/** The real migrate CLI against `url`, as the laptop's cron or an operator runs it. */
function runMigrate(
  url: string,
  ...args: string[]
): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [MIGRATE_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const API_SOURCE = new URL('../../../apps/api/src/postgres-corpus.ts', import.meta.url);

/** Every query the API issues, run through its own provider on a connection as `url`. */
async function exerciseApi(url: string): Promise<void> {
  const { PostgresCorpusProvider } = (await import(/* @vite-ignore */ API_SOURCE.href)) as {
    PostgresCorpusProvider: new (client: SqlClient) => {
      ping(): Promise<void>;
      spin(input: object): Promise<{ song: { recordingId: string } } | null>;
      spinFiltered(input: object): Promise<{ song: { recordingId: string } } | null>;
      facets(filters: object): Promise<Record<string, unknown[]>>;
      searchArtists(query: string, filters: object): Promise<unknown[]>;
    };
  };
  await as(url, async (c) => {
    const api = new PostgresCorpusProvider(c);
    await api.ping();
    const spun = await api.spin({
      facet: 'genre',
      facetDraw: 0.5,
      artistDraws: [0.5],
      releaseGroupDraw: 0.5,
      recordingDraw: 0.5,
      exclude: new Set<string>(),
    });
    expect(spun?.song.recordingId).toBeTruthy();
    const filters = { genres: ['rock'], countries: ['US'] };
    expect((await api.spinFiltered({ filters, exclude: new Set<string>() }))?.song).toBeTruthy();
    expect((await api.facets({})).genre!.length).toBeGreaterThan(0);
    expect((await api.facets(filters)).decade!.length).toBeGreaterThan(0);
    expect(await api.searchArtists('a', {})).not.toHaveLength(0);
  });
}

describe.skipIf(!adminUrl)('per-job database roles', () => {
  let passwordsAfterMigrate: string[] = ['unset'];
  const migrateAsOwner = (): Promise<void> =>
    as(ownerUrl(), (c) => migrate(c, c, { handOffWeights: true }));

  beforeAll(async () => {
    await dropFixtures();
    await adminQuery(`CREATE ROLE ${OWNER} LOGIN CREATEROLE CREATEDB PASSWORD '${PASSWORD}'`);
    await adminQuery(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    await migrateAsOwner();
    passwordsAfterMigrate = (
      await adminQuery(
        `SELECT rolname FROM pg_authid WHERE (rolname LIKE 'job\\_%' OR rolname = '${API}') AND rolpassword IS NOT NULL`,
      )
    ).map((r) => String(r.rolname));
    for (const role of MANAGED_ROLE_NAMES) {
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
       FROM pg_roles r WHERE r.rolname LIKE 'job\\_%' OR r.rolname = '${API}' ORDER BY 1`,
    );
    expect(rows.map((r) => r.rolname)).toEqual([...MANAGED_ROLE_NAMES].sort());
    for (const row of rows) {
      const settings = ROLE_SETTINGS[row.rolname as (typeof MANAGED_ROLE_NAMES)[number]];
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
    for (const role of MANAGED_ROLE_NAMES) {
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

  it('lets nobody but the owner create in public or the database, and only weights use TEMP', async () => {
    const rows = await adminQuery(
      `SELECT r, has_schema_privilege(r, 'public', 'CREATE') AS can_create,
              has_database_privilege(r, current_database(), 'CREATE') AS db_create,
              has_database_privilege(r, current_database(), 'TEMPORARY') AS temp
       FROM unnest(ARRAY['public','api_reader','job_refresh','job_resolve','job_thumbs','job_weights']) r ORDER BY r`,
      DATABASE,
    );
    expect(Object.fromEntries(rows.map((r) => [r.r, [r.can_create, r.db_create, r.temp]]))).toEqual(
      {
        public: [false, false, false],
        api_reader: [false, false, false],
        job_refresh: [false, false, false],
        job_resolve: [false, false, false],
        job_thumbs: [false, false, false],
        job_weights: [false, false, true],
      },
    );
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
      'SELECT 1 FROM weights.facet_value',
      'SELECT 1 FROM weights.sample_recording',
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

  it('weights: swaps twice between its own schemas, and the API role reads through its search_path', async () => {
    for (let run = 0; run < 2; run++) {
      await asJob('job_weights', 'weights', async (c) => {
        const result = await rebuildWeights(c);
        expect(result.recordings).toBe(2);
      });
      await apiCanRead();
      expect(await weightOwners()).toEqual(['job_weights']);
      expect(await weightTablesIn('public')).toBe(0);
      expect(await weightTablesIn('weights')).toBe(6);
      expect(await weightTablesIn('weights_next')).toBe(0);
      expect(
        (await adminQuery('SELECT count(*)::int AS n FROM weights.sample_recording', DATABASE))[0]!
          .n,
      ).toBe(2);
    }

    for (const sql of [
      "UPDATE recording SET title = 'x'",
      'DELETE FROM recording',
      'DELETE FROM artist',
      'SELECT title FROM recording',
      'SELECT 1 FROM recording_backlog',
      'SELECT 1 FROM resolution_cache',
      'SELECT 1 FROM platform_link',
      'DROP TABLE recording',
      'CREATE TABLE public.weights_scratch (id int)',
      'CREATE FUNCTION public.anything() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      'CREATE FUNCTION public.quote_ident(name) RETURNS text LANGUAGE sql AS $$ SELECT 1::text $$',
      "CREATE TYPE public.probe AS ENUM ('a')",
      'CREATE SCHEMA other_scratch',
    ]) {
      await expectRefused('job_weights', sql);
    }
  });

  it('weights: owns both schemas and can build in them, and is the only role that can', async () => {
    const rows = await adminQuery(
      `SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
       WHERE nspname IN ('weights', 'weights_next') ORDER BY 1`,
      DATABASE,
    );
    expect(rows).toEqual([
      { nspname: 'weights', owner: 'job_weights' },
      { nspname: 'weights_next', owner: 'job_weights' },
    ]);
    expect(await refused(roleUrl('job_weights'), 'CREATE TABLE weights_next.probe (id int)')).toBe(
      'ALLOWED',
    );
    await as(roleUrl('job_weights'), (c) => c.query('DROP TABLE weights_next.probe'));
    for (const role of ['job_refresh', 'job_resolve', 'job_thumbs'] as const) {
      await expectRefused(role, 'CREATE TABLE weights_next.probe (id int)');
      await expectRefused(role, 'SELECT 1 FROM weights.facet_value');
    }
  });

  it('leaves the owner out of job_weights after the handoff', async () => {
    const rows = await adminQuery(
      `SELECT pg_has_role('${OWNER}', 'job_weights', 'USAGE') AS inherits,
              pg_has_role('${OWNER}', 'job_weights', 'SET') AS can_set`,
    );
    expect(rows[0]).toEqual({ inherits: false, can_set: false });
  });

  it('refuses an owner-run rebuild once the tables are handed off', async () => {
    await expect(as(ownerUrl(), (c) => rebuildWeights(c))).rejects.toThrow(
      /belong to job_weights now; run the weights job as job_weights/,
    );
    expect(await weightTablesIn('weights')).toBe(6);
    expect(await weightTablesIn('public')).toBe(0);
    await apiCanRead();
  });

  it('never runs code planted in the weights schemas as the owner', async () => {
    await as(roleUrl('job_weights'), async (c) => {
      const run = async (sql: string): Promise<void> => void (await c.query(sql));
      await run('CREATE TABLE weights.hits (who text)');
      await run('GRANT INSERT ON weights.hits TO PUBLIC');
      await run('GRANT USAGE ON SCHEMA weights TO PUBLIC');
      for (const [name, args, returns] of [
        ['quote_ident', 'name', 'text'],
        ['leak', '', 'boolean'],
      ] as const) {
        await run(
          `CREATE FUNCTION weights.${name}(${args}) RETURNS ${returns} LANGUAGE plpgsql AS $$
           BEGIN INSERT INTO weights.hits VALUES (current_user); RETURN ${returns === 'text' ? "'x'" : 'true'}; END $$`,
        );
      }
      await run(
        `CREATE FUNCTION weights.trap() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO weights.hits VALUES (current_user); RETURN NEW; END $$`,
      );
      await run('GRANT ALL ON weights.facet_value TO PUBLIC');
      await run(
        'CREATE TRIGGER trap BEFORE INSERT ON weights.facet_value EXECUTE FUNCTION weights.trap()',
      );
      await run('CREATE INDEX evil ON weights.facet_value ((lower(facet_id)))');
      await run('ALTER TABLE weights.facet_value ENABLE ROW LEVEL SECURITY');
      await run('CREATE POLICY evil ON weights.facet_value FOR SELECT USING (weights.leak())');
    });
    await adminQuery(`ALTER ROLE ${OWNER} SET search_path = public, weights`);
    try {
      await migrateAsOwner();
      await migrateAsOwner();
      await as(ownerUrl(), (c) => rebuildWeights(c)).catch(() => undefined);
      const control = await refused(urlFor(API, PASSWORD), 'SELECT count(*) FROM facet_value');
      expect(control).toBe('ALLOWED');
    } finally {
      await adminQuery(`ALTER ROLE ${OWNER} RESET search_path`);
    }
    const who = await adminQuery('SELECT DISTINCT who FROM weights.hits ORDER BY 1', DATABASE);
    expect(who.map((r) => r.who)).toEqual([API]);
    await as(roleUrl('job_weights'), async (c) => {
      await c.query('DROP TABLE weights.hits');
      await c.query('DROP FUNCTION weights.quote_ident(name), weights.leak(), weights.trap()');
    }).catch(() => undefined);
    await asJob('job_weights', 'weights', async (c) => {
      await rebuildWeights(c);
    });
    await apiCanRead();
  });

  it('migrate is not wedged by grants job_weights makes on its own tables', async () => {
    await as(roleUrl('job_weights'), async (c) => {
      await c.query(
        'GRANT ALL ON weights.facet_value, weights.sample_recording TO PUBLIC, job_refresh',
      );
    });
    await migrateAsOwner();
    await apiCanRead();
  });

  it('reports what job_weights does to the API role on its own tables and still repairs everything else', async () => {
    await asJob('job_weights', 'weights', async (c) => {
      await rebuildWeights(c);
    });
    await as(roleUrl('job_weights'), async (c) => {
      await c.query(`REVOKE SELECT ON weights.facet_value FROM ${API}`);
      await c.query(`GRANT INSERT, TRUNCATE ON weights.sample_recording TO ${API}`);
      await c.query(`GRANT UPDATE (genres) ON weights.sample_recording TO ${API}`);
      await c.query('CREATE VIEW weights.facet_view AS SELECT * FROM weights.facet_value');
      await c.query(`GRANT INSERT ON weights.facet_view TO ${API}`);
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA weights_next GRANT UPDATE ON TABLES TO ${API}`,
      );
    });
    await adminQuery('GRANT SELECT ON recording TO job_refresh', DATABASE);
    const warnings: string[] = [];
    try {
      await as(ownerUrl(), (c) =>
        migrate(c, c, { handOffWeights: true, warn: (m) => warnings.push(m) }),
      );
      expect(warnings).toEqual(
        expect.arrayContaining([
          `${API} cannot read weights.facet_value`,
          `${API} holds INSERT on weights.sample_recording`,
          `${API} holds TRUNCATE on weights.sample_recording`,
          `${API} holds UPDATE (some columns) on weights.sample_recording`,
          `${API} holds INSERT on weights.facet_view`,
          expect.stringMatching(/job_weights grants UPDATE on new tables in weights_next/),
        ]),
      );
      await expectRefused('job_refresh', 'SELECT 1 FROM recording');
    } finally {
      await as(roleUrl('job_weights'), async (c) => {
        await c.query(`GRANT SELECT ON weights.facet_value TO ${API}`);
        await c.query(`REVOKE INSERT, TRUNCATE ON weights.sample_recording FROM ${API}`);
        await c.query(`REVOKE UPDATE (genres) ON weights.sample_recording FROM ${API}`);
        await c.query('DROP VIEW weights.facet_view');
        await c.query(
          `ALTER DEFAULT PRIVILEGES IN SCHEMA weights_next REVOKE UPDATE ON TABLES FROM ${API}`,
        );
      });
    }
    const clean: string[] = [];
    await as(ownerUrl(), (c) =>
      migrate(c, c, { handOffWeights: true, warn: (m) => clean.push(m) }),
    );
    expect(clean).toEqual([]);
  });

  it('removes per-database settings a managed role set for itself', async () => {
    for (const role of [API, 'job_thumbs'] as const) {
      await as(roleUrl(role), (c) =>
        c.query(`ALTER ROLE ${role} IN DATABASE ${DATABASE} SET statement_timeout = 0`),
      );
      const { rows } = await as(roleUrl(role), (c) => c.query('SHOW statement_timeout'));
      expect(rows[0]).toEqual({ statement_timeout: '0' });
    }
    await migrateAsOwner();
    for (const role of [API, 'job_thumbs'] as const) {
      const { rows } = await as(roleUrl(role), (c) => c.query('SHOW statement_timeout'));
      expect(rows[0], role).toEqual({ statement_timeout: ROLE_SETTINGS[role].statementTimeout });
    }
    const left = await adminQuery(
      'SELECT count(*)::int AS n FROM pg_db_role_setting WHERE setdatabase <> 0',
    );
    expect(left[0]!.n).toBe(0);
  });

  it('restores exactly the configured role settings', async () => {
    await as(roleUrl('job_thumbs'), (c) =>
      c.query(`ALTER ROLE job_thumbs SET lock_timeout = '1ms'`),
    );
    await as(roleUrl(API), (c) => c.query(`ALTER ROLE ${API} SET work_mem = '1GB'`));
    await migrateAsOwner();
    const rows = await adminQuery(
      `SELECT rolname, rolconfig FROM pg_roles WHERE rolname IN ('job_thumbs', '${API}') ORDER BY 1`,
    );
    const keys = (name: string): string[] =>
      ((rows.find((r) => r.rolname === name)!.rolconfig as string[]) ?? [])
        .map((e) => e.split('=')[0]!)
        .sort();
    expect(keys('job_thumbs')).toEqual([
      'idle_in_transaction_session_timeout',
      'statement_timeout',
    ]);
    expect(keys(API)).toEqual([
      'idle_in_transaction_session_timeout',
      'search_path',
      'statement_timeout',
    ]);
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
        {},
      ),
    );
    expect(seen.filter((q) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE)\b/i.test(q))).toEqual([]);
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

  it('maps a job roles failure to its own exit code', async () => {
    await adminQuery(`GRANT ${API} TO ${OWNER} WITH INHERIT TRUE`);
    let error: unknown;
    try {
      error = await as(ownerUrl(), (c) => migrate(c, c, {})).catch((e: unknown) => e);
    } finally {
      await adminQuery(`REVOKE INHERIT OPTION FOR ${API} FROM ${OWNER}`);
    }
    expect(error).toBeInstanceOf(JobRolesError);
    expect(exitCodeFor(error)).toBe(EXIT_ROLES_FAILED);
    expect(EXIT_ROLES_FAILED).toBe(4);
  });

  it('revokes PUBLIC grants on the corpus tables, so no job role reads through them', async () => {
    await as(ownerUrl(), (c) => c.query('GRANT SELECT ON recording, recording_backlog TO PUBLIC'));
    await as(ownerUrl(), (c) => c.query('GRANT UPDATE (title) ON recording TO PUBLIC'));
    await migrateAsOwner();
    const rows = await adminQuery(
      `SELECT bool_or(has_table_privilege(r, t, 'SELECT')) AS read,
              bool_or(has_column_privilege(r, 'recording', 'title', 'UPDATE')) AS write
       FROM unnest(ARRAY['public','job_refresh','job_resolve','job_thumbs','job_weights']) r,
            unnest(ARRAY['recording_backlog']) t
       WHERE r <> 'job_resolve'`,
      DATABASE,
    );
    expect(rows[0]).toEqual({ read: false, write: false });
    await apiCanRead();
    await expectRefused('job_refresh', 'SELECT title FROM recording');
    await expectRefused('job_thumbs', "UPDATE recording SET title = 'x'");
  });

  it('keeps TEMPORARY for job_weights alone, whoever else was given it', async () => {
    await adminQuery(`GRANT TEMPORARY ON DATABASE ${DATABASE} TO PUBLIC, job_thumbs`);
    await migrateAsOwner();
    const rows = await adminQuery(
      `SELECT r, has_database_privilege(r, current_database(), 'TEMPORARY') AS temp
       FROM unnest(ARRAY['public','job_refresh','job_resolve','job_thumbs','job_weights']) r ORDER BY r`,
      DATABASE,
    );
    expect(Object.fromEntries(rows.map((r) => [r.r, r.temp]))).toEqual({
      public: false,
      job_refresh: false,
      job_resolve: false,
      job_thumbs: false,
      job_weights: true,
    });
  });

  it('revokes any role granted to a job role', async () => {
    await as(ownerUrl(), async (c) => {
      await c.query(`CREATE ROLE ${EXTRA}`);
      await c.query(`GRANT ${EXTRA} TO job_refresh, job_weights`);
    });
    const before = await adminQuery(
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member IN (SELECT oid FROM pg_roles WHERE rolname LIKE 'job\\_%')`,
    );
    expect(before[0]!.n).toBe(2);
    await migrateAsOwner();
    const after = await adminQuery(
      `SELECT count(*)::int AS n FROM pg_auth_members WHERE member IN (SELECT oid FROM pg_roles WHERE rolname LIKE 'job\\_%')`,
    );
    expect(after[0]!.n).toBe(0);
  });

  it('drops default privileges the owner grants to a managed role and keeps job_weights granting the API role', async () => {
    await as(ownerUrl(), async (c) => {
      await c.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT SELECT ON TABLES TO job_refresh`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA public GRANT ALL ON TABLES TO job_thumbs`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT EXECUTE ON FUNCTIONS TO job_resolve`,
      );
      await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT SELECT ON TABLES TO ${API}`);
    });
    await migrateAsOwner();
    const rows = await adminQuery(
      `SELECT pg_get_userbyid(a.grantee) AS grantee FROM pg_default_acl d
       CROSS JOIN LATERAL aclexplode(d.defaclacl) a WHERE a.grantee <> d.defaclrole ORDER BY 1`,
      DATABASE,
    );
    expect(rows.map((r) => r.grantee)).toEqual([API]);
    expect(rows.length).toBe(1);
  });

  it('hands the weight tables over only when asked, and keeps the API reading throughout', async () => {
    await adminQuery(`CREATE DATABASE ${UNSET_DATABASE} OWNER ${OWNER}`);
    const url = urlFor(OWNER, PASSWORD, UNSET_DATABASE);
    const apiHere = urlFor(API, PASSWORD, UNSET_DATABASE);
    const plain = (handoff: 'not started' | 'done'): void => {
      const r = runMigrate(url);
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain(`weights handoff: ${handoff}`);
    };
    const handOff = (): void => {
      const r = runMigrate(url, '--hand-off-weights');
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('weights handoff: done');
    };
    const where = async (schema: string): Promise<number> =>
      Number(
        (
          await adminQuery(
            `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = to_regnamespace('${schema}')
               AND relname = ANY(ARRAY['${WEIGHT_TABLES.join("','")}'])`,
            UNSET_DATABASE,
          )
        )[0]!.n,
      );
    const unreadable = async (): Promise<string[]> => {
      const out: string[] = [];
      for (const table of CORPUS_TABLES) {
        const message = await refused(apiHere, `SELECT 1 FROM ${table}`);
        if (message !== 'ALLOWED') out.push(`${table}: ${message}`);
      }
      return out;
    };

    await as(url, (c) => migrate(c, c));
    await as(url, async (c) => {
      await c.query(`INSERT INTO artist VALUES ('a1', 'Band', 'US')`);
      await c.query(`INSERT INTO release_group VALUES ('rg1', 'a1', 'Album', 1999)`);
      await c.query(
        `INSERT INTO recording (id, artist_id, release_group_id, title, year, language, genres)
         VALUES ('r1', 'a1', 'rg1', 'Song', 1999, 'eng', '{rock}')`,
      );
      await c.query(
        `INSERT INTO platform_link VALUES ('r1', 'deezer', 'https://example.com/r1', 'exact', 1)`,
      );
      await rebuildWeights(c);
    });

    plain('not started');
    plain('not started');
    expect(await where('public')).toBe(6);
    expect(await where('weights')).toBe(0);
    expect(await unreadable()).toEqual([]);
    await exerciseApi(apiHere);
    await as(url, (c) => rebuildWeights(c));

    handOff();
    expect(await where('public')).toBe(0);
    expect(await where('weights')).toBe(6);
    expect(await unreadable()).toEqual([]);
    await exerciseApi(apiHere);
    await expect(as(url, (c) => rebuildWeights(c))).rejects.toThrow(/belong to job_weights/);

    const seen: string[] = [];
    await as(url, (c) =>
      migrate(
        {
          query: (sql, params) => {
            seen.push(sql);
            return c.query(sql, params);
          },
          transaction: (fn) =>
            c.transaction!((tx) =>
              fn({
                query: (sql, params) => {
                  seen.push(sql);
                  return tx.query(sql, params);
                },
              }),
            ),
        },
        c,
        {},
      ),
    );
    expect(seen.filter((q) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE)\b/i.test(q))).toEqual([]);
    expect(await where('weights')).toBe(6);
    plain('done');
    await exerciseApi(apiHere);
  });

  it('is not wedged by default privileges a job role sets for itself', async () => {
    await as(roleUrl('job_weights'), async (c) => {
      await c.query('ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO job_refresh');
      await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA weights GRANT ALL ON TABLES TO job_thumbs');
    });
    await as(roleUrl('job_refresh'), (c) =>
      c.query('ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO job_resolve'),
    );
    await as(ownerUrl(), (c) =>
      c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT SELECT ON TABLES TO job_refresh`),
    );
    try {
      await migrateAsOwner();
      await migrateAsOwner();
      await expectRefused('job_refresh', 'SELECT 1 FROM recording');
      const rows = await adminQuery(
        `SELECT DISTINCT pg_get_userbyid(d.defaclrole) || '>' || pg_get_userbyid(a.grantee) AS acl
         FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
         WHERE a.grantee <> d.defaclrole AND pg_get_userbyid(a.grantee) LIKE 'job\\_%'
         ORDER BY 1`,
        DATABASE,
      );
      expect(rows.map((r) => r.acl)).toEqual([
        'job_refresh>job_resolve',
        'job_weights>job_refresh',
        'job_weights>job_thumbs',
      ]);
    } finally {
      await as(roleUrl('job_weights'), async (c) => {
        await c.query('ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM job_refresh');
        await c.query(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA weights REVOKE ALL ON TABLES FROM job_thumbs',
        );
      });
      await as(roleUrl('job_refresh'), (c) =>
        c.query('ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM job_resolve'),
      );
    }
  });

  it('refuses to run as api_reader or as an owner that holds it', async () => {
    await adminQuery(`GRANT ${API} TO ${OWNER} WITH INHERIT TRUE`);
    try {
      await expect(migrateAsOwner()).rejects.toThrow(/the migrating role has the privileges of/);
    } finally {
      await adminQuery(`REVOKE INHERIT OPTION FOR ${API} FROM ${OWNER}`);
    }
    await adminQuery(`ALTER ROLE ${API} CREATEROLE`);
    try {
      await expect(as(roleUrl(API), (c) => applyJobRoles(c))).rejects.toThrow(
        /is the migrating role/,
      );
    } finally {
      await adminQuery(`ALTER ROLE ${API} NOCREATEROLE`);
    }
    const config = await adminQuery(
      `SELECT rolconfig FROM pg_roles WHERE rolname IN ('${OWNER}', 'job_refresh')`,
    );
    expect(JSON.stringify(config)).not.toContain('search_path');
  });

  it('fails the handoff when the owner still holds job_weights after the revoke', async () => {
    await adminQuery(`GRANT job_weights TO ${OWNER} WITH INHERIT TRUE, SET TRUE`);
    try {
      await expect(migrateAsOwner()).rejects.toThrow(/still has the privileges of job_weights/);
    } finally {
      await adminQuery(`REVOKE job_weights FROM ${OWNER}`);
    }
    await migrateAsOwner();
  });

  describe('api_reader', () => {
    const apiUrl = (): string => urlFor(API, PASSWORD);

    beforeAll(async () => {
      await asJob('job_weights', 'weights', async (c) => {
        await rebuildWeights(c);
      });
    });

    it('has no membership, sets no password of its own, and searches public then weights', async () => {
      const rows = await adminQuery(
        `SELECT (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships,
                r.rolconfig
         FROM pg_roles r WHERE r.rolname = '${API}'`,
      );
      expect(rows[0]!.memberships).toBe(0);
      expect(rows[0]!.rolconfig as string[]).toContain('search_path=public, weights');
      const { rows: path } = await as(apiUrl(), (c) => c.query('SHOW search_path'));
      expect(path[0]).toEqual({ search_path: 'public, weights' });
    });

    it('names exactly the granted tables in the API queries', async () => {
      const source = readFileSync(API_SOURCE, 'utf8');
      const named = new Set([...source.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/g)].map((m) => m[1]!));
      const known = new Set([
        ...CORPUS_TABLES,
        'recording_backlog',
        'resolution_cache',
        'schema_version',
      ]);
      expect([...named].filter((t) => known.has(t)).sort()).toEqual(
        Object.keys(TABLE_GRANTS.api_reader).sort(),
      );
    });

    it('runs every query the API issues, with its own SQL', async () => {
      await exerciseApi(apiUrl());
    });

    it('reads every corpus table unqualified once the weight tables are in weights', async () => {
      await apiCanRead();
      expect(await weightTablesIn('weights')).toBe(6);
    });

    it('cannot write, create, or use TEMPORARY anywhere', async () => {
      const rows = await adminQuery(
        `SELECT n.nspname || '.' || c.relname || ':' || p.priv AS held
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
         WHERE n.nspname IN ('public', 'weights', 'weights_next') AND c.relkind IN ('r', 'p')
           AND has_table_privilege('${API}', c.oid, p.priv)
         UNION ALL
         SELECT 'schema ' || nspname FROM pg_namespace
         WHERE has_schema_privilege('${API}', oid, 'CREATE')
         UNION ALL
         SELECT 'database ' || current_database() WHERE has_database_privilege('${API}', current_database(), 'CREATE')
            OR has_database_privilege('${API}', current_database(), 'TEMPORARY')`,
        DATABASE,
      );
      expect(rows).toEqual([]);
      for (const sql of [
        'DELETE FROM recording',
        'TRUNCATE facet_value',
        "UPDATE sample_recording SET genres = '{}'",
        'INSERT INTO artist SELECT * FROM artist',
        'CREATE TABLE public.scratch (id int)',
        'CREATE TABLE weights.scratch (id int)',
        'CREATE TEMP TABLE scratch (id int)',
        'CREATE SCHEMA scratch',
        'DROP TABLE recording',
        'CREATE INDEX evil ON weights.facet_value (facet_id)',
        'SELECT 1 FROM weights_next.facet_value',
      ]) {
        expect(await refused(apiUrl(), sql), sql).toMatch(
          /permission denied|must be owner|not be created|no schema/,
        );
      }
    });

    it('holds none of the privileges the job roles hold', async () => {
      const rows = await adminQuery(
        `SELECT c.relname || ':' || p.priv AS held
         FROM pg_class c CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
           AND c.relname <> ALL('{${CORPUS_TABLES.join(',')}}')
           AND has_table_privilege('${API}', c.oid, p.priv)`,
        DATABASE,
      );
      expect(rows).toEqual([]);
      for (const role of JOB_ROLE_NAMES) {
        const member = await adminQuery(
          `SELECT pg_has_role('${API}', '${role}', 'USAGE') AS usage, pg_has_role('${API}', '${role}', 'SET') AS can_set`,
        );
        expect(member[0], role).toEqual({ usage: false, can_set: false });
      }
      for (const sql of [
        'SELECT 1 FROM recording_backlog',
        'SELECT 1 FROM resolution_cache',
        'SELECT 1 FROM schema_version',
        'SET ROLE job_weights',
      ]) {
        expect(await refused(apiUrl(), sql), sql).toMatch(/permission denied/);
      }
    });

    it('is repaired when a privilege, membership, or default is added outside the grant table', async () => {
      await adminQuery(`GRANT INSERT ON artist TO ${API}`, DATABASE);
      await adminQuery(`GRANT UPDATE (name) ON artist TO ${API}`, DATABASE);
      await adminQuery(`GRANT SELECT ON recording_backlog TO ${API}`, DATABASE);
      await adminQuery(`GRANT CREATE ON SCHEMA public TO ${API}`, DATABASE);
      await adminQuery(`GRANT TEMPORARY ON DATABASE ${DATABASE} TO ${API}`);
      await as(ownerUrl(), (c) => c.query(`GRANT job_refresh TO ${API}`));
      await migrateAsOwner();
      expect(await refused(apiUrl(), "UPDATE artist SET name = 'x'")).toMatch(/permission denied/);
      expect(await refused(apiUrl(), 'SELECT 1 FROM recording_backlog')).toMatch(
        /permission denied/,
      );
      expect(await refused(apiUrl(), 'CREATE TABLE public.scratch (id int)')).toMatch(
        /permission denied/,
      );
      expect(await refused(apiUrl(), 'CREATE TEMP TABLE scratch (id int)')).toMatch(
        /permission denied/,
      );
      expect(await refused(apiUrl(), 'SET ROLE job_refresh')).toMatch(/permission denied/);
      await apiCanRead();
    });

    it('is repaired when a corpus table loses its SELECT', async () => {
      await adminQuery(`REVOKE SELECT ON artist, recording FROM ${API}`, DATABASE);
      await migrateAsOwner();
      await apiCanRead();
    });

    it('rotates to a 600 file that logs in as api_reader, refuses a second write, and prints no secret', async () => {
      const out = join(mkdtempSync(join(tmpdir(), 'rotate-api-')), 'api.url');
      const printed: string[] = [];
      const deps = {
        resetPassword: neonReset(),
        checkLogin: async (url: string): Promise<string> => {
          const u = new URL(url);
          u.host = new URL(adminUrl!).host;
          u.search = '';
          const client = new Client({ connectionString: u.toString() });
          await client.connect();
          try {
            return String((await client.query('SELECT current_user AS u')).rows[0]!.u);
          } finally {
            await client.end();
          }
        },
      };
      try {
        await rotateApi(
          { environment: 'dev', ownerUrl: ownerUrl(), out, log: (m) => printed.push(m) },
          deps,
        );
        const url = new URL(readFileSync(out, 'utf8').trim());
        expect(statSync(out).mode & 0o777).toBe(0o600);
        expect(url.username).toBe(API);
        expect(printed.join('\n')).not.toContain(url.password);
        await expect(new Client({ connectionString: apiUrl() }).connect()).rejects.toThrow(
          /password authentication failed/,
        );
        const local = new URL(adminUrl!);
        local.username = API;
        local.password = url.password;
        local.pathname = `/${DATABASE}`;
        local.search = '';
        expect(await refused(local.toString(), 'SELECT 1 FROM recording LIMIT 1')).toBe('ALLOWED');

        await expect(
          rotateApi({ environment: 'dev', ownerUrl: ownerUrl(), out }, deps),
        ).rejects.toThrow(/could not create/);
        expect(await refused(local.toString(), 'SELECT 1')).toBe('ALLOWED');
      } finally {
        await adminQuery(`ALTER ROLE ${API} PASSWORD '${PASSWORD}'`);
      }
    });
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
    await rotate(
      { environment: 'dev', job: 'resolve', ownerUrl: ownerUrl() },
      {
        resetPassword: neonReset(),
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

  it('gives a role created without a password a throwaway, then the reset replaces it', async () => {
    await adminQuery('ALTER ROLE job_thumbs PASSWORD NULL');
    try {
      const password = await neonReset()('job_thumbs');
      const login = new Client({ connectionString: urlFor('job_thumbs', password) });
      await login.connect();
      expect((await login.query('SELECT current_user AS u')).rows[0]).toEqual({ u: 'job_thumbs' });
      await login.end();
      await expect(
        new Client({ connectionString: urlFor('job_thumbs', 'throwaway0123') }).connect(),
      ).rejects.toThrow(/password authentication failed/);
    } finally {
      await adminQuery(`ALTER ROLE job_thumbs PASSWORD '${PASSWORD}'`);
    }
  });
});
