import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirStore } from '../testing/dir-store.js';
import type { S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { dumpCache, s3Store } from './table-cache.js';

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

  it('takes no new table after an upload fails and settles once the others finish', async () => {
    const started: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const cache = dumpCache({
      get: async () => null,
      put: async (key, body) => {
        started.push(key);
        inFlight++;
        peak = Math.max(peak, inFlight);
        body.resume();
        await new Promise((r) => setTimeout(r, key.includes('recording') ? 5 : 50));
        inFlight--;
        if (key.includes('recording')) throw new Error('denied');
      },
    });
    await expect(cache.save(DUMP, TABLES, source)).rejects.toThrow(/denied/);
    expect(inFlight).toBe(0);
    expect(started).not.toContain(`${DUMP}/tag.zst`);
    expect(started).not.toContain(`${DUMP}/manifest.json`);
    expect(peak).toBeLessThanOrEqual(2);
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

describe('s3Store', () => {
  const client = (send: (command: { input: unknown }) => Promise<unknown>) =>
    ({ send, config: {} }) as unknown as S3Client;

  it('reads an object and maps NoSuchKey to null', async () => {
    const seen: unknown[] = [];
    const store = s3Store(
      'bucket',
      client(async (command) => {
        seen.push(command.input);
        if ((command.input as { Key: string }).Key === 'gone') {
          throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        }
        return { Body: Readable.from(['bytes']) };
      }),
    );
    const body = await store.get('present');
    expect(body).not.toBeNull();
    expect(await store.get('gone')).toBeNull();
    expect(seen).toEqual([
      { Bucket: 'bucket', Key: 'present' },
      { Bucket: 'bucket', Key: 'gone' },
    ]);
  });

  it('throws every other error', async () => {
    const store = s3Store(
      'bucket',
      client(async () => {
        throw Object.assign(new Error('nope'), { name: 'AccessDenied' });
      }),
    );
    await expect(store.get('key')).rejects.toThrow(/nope/);
  });

  it('refuses to start an upload once aborted', async () => {
    const store = s3Store(
      'bucket',
      client(async () => ({})),
    );
    const stop = new AbortController();
    stop.abort();
    await expect(store.put('key', Readable.from(['x']), stop.signal)).rejects.toThrow();
  });
});
