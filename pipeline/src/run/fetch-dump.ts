import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createMessage, readKey, readSignature, verify } from 'openpgp';
import { MUSICBRAINZ_KEY_FINGERPRINT, MUSICBRAINZ_PUBLIC_KEY } from './musicbrainz-key.js';

export const DUMP_BASE_URL = 'https://data.metabrainz.org/pub/musicbrainz/data/fullexport';
export const DEFAULT_ARCHIVES = ['mbdump.tar.bz2', 'mbdump-derived.tar.bz2'];

const DUMP_NAME = /^\d{8}-\d{6}$/;
const ARCHIVE_NAME = /^[A-Za-z0-9._-]+$/;
const MAX_REDIRECTS = 5;
const SMALL_FILE_LIMIT = 1 << 20;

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
}

export interface FetchedDump {
  dump: string;
  files: Record<string, string>;
}

function open(url: URL, allowHttp: boolean): Promise<IncomingMessage> {
  const secure = url.protocol === 'https:';
  if (!secure && !(allowHttp && url.protocol === 'http:')) {
    return Promise.reject(new Error(`refusing non-HTTPS URL ${url.href}`));
  }
  return new Promise((resolve, reject) => {
    const req = secure ? httpsGet(url, { minVersion: 'TLSv1.2' }, resolve) : httpGet(url, resolve);
    req.on('error', reject);
  });
}

async function request(start: URL, allowHttpStart: boolean): Promise<IncomingMessage> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await open(url, hop === 0 && allowHttpStart);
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

async function fetchSmall(url: URL, allowHttp: boolean): Promise<Buffer> {
  const res = await request(url, allowHttp);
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
}

export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) throw new Error(`malformed SHA256SUMS line: ${JSON.stringify(line)}`);
    sums.set(m[2]!, m[1]!);
  }
  return sums;
}

async function downloadVerified(
  url: URL,
  dest: string,
  expected: string,
  allowHttp: boolean,
): Promise<void> {
  const hash = createHash('sha256');
  try {
    const res = await request(url, allowHttp);
    await pipeline(
      res,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(dest),
    );
    const actual = hash.digest('hex');
    if (actual !== expected) {
      throw new Error(`sha256 mismatch for ${url.pathname}: expected ${expected}, got ${actual}`);
    }
  } catch (err) {
    await rm(dest, { force: true });
    throw err;
  }
}

export async function fetchDump(opts: FetchDumpOptions): Promise<FetchedDump> {
  const base = (opts.baseUrl ?? DUMP_BASE_URL).replace(/\/+$/, '');
  const allowHttp = opts.allowHttpBase ?? false;
  const archives = opts.archives ?? DEFAULT_ARCHIVES;
  for (const name of archives) {
    if (!ARCHIVE_NAME.test(name) || name.startsWith('.'))
      throw new Error(`bad archive name ${name}`);
  }

  const dump =
    opts.dump ?? (await fetchSmall(new URL(`${base}/LATEST`), allowHttp)).toString('utf8').trim();
  if (!DUMP_NAME.test(dump)) throw new Error(`unexpected dump name ${JSON.stringify(dump)}`);
  const dir = `${base}/${dump}`;

  const sums = await fetchSmall(new URL(`${dir}/SHA256SUMS`), allowHttp);
  const sig = await fetchSmall(new URL(`${dir}/SHA256SUMS.asc`), allowHttp);
  await verifySignature(
    sums,
    sig.toString('utf8'),
    opts.publicKey ?? MUSICBRAINZ_PUBLIC_KEY,
    opts.fingerprint ?? MUSICBRAINZ_KEY_FINGERPRINT,
  );
  const expected = parseSums(sums.toString('utf8'));

  await mkdir(opts.outDir, { recursive: true });
  const files: Record<string, string> = {};
  const written: string[] = [];
  try {
    for (const name of archives) {
      const want = expected.get(name);
      if (!want) throw new Error(`${name} is not listed in SHA256SUMS`);
      const dest = join(opts.outDir, name);
      written.push(dest);
      await downloadVerified(new URL(`${dir}/${name}`), dest, want, allowHttp);
      files[name] = dest;
    }
  } catch (err) {
    await Promise.all(written.map((p) => rm(p, { force: true })));
    throw err;
  }
  return { dump, files };
}
