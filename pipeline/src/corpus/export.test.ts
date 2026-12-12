import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import {
  applyCreates,
  applySchema,
  exportCorpus,
  statementsOf,
  type CorpusData,
} from './export.js';
import { buildWeights, type StreamableRecording } from './weights.js';
import { buildFacetCatalog, buildSampleRows } from './sample.js';

const RECORDINGS: StreamableRecording[] = [
  {
    recordingId: 'r1',
    artistId: 'a1',
    releaseGroupId: 'rg1',
    genres: ['rock'],
    decade: 1990,
    country: 'GB',
    language: 'eng',
  },
  {
    recordingId: 'r2',
    artistId: 'a1',
    releaseGroupId: 'rg1',
    genres: ['bossa nova', 'jazz'],
    decade: 1990,
    country: 'GB',
    language: 'eng',
  },
];

function sampleData(): CorpusData {
  return {
    artists: [{ id: 'a1', name: 'Test Artist', country: 'GB' }],
    releaseGroups: [{ id: 'rg1', artistId: 'a1', title: 'Test RG', year: 1995 }],
    recordings: [
      {
        id: 'r1',
        artistId: 'a1',
        releaseGroupId: 'rg1',
        title: 'One',
        isrc: 'AAA',
        durationMs: 200000,
        year: 1995,
        language: 'eng',
        coverArtUrl: null,
        previewUrl: null,
        genres: ['rock'],
      },
      {
        id: 'r2',
        artistId: 'a1',
        releaseGroupId: 'rg1',
        title: 'Two',
        isrc: null,
        durationMs: null,
        year: 1995,
        language: 'eng',
        coverArtUrl: null,
        previewUrl: null,
        genres: ['bossa nova', 'jazz'],
      },
    ],
    links: [
      {
        recordingId: 'r1',
        platform: 'deezer',
        url: 'https://deezer/r1',
        kind: 'exact',
        confidence: 1,
      },
    ],
    weights: buildWeights(RECORDINGS),
    sampleRecordings: buildSampleRows(RECORDINGS),
    facetCatalog: buildFacetCatalog(buildSampleRows(RECORDINGS)),
  };
}

describe('exportCorpus against PGlite', () => {
  it('creates the schema and loads every table', async () => {
    const db = new PGlite();
    await applySchema(db);
    await exportCorpus(db, sampleData());

    const count = async (table: string): Promise<number> => {
      const res = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      return res.rows[0]!.n;
    };
    expect(await count('artist')).toBe(1);
    expect(await count('recording')).toBe(2);
    expect(await count('platform_link')).toBe(1);
    expect(await count('facet_value')).toBeGreaterThan(0);
    expect(await count('sample_recording')).toBe(2);
    expect(await count('facet_catalog')).toBeGreaterThan(0);

    // A strict genre filter draws only the matching recording via the Gumbel key.
    const picked = await db.query<{ recording_id: string }>(
      `SELECT recording_id FROM sample_recording
       WHERE genres && ARRAY['jazz'] ORDER BY -ln(random()) / weight LIMIT 1`,
    );
    expect(picked.rows[0]!.recording_id).toBe('r2');

    // genres round-trip as a text[].
    const rec = await db.query<{ genres: string[] }>(
      `SELECT genres FROM recording WHERE id = 'r2'`,
    );
    expect([...rec.rows[0]!.genres].sort()).toEqual(['bossa nova', 'jazz']);
  });

  it('adds columns missing from a pre-existing recording table', async () => {
    const db = new PGlite();
    // A recording table created before preview_url / cover_art_url existed.
    await db.query(
      `CREATE TABLE recording (id TEXT PRIMARY KEY, artist_id TEXT NOT NULL,
         release_group_id TEXT NOT NULL, title TEXT NOT NULL)`,
    );
    await applySchema(db);
    const res = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'recording' AND column_name IN ('preview_url', 'cover_art_url')`,
    );
    expect(res.rows.map((r) => r.column_name).sort()).toEqual(['cover_art_url', 'preview_url']);
  });

  it('keeps facet_value cum_weight monotonic in the database', async () => {
    const db = new PGlite();
    await applySchema(db);
    await exportCorpus(db, sampleData());
    const res = await db.query<{ cum_weight: number }>(
      `SELECT cum_weight FROM facet_value WHERE facet_type = 'genre' ORDER BY cum_weight`,
    );
    const cums = res.rows.map((r) => Number(r.cum_weight));
    for (let i = 1; i < cums.length; i++) expect(cums[i]!).toBeGreaterThan(cums[i - 1]!);
  });

  it('atomically replaces the corpus on a re-run', async () => {
    const db = new PGlite();
    await applySchema(db);
    await exportCorpus(db, sampleData());
    await exportCorpus(db, sampleData());
    const res = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM recording`);
    expect(res.rows[0]!.n).toBe(2);
  });

  it('creates cover_thumb on a fresh database', async () => {
    const db = new PGlite();
    await applySchema(db);
    expect(await thumbColumn(db)).toBe(1);
  });

  it('adds cover_thumb to a table created without it', async () => {
    const db = new PGlite();
    await db.query(
      `CREATE TABLE recording (id TEXT PRIMARY KEY, artist_id TEXT NOT NULL,
         release_group_id TEXT NOT NULL, title TEXT NOT NULL)`,
    );
    await applySchema(db);
    expect(await thumbColumn(db)).toBe(1);
  });

  it('issues no ALTER once the columns exist', async () => {
    const db = new PGlite();
    await applySchema(db);
    const seen: string[] = [];
    await applySchema({
      query: (sql, params) => {
        seen.push(sql);
        return db.query(sql, params);
      },
    });
    expect(seen.filter((q) => /ALTER\s+TABLE/i.test(q))).toEqual([]);
  });
});

