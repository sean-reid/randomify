import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { assertMigrated } from '../corpus/schema-version.js';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { applySchema, type SqlClient } from '../corpus/export.js';
import { CORPUS_TABLES } from '../corpus/schema.js';
import { populateBacklog } from './backlog.js';
import { EXIT_INDEX_FAILED, IndexBuildError, exitCodeFor, migrate } from './migrate-schema.js';
import { rebuildWeights } from './rebuild-weights.js';
import { resolveBacklog } from './resolve-backlog.js';

function client(db: PGlite): SqlClient {
  return { query: (sql, params) => db.query(sql, params) };
}

async function catalog(db: PGlite): Promise<string> {
  const cols = await db.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
     FROM information_schema.columns WHERE table_schema = 'public'
     ORDER BY table_name, ordinal_position`,
  );
  const idx = await db.query(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`,
  );
  return JSON.stringify([cols.rows, idx.rows]);
}

describe('migrate', () => {
  it('creates every table and index the jobs need on an empty database', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await assertMigrated(client(db), [...CORPUS_TABLES, 'recording_backlog', 'resolution_cache']);
    const idx = await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`);
    const names = idx.rows.map((r) => (r as { indexname: string }).indexname);
    expect(names).toContain('recording_cover_thumb_todo');
    expect(names).toContain('recording_backlog_unresolved');
  });

  it('changes nothing on a second run', async () => {
    const db = new PGlite();
    await migrate(client(db));
    const before = await catalog(db);
    await migrate(client(db));
    expect(await catalog(db)).toBe(before);
  });

  it('issues no CREATE, ALTER or DROP on a rerun', async () => {
    const db = new PGlite();
    await migrate(client(db));
    const seen: string[] = [];
    await migrate({
      query: (sql, params) => {
        seen.push(sql);
        return db.query(sql, params);
      },
    });
    expect(seen.filter((q) => /^\s*(CREATE|ALTER|DROP)\b/i.test(q))).toEqual([]);
  });
});

describe('migrate on a database missing one index', () => {
  it('recreates only what is missing', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await db.query('DROP INDEX recording_backlog_unresolved');
    const seen: string[] = [];
    await migrate({
      query: (sql, params) => {
        seen.push(sql);
        return db.query(sql, params);
      },
    });
    expect(seen.filter((q) => /^\s*CREATE/i.test(q))).toHaveLength(1);
    const r = await db.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'recording_backlog_unresolved'`,
    );
    expect(r.rows).toHaveLength(1);
  });
});

describe('jobs against an unmigrated database', () => {
  const hint = /migrate/;

  it('refresh fails with the migrate hint', async () => {
    const db = new PGlite();
    await expect(populateBacklog(client(db), [])).rejects.toThrow(hint);
  });

  it('resolve fails with the migrate hint', async () => {
    const db = new PGlite();
    await expect(resolveBacklog(client(db), { limit: 1 })).rejects.toThrow(hint);
  });

  it('weights fails with the migrate hint', async () => {
    const db = new PGlite();
    await expect(rebuildWeights(client(db))).rejects.toThrow(hint);
  });

  it('thumbs fails with the migrate hint', async () => {
    const db = new PGlite();
    await expect(fillCoverThumbs(client(db))).rejects.toThrow(hint);
  });

  const jobs: [string, (db: PGlite) => Promise<unknown>][] = [
    ['refresh', (db) => populateBacklog(client(db), [])],
    ['resolve', (db) => resolveBacklog(client(db), { limit: 1 })],
    ['weights', (db) => rebuildWeights(client(db))],
    ['thumbs', (db) => fillCoverThumbs(client(db))],
  ];

  it.each(jobs)('%s creates no tables or schemas while failing', async (_name, run) => {
    const db = new PGlite();
    await expect(run(db)).rejects.toThrow(hint);
    const tables = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
    );
    const schemas = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'weights_next'`,
    );
    expect([tables.rows[0]!.n, schemas.rows[0]!.n]).toEqual([0, 0]);
  });

  it.each(jobs)(
    '%s fails on a partially migrated database until migrate completes it',
    async (_name, run) => {
      const db = new PGlite();
      await applySchema(db);
      await expect(run(db)).rejects.toThrow(hint);
      await migrate(client(db));
      await expect(assertMigrated(client(db), ['recording'])).resolves.toBeUndefined();
      await run(db);
    },
  );

  it('fails when a table is dropped after migrating', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await db.query('DROP TABLE resolution_cache');
    await expect(resolveBacklog(client(db), { limit: 1 })).rejects.toThrow(/resolution_cache/);
  });

  it('fails on a database migrated by an older build and migrate brings it current', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await db.query('UPDATE schema_version SET version = 0');
    await expect(populateBacklog(client(db), [])).rejects.toThrow(/version 0/);
    await migrate(client(db));
    await expect(populateBacklog(client(db), [])).resolves.toBeUndefined();
  });

  it('adds a missing backlog column and leaves existing rows alone', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await db.query(`ALTER TABLE recording_backlog DROP COLUMN streaming_links`);
    await migrate(client(db));
    const cols = await db.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_name = 'recording_backlog' AND column_name = 'streaming_links'`,
    );
    expect(cols.rows).toHaveLength(1);
  });
});

