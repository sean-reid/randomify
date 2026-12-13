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
const RESTORES = 4;
const SAVES = 2;
// Two tables, two parts each, 16 MB a part: 64 MB of upload buffers beside the rebuild.
const PART_SIZE = 16 * 1024 * 1024;
const PARTS_IN_FLIGHT = 2;

export interface ObjectStore {
  /** The object's bytes, or null when it does not exist. */
  get(key: string, signal?: AbortSignal): Promise<Readable | null>;
  put(key: string, body: Readable, signal?: AbortSignal): Promise<void>;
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
  /** Uploads the tables; settles only once no upload is still reading dir. */
  save(dump: string, tables: readonly string[], dir: string, signal?: AbortSignal): Promise<void>;
}

export function s3Store(bucket: string, client: S3Client = new S3Client({})): ObjectStore {
  return {
    async get(key, signal) {
      try {
        const out = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
          signal ? { abortSignal: signal } : {},
        );
        return out.Body as Readable;
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async put(key, body, signal) {
      const upload = new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: body },
        partSize: PART_SIZE,
        queueSize: PARTS_IN_FLIGHT,
      });
      const abort = () => void upload.abort();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        signal?.throwIfAborted();
        await upload.done();
      } finally {
        signal?.removeEventListener('abort', abort);
      }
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

/**
 * Runs fn over every table, taking no new table once one fails or signal
 * aborts, and settles only after every started call has. Throws the first error.
 */
async function eachTable(
  tables: readonly string[],
  limit: number,
  signal: AbortSignal | undefined,
  fn: (table: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const stop = new AbortController();
  const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let first: { error: unknown } | undefined;
  await mapWithConcurrency(
    tables,
    limit,
    async (table) => {
      try {
        await fn(table, combined);
      } catch (error) {
        first ??= { error };
        stop.abort(error);
      }
    },
    combined,
  );
  if (first) throw first.error;
  signal?.throwIfAborted();
}

export function dumpCache(
  store: ObjectStore,
  warn: (line: string) => void = console.warn,
): DumpCache {
  return {
    async restore(dump, tables, dir, signal) {
      const written: string[] = [];
      try {
        const manifest = await store.get(`${dump}/${MANIFEST}`, signal);
        if (!manifest) return false;
        const listed = tablesIn(await readAll(manifest));
        if (!tables.every((t) => listed.includes(t))) return false;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await eachTable(tables, RESTORES, signal, async (table, stop) => {
          const body = await store.get(`${dump}/${table}.zst`, stop);
          if (!body) throw new Error(`${dump}/${table}.zst is listed but missing`);
          let handle;
          try {
            handle = await open(join(dir, table), 'wx', 0o600);
          } catch (err) {
            body.destroy();
            throw err;
          }
          written.push(table);
          await pipeline(body, createZstdDecompress(), handle.createWriteStream(), {
            signal: stop,
          });
        });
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
    async save(dump, tables, dir, signal) {
      await eachTable(tables, SAVES, signal, async (table, stop) => {
        const source = createReadStream(join(dir, table));
        const zstd = createZstdCompress();
        source.on('error', (err) => zstd.destroy(err));
        try {
          await store.put(`${dump}/${table}.zst`, source.pipe(zstd), stop);
        } finally {
          source.destroy();
          zstd.destroy();
        }
      });
      await store.put(`${dump}/${MANIFEST}`, Readable.from([JSON.stringify({ tables })]), signal);
    },
  };
}
