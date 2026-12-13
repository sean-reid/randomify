import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, open as openFile, rename, rm } from 'node:fs/promises';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { basename, join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createMessage, readKey, readSignature, verify } from 'openpgp';
import { MUSICBRAINZ_KEY_FINGERPRINT, MUSICBRAINZ_PUBLIC_KEY } from './musicbrainz-key.js';
import type { ProgressMeter } from './progress.js';

export const DUMP_BASE_URL = 'https://data.metabrainz.org/pub/musicbrainz/data/fullexport';
export const DEFAULT_ARCHIVES = ['mbdump.tar.bz2', 'mbdump-derived.tar.bz2'];

const DUMP_NAME = /^\d{8}-\d{6}$/;
const ARCHIVE_NAME = /^[A-Za-z0-9._-]+$/;
const MAX_REDIRECTS = 5;
const SMALL_FILE_LIMIT = 1 << 20;
const DEFAULT_IDLE_MS = 60_000;
export const PART_SUFFIX = '.part';

export interface FetchDumpOptions {
  outDir: string;
  /** Dump directory name; the LATEST pointer is resolved when omitted. */
  dump?: string;
  archives?: string[];
  baseUrl?: string;
  /** Armored public key and its fingerprint; production uses the pinned key. */
  publicKey?: string;
  fingerprint?: string;
  /** Permit a plain-HTTP baseUrl (loopback test servers). Redirects must still be HTTPS. */
  allowHttpBase?: boolean;
  /** PEM CA certificate(s) trusted instead of the system roots (test servers). */
  tlsCa?: string;
  /** Abort a request after this long without data. */
  idleTimeoutMs?: number;
  /** Called with the resolved dump name before anything is downloaded. */
  onDump?: (dump: string) => void;
  /** Stops the download; the partial file is removed. */
  signal?: AbortSignal;
  /** Called per archive with its size when the server sends one; returns the byte counter. */
  onDownload?: (archive: string, total: number | undefined) => ProgressMeter;
  /**
   * Takes each archive's bytes as they arrive instead of writing the archive
   * to outDir. The checksum is compared once both the download and the
   * consumer finish, so a mismatch fails the fetch after the consumer has run:
   * the caller discards what the consumer wrote.
   */
  consume?: (archive: string, body: Readable) => Promise<void>;
}

interface Net {
  allowHttp: boolean;
  ca: string | undefined;
  idleMs: number;
}

export interface FetchedDump {
  dump: string;
  files: Record<string, string>;
}

function open(url: URL, allowHttp: boolean, net: Net): Promise<IncomingMessage> {
  const secure = url.protocol === 'https:';
  if (!secure && !(allowHttp && url.protocol === 'http:')) {
    return Promise.reject(new Error(`refusing non-HTTPS URL ${url.href}`));
  }
  return new Promise((resolve, reject) => {
    let response: IncomingMessage | undefined;
    const onResponse = (res: IncomingMessage) => {
      response = res;
      resolve(res);
    };
    const req = secure
      ? httpsGet(
          url,
          { minVersion: 'TLSv1.2', timeout: net.idleMs, ...(net.ca ? { ca: net.ca } : {}) },
          onResponse,
        )
      : httpGet(url, { timeout: net.idleMs }, onResponse);
    req.on('timeout', () => {
      const err = new Error(`no data from ${url.href} for ${net.idleMs}ms`);
      if (response) response.destroy(err);
      else req.destroy(err);
    });
    req.on('error', reject);
  });
}

async function request(start: URL, net: Net): Promise<IncomingMessage> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await open(url, hop === 0 && net.allowHttp, net);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      url = new URL(res.headers.location, url);
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new Error(`GET ${url.href} returned ${status}`);
    }
    return res;
  }
  throw new Error(`too many redirects fetching ${start.href}`);
}

async function fetchSmall(url: URL, net: Net): Promise<Buffer> {
  const res = await request(url, net);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > SMALL_FILE_LIMIT) {
      res.destroy();
      throw new Error(`${url.href} is larger than ${SMALL_FILE_LIMIT} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function verifySignature(
  data: Buffer,
  armoredSignature: string,
  armoredKey: string,
  fingerprint: string,
): Promise<void> {
  try {
    const key = await readKey({ armoredKey });
    if (key.getFingerprint().toUpperCase() !== fingerprint.toUpperCase()) {
      throw new Error('public key does not match the pinned fingerprint');
    }
    const { signatures } = await verify({
      message: await createMessage({ binary: data }),
      signature: await readSignature({ armoredSignature }),
      verificationKeys: key,
    });
    if (signatures.length === 0) throw new Error('signature file holds no signature');
    for (const sig of signatures) await sig.verified;
  } catch (err) {
    throw new Error(
      `signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) throw new Error(`malformed SHA256SUMS line: ${JSON.stringify(line)}`);
    if (sums.has(m[2]!)) throw new Error(`duplicate SHA256SUMS entry for ${m[2]}`);
    sums.set(m[2]!, m[1]!);
  }
  return sums;
}

const inFlightParts = new Set<string>();

export function removeInFlightParts(): void {
  for (const part of inFlightParts) rmSync(part, { force: true });
  inFlightParts.clear();
}

function meterFor(
  res: IncomingMessage,
  name: string,
  onDownload: FetchDumpOptions['onDownload'],
): ProgressMeter | undefined {
  const length = Number(res.headers['content-length']);
  return onDownload?.(name, Number.isFinite(length) && length > 0 ? length : undefined);
}

