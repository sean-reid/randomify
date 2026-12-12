import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { upsertCorpus } from './upsert.js';
import { migrate } from '../run/migrate-schema.js';
import type { CorpusData, SqlClient } from './export.js';

function client(db: PGlite): SqlClient {
  return { query: (sql, params) => db.query(sql, params) };
}

function data(
  linkUrl: string,
): Pick<CorpusData, 'artists' | 'releaseGroups' | 'recordings' | 'links'> {
  return {
    artists: [{ id: 'a1', name: 'Artist', country: 'US' }],
    releaseGroups: [{ id: 'rg1', artistId: 'a1', title: 'RG', year: 1995 }],
    recordings: [
      {
        id: 'r1',
        artistId: 'a1',
        releaseGroupId: 'rg1',
        title: 'Song',
        isrc: 'AAA',
        durationMs: 200000,
        year: 1995,
        language: 'eng',
        coverArtUrl: null,
        previewUrl: null,
        genres: ['rock', 'bossa nova'],
      },
    ],
    links: [{ recordingId: 'r1', platform: 'deezer', url: linkUrl, kind: 'exact', confidence: 1 }],
  };
}

describe('upsertCorpus', () => {
  it('inserts without truncating and updates on conflict', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await upsertCorpus(client(db), data('https://deezer/v1'));

    // add a second recording's batch; the first must remain (no truncate)
    await upsertCorpus(client(db), {
      artists: [{ id: 'a2', name: 'Two', country: 'GB' }],
      releaseGroups: [{ id: 'rg2', artistId: 'a2', title: 'RG2', year: 2000 }],
      recordings: [
        {
          id: 'r2',
          artistId: 'a2',
          releaseGroupId: 'rg2',
          title: 'Two',
          isrc: 'BBB',
          durationMs: 100000,
          year: 2000,
          language: 'eng',
          coverArtUrl: null,
          previewUrl: null,
          genres: [],
        },
      ],
      links: [
        {
          recordingId: 'r2',
          platform: 'deezer',
          url: 'https://deezer/2',
          kind: 'exact',
          confidence: 1,
        },
      ],
    });

    const recs = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM recording');
    expect(recs.rows[0]!.n).toBe(2);

    // re-upsert r1's link with a new URL -> updates, no duplicate
    await upsertCorpus(client(db), data('https://deezer/v2'));
    const links = await db.query<{ n: number; url: string }>(
      `SELECT count(*)::int AS n, max(url) AS url FROM platform_link WHERE recording_id = 'r1'`,
    );
    expect(links.rows[0]!.n).toBe(1);
    expect(links.rows[0]!.url).toBe('https://deezer/v2');

    const genres = await db.query<{ genres: string[] }>(
      `SELECT genres FROM recording WHERE id = 'r1'`,
    );
    expect([...genres.rows[0]!.genres].sort()).toEqual(['bossa nova', 'rock']);
  });

  it('leaves cover_thumb alone when a recording is upserted again', async () => {
    const db = new PGlite();
    await migrate(client(db));
    await upsertCorpus(client(db), data('https://deezer/v1'));
    await db.query(`UPDATE recording SET cover_thumb = 'abc' WHERE id = 'r1'`);
    const changed = data('https://deezer/v1');
    changed.recordings[0]!.title = 'Renamed';
    await upsertCorpus(client(db), changed);
    const res = await db.query<{ title: string; cover_thumb: string | null }>(
      `SELECT title, cover_thumb FROM recording WHERE id = 'r1'`,
    );
    expect(res.rows[0]).toEqual({ title: 'Renamed', cover_thumb: 'abc' });
  });

  it('resets cover_thumb when the cover URL changes', async () => {
    const db = new PGlite();
    await migrate(client(db));
    const first = data('https://deezer/v1');
    first.recordings[0]!.coverArtUrl = 'https://cdn/old.jpg';
    await upsertCorpus(client(db), first);
    await db.query(`UPDATE recording SET cover_thumb = 'abc' WHERE id = 'r1'`);
    const changed = data('https://deezer/v1');
    changed.recordings[0]!.coverArtUrl = 'https://cdn/new.jpg';
    await upsertCorpus(client(db), changed);
    const res = await db.query<{ cover_thumb: string | null }>(
      `SELECT cover_thumb FROM recording WHERE id = 'r1'`,
    );
    expect(res.rows[0]!.cover_thumb).toBeNull();
  });
});
