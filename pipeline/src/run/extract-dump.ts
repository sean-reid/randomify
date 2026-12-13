import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { Duplex, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tar from 'tar-stream';
import unbzip2 from 'unbzip2-stream';
import type { ProgressMeter } from './progress.js';

const TABLE_NAME = /^[a-z_]+$/;
const MEMBER_DIR = 'mbdump';
const FILE_MODE = 0o600;
const READ_CHUNK = 1 << 20;
const LBZIP2 = '/usr/bin/lbzip2';

export interface ExtractDumpOptions {
  /** Path of the .tar.bz2, or its bytes as they arrive. */
  archive: string | Readable;
  outDir: string;
  /** Table names to extract from mbdump/; extraction fails if one is absent. */
  required: readonly string[];
  signal?: AbortSignal;
  /** Counts compressed bytes read from the archive. */
  progress?: ProgressMeter;
  /** A bzip2-compatible decoder run as `<command> -dc`; lbzip2 when the image has it, else the JS decoder. */
  decoder?: string | null;
}

function checkTables(names: readonly string[]): void {
  for (const name of names) {
    if (!TABLE_NAME.test(name)) throw new Error(`bad table name: ${name}`);
  }
}

function checkMemberPath(name: string): void {
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`archive member has an absolute path: ${name}`);
  }
  if (name.split(/[\\/]/).includes('..')) {
    throw new Error(`archive member escapes the target directory: ${name}`);
  }
}

function counter(progress?: ProgressMeter): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, callback) {
      progress?.add(chunk.length);
      callback(null, chunk);
    },
  });
}

// Decodes through unbzip2-stream, which ignores backpressure on its own.
function jsBunzip(): Transform {
  const decoder = unbzip2();
  return new Transform({
    construct(callback) {
      decoder.on('data', (chunk: Buffer) => this.push(chunk));
      decoder.on('error', (err) => this.destroy(err));
      callback();
    },
    transform(chunk: Buffer, _enc, callback) {
      decoder.write(chunk);
      callback();
    },
    flush(callback) {
      decoder.once('end', () => callback());
      decoder.end();
    },
  });
}

/**
 * A native decoder on every core. Its output pauses while the reader is
 * behind, and ends only after the process exits cleanly.
 */
export function nativeBunzip(command: string): Duplex {
  const child = spawn(command, ['-dc'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr = (stderr + c).slice(-2000)));
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, sig) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with ${code ?? sig}: ${stderr.trim()}`)),
    );
  });
  child.stdin.on('error', () => {});
  const duplex = new Duplex({
    write(chunk: Buffer, _enc, callback) {
      if (child.stdin.write(chunk)) callback();
      else child.stdin.once('drain', () => callback());
    },
    final(callback) {
      child.stdin.end();
      callback();
    },
    read() {
      child.stdout.resume();
    },
    destroy(err, callback) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      callback(err);
    },
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) child.stdout.pause();
  });
  Promise.all([exited, once(child.stdout, 'end')]).then(
    () => duplex.push(null),
    (err: unknown) => duplex.destroy(err as Error),
  );
  return duplex;
}

function bunzip(decoder: string | null | undefined): Duplex {
  const command = decoder === undefined ? (existsSync(LBZIP2) ? LBZIP2 : null) : decoder;
  return command ? nativeBunzip(command) : jsBunzip();
}

async function ensureDir(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const info = await lstat(path);
  if (!info.isDirectory()) throw new Error(`${path} is not a plain directory`);
}

/**
 * Streams a .tar.bz2 through the decoder and writes only the named
 * mbdump/<table> members into outDir/mbdump. Returns the tables written.
 * Any refusal or decode error removes what this call created.
 */
export async function extractDump(opts: ExtractDumpOptions): Promise<string[]> {
  checkTables(opts.required);
  const wanted = new Set(opts.required);
  const dir = join(opts.outDir, MEMBER_DIR);
  await mkdir(opts.outDir, { recursive: true });
  await ensureDir(dir);

  const written: string[] = [];
  const stop = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
  const extract = tar.extract();

  const consume = async (): Promise<void> => {
    for await (const entry of extract) {
      const { name, type } = entry.header;
      checkMemberPath(name);
      const table = name.startsWith(`${MEMBER_DIR}/`) ? name.slice(MEMBER_DIR.length + 1) : '';
      if (!wanted.has(table)) {
        entry.resume();
        continue;
      }
      if (written.includes(table)) throw new Error(`archive has ${name} more than once`);
      if (type !== 'file') throw new Error(`${name} is a ${type}, not a regular file`);
      const path = join(dir, table);
      const handle = await open(path, 'wx', FILE_MODE);
      written.push(table);
      await pipeline(entry, handle.createWriteStream(), { signal });
    }
  };

  const source =
    typeof opts.archive === 'string'
      ? createReadStream(opts.archive, { highWaterMark: READ_CHUNK })
      : opts.archive;
  const reading = pipeline(source, counter(opts.progress), bunzip(opts.decoder), extract, {
    signal,
  });
  const consuming = consume().catch((err: unknown) => {
    stop.abort(err);
    throw err;
  });

  try {
    const [read, consumed] = await Promise.allSettled([reading, consuming]);
    if (consumed.status === 'rejected') throw consumed.reason;
    if (read.status === 'rejected') throw read.reason;
    const missing = opts.required.filter((t) => !written.includes(t));
    if (missing.length > 0) throw new Error(`archive is missing ${missing.join(', ')}`);
    opts.progress?.done();
  } catch (err) {
    opts.progress?.stop();
    await Promise.all(written.map((t) => rm(join(dir, t), { force: true })));
    throw err;
  }
  return written;
}
