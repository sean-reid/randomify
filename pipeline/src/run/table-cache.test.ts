import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirStore } from '../testing/dir-store.js';
import { dumpCache } from './table-cache.js';

const DUMP = '20260101-000000';
const TABLES = ['recording', 'artist', 'tag'];
let work: string;
let source: string;
let target: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'table-cache-'));
  source = join(work, 'source');
  target = join(work, 'target', 'mbdump');
  await mkdir(source);
  for (const t of TABLES) await writeFile(join(source, t), `${t}\t`.repeat(20_000));
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

describe('dumpCache', () => {
  it('restores what it saved, compressed, with the manifest written last', async () => {
    const { store, puts } = dirStore(join(work, 'bucket'));
    const cache = dumpCache(store);
    await cache.save(DUMP, TABLES, source);
    expect(puts.at(-1)).toBe(`${DUMP}/manifest.json`);
    expect(puts.slice(0, -1).sort()).toEqual(TABLES.map((t) => `${DUMP}/${t}.zst`).sort());
    const stored = await readFile(join(work, 'bucket', DUMP, 'recording.zst'));
    expect(stored.length).toBeLessThan(20_000);

    expect(await cache.restore(DUMP, TABLES, target)).toBe(true);
    for (const t of TABLES) {
      expect(await readFile(join(target, t), 'utf8')).toBe(`${t}\t`.repeat(20_000));
    }
  });

  it('misses without a manifest or when the manifest lacks a table', async () => {
    const { store } = dirStore(join(work, 'bucket'));
    const cache = dumpCache(store);
    expect(await cache.restore(DUMP, TABLES, target)).toBe(false);
    await cache.save(DUMP, ['recording'], source);
    expect(await cache.restore(DUMP, TABLES, target)).toBe(false);
  });

  it('misses and removes what it wrote when a listed table is gone', async () => {
    const bucket = dirStore(join(work, 'bucket'));
    const warnings: string[] = [];
    const cache = dumpCache(bucket.store, (l) => warnings.push(l));
    await cache.save(DUMP, TABLES, source);
    await bucket.remove(`${DUMP}/artist.zst`);
    expect(await cache.restore(DUMP, TABLES, target)).toBe(false);
    expect(await readdir(target)).toEqual([]);
    expect(warnings.join()).toMatch(/artist.zst is listed but missing/);
  });

  it('misses when the store itself fails', async () => {
    const cache = dumpCache(
      {
        get: async () => {
          throw new Error('AccessDenied');
        },
        put: async () => {},
      },
      () => {},
    );
    expect(await cache.restore(DUMP, TABLES, target)).toBe(false);
  });

  it('throws instead of missing when the run is aborted', async () => {
    const { store } = dirStore(join(work, 'bucket'));
    const cache = dumpCache(store);
    await cache.save(DUMP, TABLES, source);
    const stop = new AbortController();
    stop.abort();
    await expect(cache.restore(DUMP, TABLES, target, stop.signal)).rejects.toThrow();
    expect(await readdir(target)).toEqual([]);
  });
});