async function thumbColumn(db: PGlite): Promise<number> {
  const res = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_name = 'recording' AND column_name = 'cover_thumb'`,
  );
  return res.rows[0]!.n;
}

describe('applyCreates', () => {
  const rejects = (script: string) => applyCreates(new PGlite(), script);

  it.each([
    ['a schema-qualified name', 'CREATE TABLE IF NOT EXISTS public.t (id TEXT)'],
    ['a quoted name', 'CREATE TABLE IF NOT EXISTS "t" (id TEXT)'],
    ['a mixed-case name', 'CREATE TABLE IF NOT EXISTS Things (id TEXT)'],
  ])('refuses %s', async (_label, script) => {
    await expect(rejects(script)).rejects.toThrow(/bare lowercase|double quotes/);
  });

  it('refuses a CREATE it cannot classify', async () => {
    await expect(rejects('CREATE TABLE t (id TEXT)')).rejects.toThrow('cannot classify');
    await expect(rejects('CREATE VIEW v AS SELECT 1')).rejects.toThrow('cannot classify');
  });

  it('skips a relation that exists and creates one that does not', async () => {
    const db = new PGlite();
    await applyCreates(db, 'CREATE TABLE IF NOT EXISTS t (id TEXT)');
    const seen: string[] = [];
    await applyCreates(
      {
        query: (sql, params) => {
          seen.push(sql);
          return db.query(sql, params);
        },
      },
      'CREATE TABLE IF NOT EXISTS t (id TEXT); CREATE TABLE IF NOT EXISTS u (id TEXT)',
    );
    expect(seen.filter((q) => /^CREATE/i.test(q))).toEqual([
      'CREATE TABLE IF NOT EXISTS u (id TEXT)',
    ]);
  });
});

describe('statementsOf', () => {
  it.each([
    ['a line comment', 'CREATE TABLE IF NOT EXISTS t (id TEXT); -- note\nSELECT 1'],
    ['a block comment', 'SELECT 1; /* note */ SELECT 2'],
    ['dollar quoting', 'DO $$ BEGIN PERFORM 1; END $$'],
    ['a double-quoted name', 'SELECT 1 AS "a;b"'],
    ['a semicolon inside a string', "SELECT 'a;b'"],
  ])('refuses %s', (_label, script) => {
    expect(() => statementsOf(script)).toThrow(/may not hold/);
  });

  it('splits a plain script and keeps an ordinary string literal', () => {
    expect(statementsOf("SELECT 'x'; SELECT 2;")).toEqual(["SELECT 'x'", 'SELECT 2']);
  });
});
