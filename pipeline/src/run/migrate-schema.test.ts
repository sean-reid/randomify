import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { assertMigrated } from '../corpus/assert-migrated.js';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import type { SqlClient } from '../corpus/export.js';
import { CORPUS_TABLES } from '../corpus/schema.js';
import { populateBacklog } from './backlog.js';
import { migrate } from './migrate-schema.js';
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

  it('issues no CREATE TABLE or ALTER that is not guarded by IF NOT EXISTS on a rerun', async () => {
    const db = new PGlite();
    await migrate(client(db));
    const seen: string[] = [];
    await migrate({
      query: (sql, params) => {
        seen.push(sql);
        return db.query(sql, params);
      },
    });
    const ddl = seen.filter((q) => /^\s*(CREATE|ALTER|DROP)\b/i.test(q));
    expect(ddl.filter((q) => !/IF (NOT )?EXISTS/i.test(q))).toEqual([]);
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

  it('creates no tables while failing', async () => {
    const db = new PGlite();
    await expect(resolveBacklog(client(db), { limit: 1 })).rejects.toThrow(hint);
    const res = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`,
    );
    expect(res.rows[0]!.n).toBe(0);
  });
});
