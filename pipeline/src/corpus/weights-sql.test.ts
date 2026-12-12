import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyWeightSchema,
  insertFacetCatalog,
  insertSampleRecordings,
  insertWeights,
  type CorpusArtist,
  type CorpusRecording,
  type CorpusReleaseGroup,
  type SqlClient,
} from './export.js';
import { buildDerivedTables, decadeOf } from './sample.js';
import { upsertCorpus } from './upsert.js';
import { migrate } from '../run/migrate-schema.js';
import { buildWeights, type StreamableRecording } from './weights.js';
import { rebuildWeights } from '../run/rebuild-weights.js';

/** Deterministic generator, so a failure reproduces. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

const GENRES = ['rock', 'Rock', 'pop', 'bossa nova', 'r&b', 'a"b', 'back\\slash', 'élan', '日本'];

function randomCorpus(seed: number) {
  const rnd = lcg(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
  const artists: CorpusArtist[] = Array.from({ length: 80 }, (_, i) => ({
    id: `a${i}`,
    name: `Artist ${i}`,
    country: pick([null, '', 'US', 'GB', 'JP']),
  }));
  const releaseGroups: CorpusReleaseGroup[] = Array.from({ length: 400 }, (_, i) => ({
    id: `rg${i}`,
    artistId: artists[Math.floor(artists.length * rnd() ** 2)]!.id,
    title: `Release ${i}`,
    year: null,
  }));
  const recordings: CorpusRecording[] = Array.from({ length: 3000 }, (_, i) => {
    const rg = releaseGroups[Math.floor(releaseGroups.length * rnd() ** 1.5)]!;
    return {
      id: `r${i}`,
      artistId: rnd() < 0.8 ? rg.artistId : pick(artists).id,
      releaseGroupId: rg.id,
      title: `Recording ${i}`,
      isrc: null,
      durationMs: null,
      year: rnd() < 0.1 ? null : 1900 + Math.floor(rnd() * 125),
      language: pick([null, null, null, '', 'eng', 'spa', 'jpn']),
      coverArtUrl: null,
      previewUrl: null,
      genres: rnd() < 0.2 ? Array.from({ length: 1 + (i % 3) }, () => pick(GENRES)) : [],
    };
  });
  return { artists, releaseGroups, recordings, links: [] };
}

const KEYS = {
  facet_value: 'facet_type, facet_id',
  facet_artist: 'facet_type, facet_id, artist_id',
  artist_release_group: 'artist_id, release_group_id',
  release_group_recording: 'release_group_id, recording_id',
  facet_catalog: 'dimension, value',
  sample_recording: 'recording_id',
} as const;

describe.each([1, 2, 3])(
  'weight tables built in Postgres match the JS builders (seed %i)',
  (seed) => {
    const corpus = randomCorpus(seed);
    const db = new PGlite();
    const client: SqlClient = { query: (sql, params) => db.query(sql, params) };
    const read = async (schema: string, table: keyof typeof KEYS) =>
      (
        await db.query<Record<string, unknown>>(
          `SELECT * FROM ${schema}.${table} ORDER BY ${KEYS[table]}`,
        )
      ).rows;

    beforeAll(async () => {
      await migrate(client);
      await upsertCorpus(client, corpus);
      await rebuildWeights(client);

      const country = new Map(corpus.artists.map((a) => [a.id, a.country]));
      const streamable: StreamableRecording[] = corpus.recordings.map((r) => ({
        recordingId: r.id,
        artistId: r.artistId,
        releaseGroupId: r.releaseGroupId,
        genres: r.genres,
        decade: decadeOf(r.year),
        country: country.get(r.artistId) ?? null,
        language: r.language,
      }));
      const { sampleRecordings, facetCatalog } = buildDerivedTables(streamable);
      await db.exec('CREATE SCHEMA expected; SET search_path TO expected');
      await applyWeightSchema(client);
      await insertWeights(client, buildWeights(streamable));
      await insertSampleRecordings(client, sampleRecordings);
      await insertFacetCatalog(client, facetCatalog);
      await db.exec('SET search_path TO public');
    });

    it('covers the cases where the two could drift', () => {
      const artistsByRg = new Map<string, Set<string>>();
      for (const r of corpus.recordings) {
        artistsByRg.set(
          r.releaseGroupId,
          (artistsByRg.get(r.releaseGroupId) ?? new Set()).add(r.artistId),
        );
      }
      expect([...artistsByRg.values()].some((artists) => artists.size > 1)).toBe(true);
      expect(corpus.recordings.some((r) => new Set(r.genres).size < r.genres.length)).toBe(true);
      expect(corpus.recordings.some((r) => r.language === '')).toBe(true);
    });

    it.each([
      'facet_value',
      'facet_artist',
      'artist_release_group',
      'release_group_recording',
      'facet_catalog',
    ] as const)('%s is identical', async (table) => {
      const expected = await read('expected', table);
      expect(expected.length).toBeGreaterThan(0);
      expect(await read('public', table)).toEqual(expected);
    });

    it('sample_recording is identical up to float summation order in weight', async () => {
      const expected = await read('expected', 'sample_recording');
      const actual = await read('public', 'sample_recording');
      const withoutWeight = (rows: Record<string, unknown>[]) =>
        rows.map((row) => ({ ...row, weight: null }));
      expect(withoutWeight(actual)).toEqual(withoutWeight(expected));
      const worst = Math.max(
        ...actual.map((row, i) => {
          const want = Number(expected[i]!.weight);
          return Math.abs(Number(row.weight) - want) / want;
        }),
      );
      expect(worst).toBeLessThan(1e-12);
    });
  },
);