function hashing(hash: ReturnType<typeof createHash>, meter: ProgressMeter | undefined) {
  return async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      hash.update(chunk);
      meter?.add(chunk.length);
      yield chunk;
    }
  };
}

function checkSum(url: URL, hash: ReturnType<typeof createHash>, expected: string): void {
  const actual = hash.digest('hex');
  if (actual !== expected) {
    throw new Error(`sha256 mismatch for ${url.pathname}: expected ${expected}, got ${actual}`);
  }
}

async function streamVerified(
  url: URL,
  name: string,
  expected: string,
  net: Net,
  consume: NonNullable<FetchDumpOptions['consume']>,
  signal?: AbortSignal,
  onDownload?: FetchDumpOptions['onDownload'],
): Promise<void> {
  const hash = createHash('sha256');
  const res = await request(url, net);
  const meter = meterFor(res, name, onDownload);
  const body = new PassThrough({ highWaterMark: 1 << 20 });
  let first: { error: unknown } | undefined;
  const consuming = consume(name, body).then(
    () => {
      if (body.readableEnded) return;
      const error = new Error(`the consumer of ${name} stopped before the download ended`);
      first ??= { error };
      res.destroy(error);
      body.destroy(error);
    },
    (error: unknown) => {
      first ??= { error };
      res.destroy();
      body.destroy();
      throw error;
    },
  );
  const downloading = pipeline(res, hashing(hash, meter), body, signal ? { signal } : {}).catch(
    (error: unknown) => {
      first ??= { error };
      throw error;
    },
  );
  try {
    await Promise.allSettled([downloading, consuming]);
    if (first) throw first.error;
    checkSum(url, hash, expected);
    meter?.done();
  } catch (err) {
    meter?.stop();
    throw err;
  }
}

async function downloadVerified(
  url: URL,
  dest: string,
  expected: string,
  net: Net,
  signal?: AbortSignal,
  onDownload?: FetchDumpOptions['onDownload'],
): Promise<void> {
  const part = `${dest}${PART_SUFFIX}`;
  const hash = createHash('sha256');
  const res = await request(url, net);
  let handle;
  try {
    handle = await openFile(part, 'wx');
  } catch (err) {
    res.destroy();
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`${part} already exists; remove it if no other fetch-dump is running`, {
        cause: err,
      });
    }
    throw err;
  }
  inFlightParts.add(part);
  const meter = meterFor(res, basename(dest), onDownload);
  try {
    await pipeline(res, hashing(hash, meter), handle.createWriteStream(), signal ? { signal } : {});
    checkSum(url, hash, expected);
    await rename(part, dest);
    meter?.done();
  } catch (err) {
    meter?.stop();
    await rm(part, { force: true });
    throw err;
  } finally {
    inFlightParts.delete(part);
  }
}

function netOf(opts: Omit<FetchDumpOptions, 'outDir'>): { base: string; net: Net } {
  return {
    base: (opts.baseUrl ?? DUMP_BASE_URL).replace(/\/+$/, ''),
    net: {
      allowHttp: opts.allowHttpBase ?? false,
      ca: opts.tlsCa,
      idleMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_MS,
    },
  };
}

/** The dump directory name, from opts.dump or the server's LATEST pointer. */
export async function resolveDump(opts: Omit<FetchDumpOptions, 'outDir'>): Promise<string> {
  const { base, net } = netOf(opts);
  const dump =
    opts.dump ?? (await fetchSmall(new URL(`${base}/LATEST`), net)).toString('utf8').trim();
  if (!DUMP_NAME.test(dump)) throw new Error(`unexpected dump name ${JSON.stringify(dump)}`);
  return dump;
}

export async function fetchDump(opts: FetchDumpOptions): Promise<FetchedDump> {
  const { base, net } = netOf(opts);
  const archives = opts.archives ?? DEFAULT_ARCHIVES;
  for (const name of archives) {
    if (!ARCHIVE_NAME.test(name) || name.startsWith('.'))
      throw new Error(`bad archive name ${name}`);
  }

  const dump = await resolveDump(opts);
  opts.onDump?.(dump);
  const dir = `${base}/${dump}`;

  const sums = await fetchSmall(new URL(`${dir}/SHA256SUMS`), net);
  const sig = await fetchSmall(new URL(`${dir}/SHA256SUMS.asc`), net);
  await verifySignature(
    sums,
    sig.toString('utf8'),
    opts.publicKey ?? MUSICBRAINZ_PUBLIC_KEY,
    opts.fingerprint ?? MUSICBRAINZ_KEY_FINGERPRINT,
  );
  const expected = parseSums(sums.toString('utf8'));

  for (const name of archives) {
    if (!expected.has(name)) throw new Error(`${name} is not listed in SHA256SUMS`);
  }

  await mkdir(opts.outDir, { recursive: true });
  const files: Record<string, string> = {};
  const written: string[] = [];
  try {
    for (const name of archives) {
      const want = expected.get(name)!;
      const dest = join(opts.outDir, name);
      opts.signal?.throwIfAborted();
      if (opts.consume) {
        await streamVerified(
          new URL(`${dir}/${name}`),
          name,
          want,
          net,
          opts.consume,
          opts.signal,
          opts.onDownload,
        );
        continue;
      }
      await downloadVerified(
        new URL(`${dir}/${name}`),
        dest,
        want,
        net,
        opts.signal,
        opts.onDownload,
      );
      written.push(dest);
      files[name] = dest;
    }
  } catch (err) {
    await Promise.all(written.map((p) => rm(p, { force: true })));
    throw err;
  }
  return { dump, files };
}
