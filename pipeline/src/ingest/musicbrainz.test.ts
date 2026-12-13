import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DuckDBInstance } from '@duckdb/node-api';
import { extractMusicBrainz, openDuckDb } from './musicbrainz.js';

const DUMP_DIR = fileURLToPath(new URL('../../fixtures/mbdump', import.meta.url));

describe('openDuckDb', () => {
  it('spills to the directory it is given', async () => {
    const spill = join(mkdtempSync(join(tmpdir(), 'duckdb-spill-')), 'tmp');
    const instance = await openDuckDb(spill);
    const connection = await instance.connect();
    const setting = await connection.runAndReadAll("SELECT current_setting('temp_directory') AS d");
    expect(setting.getRowObjects()[0]!.d).toBe(spill);
    await connection.run("SET memory_limit = '32MB'");
    await connection.run('SET threads = 1');
    await connection.run(
      'CREATE TABLE big AS SELECT i, md5(i::VARCHAR) AS h FROM range(2000000) t(i) ORDER BY h',
    );
    expect(existsSync(spill)).toBe(true);
    connection.closeSync();
    instance.closeSync();
    rmSync(join(spill, '..'), { recursive: true, force: true });
  });

  it('takes half of a container memory limit and the DuckDB default without one', async () => {
    const limitOf = async (bytes: number): Promise<string> => {
      const instance = await openDuckDb(undefined, bytes);
      const connection = await instance.connect();
      const read = await connection.runAndReadAll("SELECT current_setting('memory_limit') AS m");
      const value = String(read.getRowObjects()[0]!.m);
      connection.closeSync();
      instance.closeSync();
      return value;
    };
    const reference = await DuckDBInstance.create(':memory:', { memory_limit: '1024MB' });
    const refConnection = await reference.connect();
    const expected = String(
      (
        await refConnection.runAndReadAll("SELECT current_setting('memory_limit') AS m")
      ).getRowObjects()[0]!.m,
    );
    refConnection.closeSync();
    reference.closeSync();
    expect(await limitOf(2 * 1024 ** 3)).toBe(expected);
    expect(await limitOf(0)).not.toBe(expected);
    expect(await limitOf(Number.MAX_SAFE_INTEGER)).toBe(await limitOf(0));
  });
});

describe('extractMusicBrainz', () => {
  it('extracts ISRC-bearing recordings, joined to artist, release group, year, country, language, genres', async () => {
    const rows = await extractMusicBrainz(DUMP_DIR);

    // Only the ISRC-bearing recording survives; the one without an ISRC is dropped.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      recordingId: 'rec-gid-paranoid',
      title: 'Paranoid Android',
      artistId: 'artist-gid-radiohead',
      artist: 'Radiohead',
      releaseGroupId: 'rg-gid-okcomputer',
      releaseTitle: 'OK Computer',
      year: 1997,
      durationMs: 383000,
      isrc: 'GBAYE6700477',
      country: 'United Kingdom',
      language: 'eng',
      // Genre tags on the release group, most-voted first; the non-genre tag
      // (favourites) and the untagged genre (electronic) are excluded.
      genres: ['rock', 'alternative'],
      // Streaming links from URL relationships: spotify from the recording-level
      // link, apple_music from the chosen release's album-level link.
      streamingLinks: {
        spotify: 'https://open.spotify.com/track/abc',
        apple_music: 'https://music.apple.com/us/album/xyz',
      },
    });
  });
});