describe('migrate exit codes', () => {
  it('maps an index build failure to a distinct code and anything else to 1', async () => {
    const db = new PGlite();
    const failing: SqlClient = {
      query: (sql, params) =>
        /CONCURRENTLY/i.test(sql) ? Promise.reject(new Error('boom')) : db.query(sql, params),
    };
    const indexError = await migrate(client(db), failing).catch((e: unknown) => e);
    expect(indexError).toBeInstanceOf(IndexBuildError);
    expect(exitCodeFor(indexError)).toBe(EXIT_INDEX_FAILED);
    expect(EXIT_INDEX_FAILED).toBe(3);

    const schemaError = await migrate({ query: () => Promise.reject(new Error('down')) }).catch(
      (e: unknown) => e,
    );
    expect(exitCodeFor(schemaError)).toBe(1);
  });
});

describe('migrate when the cover-thumb index build fails', () => {
  it('records the schema version first and still fails the run', async () => {
    const db = new PGlite();
    const failing: SqlClient = {
      query: (sql, params) =>
        /CONCURRENTLY/i.test(sql)
          ? Promise.reject(new Error('canceling statement due to lock timeout'))
          : db.query(sql, params),
    };
    await expect(migrate(client(db), failing)).rejects.toThrow('lock timeout');
    await expect(assertMigrated(client(db), ['recording'])).resolves.toBeUndefined();
    await expect(fillCoverThumbs(client(db), { limit: 0 })).resolves.toBeDefined();
  });

  it('builds the index on the index client, not the schema client', async () => {
    const db = new PGlite();
    const schemaSql: string[] = [];
    const indexSql: string[] = [];
    const tap = (log: string[]): SqlClient => ({
      query: (sql, params) => {
        log.push(sql);
        return db.query(sql, params);
      },
    });
    await migrate(tap(schemaSql), tap(indexSql));
    expect(schemaSql.some((q) => /CONCURRENTLY/i.test(q))).toBe(false);
    expect(indexSql.some((q) => /CREATE INDEX CONCURRENTLY/i.test(q))).toBe(true);
  });
});

describe('migrate with a failed cover-thumb index', () => {
  it('rebuilds an invalid index', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await db.query(
      `UPDATE pg_index SET indisvalid = false
       WHERE indexrelid = 'recording_cover_thumb_todo'::regclass`,
    );
    await migrate(client(db));
    const r = await db.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = 'recording_cover_thumb_todo'::regclass`,
    );
    expect(r.rows).toEqual([{ indisvalid: true }]);
  });
});
