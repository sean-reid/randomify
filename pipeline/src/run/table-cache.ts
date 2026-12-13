import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress, createZstdDecompress } from 'node:zlib';
import { mapWithConcurrency } from './concurrency.js';

const MANIFEST = 'manifest.json';
const PART_SIZE = 64 * 1024 * 1024;
const TRANSFERS = 4;

export interface ObjectStore {
  /** The object's bytes, or null when it does not exist. */
  get(key: string): Promise<Readable | null>;
  put(key: string, body: Readable): Promise<void>;
}

/** Extracted dump tables, zstd-compressed under <dump>/<table>.zst with a manifest written last. */
export interface DumpCache {
  /** Writes the tables into dir; false, with nothing left behind, when the cache cannot supply them. */
  restore(
    dump: string,
    tables: readonly string[],
    dir: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  save(dump: string, tables: readonly string[], dir: string): Promise<void>;
}

export function s3Store(bucket: string, client: S3Client = new S3Client({})): ObjectStore {
  return {
    async get(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return out.Body as Readable;
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async put(key, body) {
      await new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: body },
        partSize: PART_SIZE,
        queueSize: TRANSFERS,
      }).done();
    },
  };
}

async function readAll(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

function tablesIn(manifest: string): string[] {
  const parsed = JSON.parse(manifest) as { tables?: unknown };
  return Array.isArray(parsed.tables) ? parsed.tables.filter((t) => typeof t === 'string') : [];
}

export function dumpCache(
  store: ObjectStore,
  warn: (line: string) => void = console.warn,
): DumpCache {
  return {
    async restore(dump, tables, dir, signal) {
      const written: string[] = [];
      try {
        const manifest = await store.get(`${dump}/${MANIFEST}`);
        if (!manifest) return false;
        const listed = tablesIn(await readAll(manifest));
        if (!tables.every((t) => listed.includes(t))) return false;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const failures = await mapWithConcurrency(tables, TRANSFERS, async (table) => {
          try {
            const body = await store.get(`${dump}/${table}.zst`);
            if (!body) throw new Error(`${dump}/${table}.zst is listed but missing`);
            const handle = await open(join(dir, table), 'wx', 0o600);
            written.push(table);
            await pipeline(
              body,
              createZstdDecompress(),
              handle.createWriteStream(),
              signal ? { signal } : {},
            );
            return null;
          } catch (err) {
            return err;
          }
        });
        const failure = failures.find((f) => f !== null);
        if (failure !== undefined) throw failure;
        signal?.throwIfAborted();
        return true;
      } catch (err) {
        await Promise.all(written.map((t) => rm(join(dir, t), { force: true })));
        if (signal?.aborted) throw err;
        warn(
          `dump cache unusable, downloading instead: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    },
    async save(dump, tables, dir) {
      await mapWithConcurrency(tables, TRANSFERS, async (table) => {
        const zstd = createZstdCompress();
        const source = createReadStream(join(dir, table));
        source.on('error', (err) => zstd.destroy(err));
        await store.put(`${dump}/${table}.zst`, source.pipe(zstd));
      });
      await store.put(`${dump}/${MANIFEST}`, Readable.from([JSON.stringify({ tables })]));
    },
  };
}
