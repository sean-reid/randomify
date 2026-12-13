import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bzip2, tarBytes, type Member } from '../testing/dump-archive.js';
import { extractDump, nativeBunzip } from './extract-dump.js';

let work: string;
let archive: string;
let outDir: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'extract-dump-'));
  archive = join(work, 'dump.tar.bz2');
  outDir = join(work, 'out');
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

async function write(members: Member[]): Promise<void> {
  await writeFile(archive, bzip2(await tarBytes(members)));
}

async function leftovers(): Promise<string[]> {
  try {
    return await readdir(join(outDir, 'mbdump'));
  } catch {
    return [];
  }
}

describe('extractDump', () => {
  it('writes the requested members and skips the rest', async () => {
    await write([
      { name: 'TIMESTAMP', data: 'now\n' },
      { name: 'mbdump/', type: 'directory' },
      { name: 'mbdump/recording', data: '1\tabc\n2\tdef\n' },
      { name: 'mbdump/artist', data: 'a\tb\n' },
      { name: 'mbdump/work', data: 'not wanted\n' },
      { name: 'mbdump/tag', data: 't\n' },
    ]);
    const written = await extractDump({
      archive,
      outDir,
      required: ['recording', 'artist', 'tag'],
    });
    expect(written.sort()).toEqual(['artist', 'recording', 'tag']);
    expect(await readdir(join(outDir, 'mbdump'))).toEqual(['artist', 'recording', 'tag']);
    expect(await readFile(join(outDir, 'mbdump/recording'), 'utf8')).toBe('1\tabc\n2\tdef\n');
    expect((await stat(join(outDir, 'mbdump/recording'))).mode & 0o777).toBe(0o600);
  });

  it('counts the compressed bytes it reads', async () => {
    await write([{ name: 'mbdump/recording', data: '1\tabc\n' }]);
    let bytes = 0;
    let done = false;
    await extractDump({
      archive,
      outDir,
      required: ['recording'],
      progress: { add: (n) => (bytes += n), done: () => (done = true), stop: () => {} },
    });
    expect(bytes).toBe((await stat(archive)).size);
    expect(done).toBe(true);
  });

  it('extracts members past large skipped ones and from concatenated bzip2 streams', async () => {
    const big = randomBytes(3_000_000).toString('hex');
    const first = await tarBytes([
      { name: 'mbdump/work', data: big },
      { name: 'mbdump/recording', data: 'after the big one\n' },
    ]);
    // Cut before the tar trailer so two bzip2 streams carry one tar stream.
    const cut = first.length - 1024;
    await writeFile(
      archive,
      Buffer.concat([bzip2(first.subarray(0, cut)), bzip2(first.subarray(cut))]),
    );
    await extractDump({ archive, outDir, required: ['recording'] });
    expect(await readFile(join(outDir, 'mbdump/recording'), 'utf8')).toBe('after the big one\n');
    expect(await leftovers()).toEqual(['recording']);
  });

  it('refuses an absolute path and writes nothing', async () => {
    await write([
      { name: 'mbdump/recording', data: 'x\n' },
      { name: '/etc/passwd', data: 'x\n' },
    ]);
    await expect(extractDump({ archive, outDir, required: ['recording'] })).rejects.toThrow(
      /absolute path/,
    );
    expect(await leftovers()).toEqual([]);
  });

  it('refuses a .. segment and writes nothing', async () => {
    await write([
      { name: 'mbdump/recording', data: 'x\n' },
      { name: 'mbdump/../../escape', data: 'x\n' },
    ]);
    await expect(extractDump({ archive, outDir, required: ['recording'] })).rejects.toThrow(
      /escapes the target directory/,
    );
    expect(await leftovers()).toEqual([]);
    await expect(stat(join(work, 'escape'))).rejects.toThrow();
  });

  it.each([
    ['symlink', { type: 'symlink', linkname: '/etc/passwd' }],
    ['hardlink', { type: 'link', linkname: 'mbdump/artist' }],
    ['device', { type: 'character-device' }],
    ['directory', { type: 'directory' }],
  ] as const)('refuses a requested member that is a %s', async (_label, extra) => {
    await write([
      { name: 'mbdump/artist', data: 'a\n' },
      { name: 'mbdump/recording', ...extra },
    ]);
    await expect(
      extractDump({ archive, outDir, required: ['artist', 'recording'] }),
    ).rejects.toThrow(/not a regular file/);
    expect(await leftovers()).toEqual([]);
  });

  it('refuses a member that appears twice', async () => {
    await write([
      { name: 'mbdump/recording', data: 'first\n' },
      { name: 'mbdump/recording', data: 'second\n' },
    ]);
    await expect(extractDump({ archive, outDir, required: ['recording'] })).rejects.toThrow(
      /more than once/,
    );
    expect(await leftovers()).toEqual([]);
  });

  it('fails when a required member is missing', async () => {
    await write([{ name: 'mbdump/recording', data: 'x\n' }]);
    await expect(
      extractDump({ archive, outDir, required: ['recording', 'artist'] }),
    ).rejects.toThrow(/missing artist/);
    expect(await leftovers()).toEqual([]);
  });

  it('rejects table names outside [a-z_]', async () => {
    await write([{ name: 'mbdump/recording', data: 'x\n' }]);
    await expect(extractDump({ archive, outDir, required: ['../recording'] })).rejects.toThrow(
      /bad table name/,
    );
    await expect(extractDump({ archive, outDir, required: ['Recording'] })).rejects.toThrow(
      /bad table name/,
    );
  });

  it('does not overwrite or follow an existing file at the target path', async () => {
    await write([{ name: 'mbdump/recording', data: 'x\n' }]);
    await extractDump({ archive, outDir, required: ['recording'] });
    await expect(extractDump({ archive, outDir, required: ['recording'] })).rejects.toThrow(
      /EEXIST/,
    );
    expect(await readFile(join(outDir, 'mbdump/recording'), 'utf8')).toBe('x\n');
  });

  it('fails cleanly on a corrupt bzip2 stream and leaves no partial files', async () => {
    const data = randomBytes(2_000_000).toString('hex');
    const bytes = bzip2(
      await tarBytes([
        { name: 'mbdump/recording', data },
        { name: 'mbdump/artist', data },
      ]),
    );
    bytes[Math.floor(bytes.length * 0.7)]! ^= 0xff;
    await writeFile(archive, bytes);
    await expect(
      extractDump({ archive, outDir, required: ['recording', 'artist'] }),
    ).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it('fails on a truncated archive and leaves no partial files', async () => {
    const bytes = bzip2(await tarBytes([{ name: 'mbdump/recording', data: 'x'.repeat(500_000) }]));
    await writeFile(archive, bytes.subarray(0, bytes.length - 40));
    await expect(extractDump({ archive, outDir, required: ['recording'] })).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it('stops promptly when aborted mid-decode and removes partial files', async () => {
    await write([{ name: 'mbdump/recording', data: randomBytes(10_000_000).toString('hex') }]);
    const controller = new AbortController();
    const run = extractDump({
      archive,
      outDir,
      required: ['recording'],
      signal: controller.signal,
    });
    const assertion = expect(run).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const abortedAt = Date.now();
    controller.abort();
    await assertion;
    expect(Date.now() - abortedAt).toBeLessThan(2000);
    expect(await leftovers()).toEqual([]);
  });

  it('refuses to start when the signal is already aborted', async () => {
    await write([{ name: 'mbdump/recording', data: 'x\n' }]);
    await expect(
      extractDump({ archive, outDir, required: ['recording'], signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });
});

describe('extractDump decoders', () => {
  const members: Member[] = [
    { name: 'mbdump/recording', data: '1\tabc\n'.repeat(5000) },
    { name: 'mbdump/work', data: 'skip\n' },
  ];

  it('extracts from a stream through a native bzip2 decoder', async () => {
    const bytes = bzip2(await tarBytes(members));
    await extractDump({
      archive: Readable.from([bytes.subarray(0, 100), bytes.subarray(100)]),
      outDir,
      required: ['recording'],
      decoder: 'bzip2',
    });
    expect(await readFile(join(outDir, 'mbdump/recording'), 'utf8')).toBe('1\tabc\n'.repeat(5000));
  });

  it('fails and leaves nothing when the native decoder rejects the bytes', async () => {
    await writeFile(archive, randomBytes(4096));
    await expect(
      extractDump({ archive, outDir, required: ['recording'], decoder: 'bzip2' }),
    ).rejects.toThrow(/bzip2 exited with/);
    expect(await leftovers()).toEqual([]);
  });

  it('fails when the native decoder cannot start', async () => {
    await write(members);
    await expect(
      extractDump({
        archive,
        outDir,
        required: ['recording'],
        decoder: join(work, 'no-such-decoder'),
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(await leftovers()).toEqual([]);
  });
});

describe('nativeBunzip', () => {
  it('stops reading from the decoder while its output is not consumed', async () => {
    const decoder = nativeBunzip('bzip2');
    decoder.end(bzip2(Buffer.alloc(64 * 1024 * 1024)));
    await new Promise((r) => setTimeout(r, 500));
    expect(decoder.readableLength).toBeLessThan(2 * 1024 * 1024);
    let total = 0;
    for await (const chunk of decoder) total += (chunk as Buffer).length;
    expect(total).toBe(64 * 1024 * 1024);
  });

  it('stops the decoder when extraction is aborted mid-stream', async () => {
    const stop = new AbortController();
    const endless = new Readable({ read() {} });
    endless.push(bzip2(Buffer.alloc(1024)).subarray(0, 20));
    setTimeout(() => stop.abort(), 100);
    await expect(
      extractDump({
        archive: endless,
        outDir,
        required: ['recording'],
        decoder: 'bzip2',
        signal: stop.signal,
      }),
    ).rejects.toThrow(/abort/i);
    await new Promise((r) => setTimeout(r, 100));
    expect(childDecoders()).toEqual([]);
  });

  it('reports a failed decode even when its output is read late', async () => {
    const decoder = nativeBunzip('bzip2');
    decoder.on('error', () => {});
    decoder.end(randomBytes(4096));
    await new Promise((r) => setTimeout(r, 300));
    await expect(
      (async () => {
        for await (const chunk of decoder) void chunk;
      })(),
    ).rejects.toThrow(/bzip2 exited with/);
  });
});

function childDecoders(): string[] {
  const out = spawnSync('pgrep', ['-P', String(process.pid), '-x', 'bzip2'], { encoding: 'utf8' });
  return out.stdout.split('\n').filter(Boolean);
}
