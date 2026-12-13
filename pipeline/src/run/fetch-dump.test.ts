import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { generateKey, readKey } from 'openpgp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fetchDump, parseSums, verifySignature } from './fetch-dump.js';
import { detached, makeKeys, sums, type Keys } from '../testing/signed-dump.js';
import { MUSICBRAINZ_KEY_FINGERPRINT, MUSICBRAINZ_PUBLIC_KEY } from './musicbrainz-key.js';

const DUMP = '20260101-000000';
const CORE = 'mbdump.tar.bz2';
const DERIVED = 'mbdump-derived.tar.bz2';
const ARCHIVES: Record<string, Buffer> = {
  [CORE]: Buffer.alloc(300_000, 'core-dump-bytes '),
  [DERIVED]: Buffer.alloc(100_000, 'derived '),
};
const tlsDir = join(import.meta.dirname, 'fixtures/tls');

type Route =
  | Buffer
  | string
  | { redirect: string }
  | { cutAfter: number; body: Buffer }
  | { stallAfter: number; body: Buffer };
type Routes = Record<string, Route>;

interface Served {
  server: Server;
  base: string;
  requests: string[];
}

async function serve(routes: Routes, tls = false): Promise<Served> {
  const requests: string[] = [];
  const handler: Parameters<typeof createServer>[1] = (req, res) => {
    requests.push(req.url ?? '');
    const route = routes[req.url ?? ''];
    if (route === undefined) {
      res.statusCode = 404;
      res.end();
    } else if (typeof route === 'object' && 'redirect' in route) {
      res.statusCode = 302;
      res.setHeader('location', route.redirect);
      res.end();
    } else if (typeof route === 'object' && 'cutAfter' in route) {
      res.writeHead(200, { 'content-length': route.body.length });
      res.write(route.body.subarray(0, route.cutAfter), () => req.socket.destroy());
    } else if (typeof route === 'object' && 'stallAfter' in route) {
      res.writeHead(200, { 'content-length': route.body.length });
      res.write(route.body.subarray(0, route.stallAfter));
    } else {
      res.end(route);
    }
  };
  const server = tls
    ? createTlsServer(
        {
          key: readFileSync(join(tlsDir, 'key.pem')),
          cert: readFileSync(join(tlsDir, 'cert.pem')),
        },
        handler,
      )
    : createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const scheme = tls ? 'https' : 'http';
  return {
    server,
    base: `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
  };
}

describe('fetchDump', () => {
  let signer: Keys;
  let other: Keys;
  const servers: Server[] = [];
  const dirs: string[] = [];

  beforeAll(async () => {
    signer = await makeKeys();
    other = await makeKeys();
  });

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise((r) => {
            s.close(r);
            s.closeAllConnections();
          }),
      ),
    );
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function start(routes: Routes, tls = false): Promise<Served> {
    const served = await serve(routes, tls);
    servers.push(served.server);
    return served;
  }

  interface SetupOptions {
    signedBy?: Keys;
    /** Bytes served for each archive. */
    archives?: Record<string, Buffer>;
    /** Archives listed in the (signed) SHA256SUMS. */
    listed?: Record<string, Buffer>;
    /** SHA256SUMS bytes served, when different from what was signed. */
    servedSums?: Buffer;
    extra?: Routes;
    tls?: boolean;
  }

  async function setup(o: SetupOptions = {}) {
    const signedSums = Buffer.from(sums(o.listed ?? ARCHIVES));
    const routes: Routes = {
      '/LATEST': `${DUMP}\n`,
      [`/${DUMP}/SHA256SUMS`]: o.servedSums ?? signedSums,
      [`/${DUMP}/SHA256SUMS.asc`]: await detached(signedSums, o.signedBy ?? signer),
      ...o.extra,
    };
    for (const [name, buf] of Object.entries(o.archives ?? ARCHIVES)) {
      routes[`/${DUMP}/${name}`] ??= buf;
    }
    const { base, requests } = await start(routes, o.tls);
    const outDir = await mkdtemp(join(tmpdir(), 'fetch-dump-'));
    dirs.push(outDir);
    return {
      outDir,
      requests,
      archiveRequests: () => requests.filter((r) => r.endsWith('.tar.bz2')),
      run: (extra: Partial<Parameters<typeof fetchDump>[0]> = {}) =>
        fetchDump({
          outDir,
          baseUrl: base,
          allowHttpBase: !o.tls,
          ...(o.tls ? { tlsCa: readFileSync(join(tlsDir, 'cert.pem'), 'utf8') } : {}),
          publicKey: signer.armoredKey,
          fingerprint: signer.fingerprint,
          ...extra,
        }),
    };
  }

  it('downloads both archives for LATEST when everything verifies', async () => {
    const { run, outDir } = await setup();
    const seen: string[] = [];
    const result = await run({ onDump: (d) => seen.push(d) });
    expect(result.dump).toBe(DUMP);
    expect(seen).toEqual([DUMP]);
    expect((await readdir(outDir)).sort()).toEqual(Object.keys(ARCHIVES).sort());
    expect((await stat(result.files[CORE]!)).size).toBe(300_000);
  });

  it('counts every downloaded byte against the size the server sent', async () => {
    const { run } = await setup();
    const counted: Record<string, { total: number | undefined; bytes: number; done: boolean }> = {};
    const result = await run({
      onDownload: (name, total) => {
        const entry: { total: number | undefined; bytes: number; done: boolean } = {
          total,
          bytes: 0,
          done: false,
        };
        counted[name] = entry;
        return {
          add: (n) => (entry.bytes += n),
          done: () => (entry.done = true),
          stop: () => {},
        };
      },
    });
    for (const [name, path] of Object.entries(result.files)) {
      const size = (await stat(path)).size;
      expect(counted[name]).toEqual({ total: size, bytes: size, done: true });
    }
  });

  it('hands each archive to the consumer and writes nothing to outDir', async () => {
    const { run, outDir } = await setup();
    const seen: Record<string, number> = {};
    const result = await run({
      consume: async (name, body: Readable) => {
        let n = 0;
        for await (const chunk of body) n += (chunk as Buffer).length;
        seen[name] = n;
      },
    });
    expect(seen).toEqual({ [CORE]: ARCHIVES[CORE]!.length, [DERIVED]: ARCHIVES[DERIVED]!.length });
    expect(result.files).toEqual({});
    expect(await readdir(outDir)).toEqual([]);
  });

  it('fails a streamed archive whose checksum does not match, after the consumer ends', async () => {
    const bad = Buffer.from(ARCHIVES[CORE]!);
    bad[10] = (bad[10] ?? 0) ^ 0xff;
    const { run } = await setup({ archives: { ...ARCHIVES, [CORE]: bad } });
    let consumed = false;
    await expect(
      run({
        consume: async (_name, body: Readable) => {
          for await (const _chunk of body) void _chunk;
          consumed = true;
        },
      }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(consumed).toBe(true);
  });

  it('stops the download when the consumer fails', async () => {
    const { run, archiveRequests } = await setup();
    await expect(
      run({
        consume: async () => {
          throw new Error('consumer broke');
        },
      }),
    ).rejects.toThrow(/consumer broke/);
    expect(archiveRequests()).toEqual([`/${DUMP}/${CORE}`]);
  });

  it('fails when the consumer stops reading before the archive ends', async () => {
    const { run } = await setup();
    await expect(run({ consume: async () => {} })).rejects.toThrow(
      /stopped before the download ended/,
    );
  });

  it('fails and leaves no files when an archive byte is flipped', async () => {
    const bad = Buffer.from(ARCHIVES[DERIVED]!);
    bad[1234] = (bad[1234] ?? 0) ^ 0xff;
    const { run, outDir } = await setup({ archives: { ...ARCHIVES, [DERIVED]: bad } });
    const ended: string[] = [];
    await expect(
      run({
        onDownload: (name) => ({
          add: () => {},
          done: () => ended.push(`${name} done`),
          stop: () => ended.push(`${name} stopped`),
        }),
      }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(await readdir(outDir)).toEqual([]);
    expect(ended).toEqual([`${CORE} done`, `${DERIVED} stopped`]);
  });

  it('leaves nothing under the final name or as a part file when the body is cut off', async () => {
    const body = ARCHIVES[CORE]!;
    const { run, outDir } = await setup({
      extra: { [`/${DUMP}/${CORE}`]: { cutAfter: 100_000, body } },
    });
    await expect(run()).rejects.toThrow();
    expect(await readdir(outDir)).toEqual([]);
  });

  it('times out a stalled body and cleans up', async () => {
    const body = ARCHIVES[CORE]!;
    const { run, outDir } = await setup({
      extra: { [`/${DUMP}/${CORE}`]: { stallAfter: 50_000, body } },
    });
    const started = Date.now();
    await expect(run({ idleTimeoutMs: 300 })).rejects.toThrow(/no data/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('stops mid-body when aborted, removes the part file, and lets a later fetch run', async () => {
    const body = ARCHIVES[CORE]!;
    const { run, outDir } = await setup({
      extra: { [`/${DUMP}/${CORE}`]: { stallAfter: 50_000, body } },
    });
    const controller = new AbortController();
    const fetching = run({ signal: controller.signal });
    for (let i = 0; i < 100 && !(await readdir(outDir)).includes(`${CORE}.part`); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    controller.abort();
    await expect(fetching).rejects.toThrow();
    expect(await readdir(outDir)).toEqual([]);
    await expect(run({ archives: [DERIVED] })).resolves.toMatchObject({ dump: DUMP });
  });

  describe('signature failures stop before any archive request', () => {
    it('SHA256SUMS tampered after signing', async () => {
      const tampered = { ...ARCHIVES, [CORE]: Buffer.from('evil') };
      const s = await setup({
        archives: tampered,
        servedSums: Buffer.from(sums(tampered)),
      });
      await expect(s.run()).rejects.toThrow(/signature verification failed/);
      expect(s.archiveRequests()).toEqual([]);
      expect(await readdir(s.outDir)).toEqual([]);
    });

    it('signed by a different key', async () => {
      const s = await setup({ signedBy: other });
      await expect(s.run()).rejects.toThrow(/signature verification failed/);
      expect(s.archiveRequests()).toEqual([]);
    });

    it('verifying key is not the signer', async () => {
      const s = await setup();
      await expect(
        s.run({ publicKey: other.armoredKey, fingerprint: other.fingerprint }),
      ).rejects.toThrow(/signature verification failed/);
      expect(s.archiveRequests()).toEqual([]);
    });

    it('supplied key does not match the pinned fingerprint', async () => {
      const s = await setup();
      await expect(s.run({ fingerprint: other.fingerprint })).rejects.toThrow(
        /signature verification failed.*pinned fingerprint/,
      );
      expect(s.archiveRequests()).toEqual([]);
    });

    it('signature is not a signature', async () => {
      const s = await setup({ extra: { [`/${DUMP}/SHA256SUMS.asc`]: 'garbage' } });
      await expect(s.run()).rejects.toThrow(/signature verification failed/);
      expect(s.archiveRequests()).toEqual([]);
    });
  });

  it('fails before downloading when an archive is not listed in SHA256SUMS', async () => {
    const s = await setup({ listed: { [CORE]: ARCHIVES[CORE]! } });
    await expect(s.run()).rejects.toThrow(/not listed in SHA256SUMS/);
    expect(s.archiveRequests()).toEqual([]);
  });

  it('refuses to overwrite a leftover part file and leaves it alone', async () => {
    const s = await setup();
    const part = join(s.outDir, `${CORE}.part`);
    await writeFile(part, 'someone else');
    await expect(s.run()).rejects.toThrow(/already exists/);
    expect(await readFile(part, 'utf8')).toBe('someone else');
  });

  it('keeps a pre-existing final file when a later archive fails', async () => {
    const bad = Buffer.from(ARCHIVES[DERIVED]!);
    bad[10] = (bad[10] ?? 0) ^ 0xff;
    const s = await setup({ archives: { ...ARCHIVES, [DERIVED]: bad } });
    const earlier = join(s.outDir, DERIVED);
    await writeFile(earlier, 'old');
    await expect(s.run({ archives: [DERIVED] })).rejects.toThrow(/already exists|mismatch/);
    expect(await readFile(earlier, 'utf8')).toBe('old');
  });

  it('follows a relative redirect over HTTPS', async () => {
    const s = await setup({
      tls: true,
      extra: { '/LATEST': { redirect: '/moved/LATEST' }, '/moved/LATEST': DUMP },
    });
    const result = await s.run();
    expect(result.dump).toBe(DUMP);
    expect(s.requests.slice(0, 2)).toEqual(['/LATEST', '/moved/LATEST']);
  });

  it('gives up after the redirect limit', async () => {
    const s = await setup({ tls: true, extra: { '/LATEST': { redirect: '/LATEST' } } });
    await expect(s.run()).rejects.toThrow(/too many redirects/);
    expect(s.requests).toHaveLength(6);
  });

  it('follows a redirect to HTTPS and checks its certificate', async () => {
    const tls = await start({ '/LATEST': DUMP }, true);
    const { base } = await start({ '/LATEST': { redirect: `${tls.base}/LATEST` } });
    const s = await setup();
    const ca = readFileSync(join(tlsDir, 'cert.pem'), 'utf8');
    await expect(s.run({ baseUrl: base, tlsCa: ca })).rejects.toThrow(/SHA256SUMS returned 404/);
    expect(tls.requests).toEqual(['/LATEST']);
    await expect(s.run({ baseUrl: base })).rejects.toThrow(/self.signed|certificate/i);
  });

  it('refuses a redirect to a non-HTTPS URL', async () => {
    const { base } = await start({ '/LATEST': { redirect: 'http://127.0.0.1:9/LATEST' } });
    const s = await setup();
    await expect(s.run({ baseUrl: base })).rejects.toThrow(/non-HTTPS/);
  });

  it('refuses a plain-HTTP base by default', async () => {
    const { run } = await setup();
    await expect(run({ allowHttpBase: false })).rejects.toThrow(/non-HTTPS/);
  });

  it('rejects a LATEST value that is not a dump name', async () => {
    const { base } = await start({ '/LATEST': '../../etc' });
    const s = await setup();
    await expect(s.run({ baseUrl: base })).rejects.toThrow(/unexpected dump name/);
  });
});

describe('pinned MusicBrainz key', () => {
  it('parses and matches the pinned fingerprint', async () => {
    const key = await readKey({ armoredKey: MUSICBRAINZ_PUBLIC_KEY });
    expect(key.getFingerprint().toUpperCase()).toBe(MUSICBRAINZ_KEY_FINGERPRINT);
  });
});

describe('real MusicBrainz release', () => {
  const dir = join(import.meta.dirname, 'fixtures/mb-20261210-162346');
  const sumsFile = readFileSync(join(dir, 'SHA256SUMS'));
  const sig = readFileSync(join(dir, 'SHA256SUMS.asc'), 'utf8');

  it('verifies a published SHA256SUMS against the pinned key', async () => {
    await expect(
      verifySignature(sumsFile, sig, MUSICBRAINZ_PUBLIC_KEY, MUSICBRAINZ_KEY_FINGERPRINT),
    ).resolves.toBeUndefined();
  });

  it('rejects the same file with one byte changed', async () => {
    const bad = Buffer.from(sumsFile);
    bad[0] = bad[0] === 0x30 ? 0x31 : 0x30;
    await expect(
      verifySignature(bad, sig, MUSICBRAINZ_PUBLIC_KEY, MUSICBRAINZ_KEY_FINGERPRINT),
    ).rejects.toThrow(/signature verification failed/);
  });

  it('parses to the published archive hashes', () => {
    const parsed = parseSums(sumsFile.toString('utf8'));
    expect(parsed.size).toBe(10);
    expect(parsed.get('mbdump.tar.bz2')).toBe(
      '4bb84082a932d0732a518b04cfd211373c6f89d50737618fd5a2861eb5870ce7',
    );
    expect(parsed.get('mbdump-derived.tar.bz2')).toBe(
      'b164b4a36c8cc85681617466d412535d112d213ed8c2ecfcbf716b861d0bd24d',
    );
  });
});

describe('parseSums', () => {
  it('reads sha256sum output and rejects junk', () => {
    const h = 'a'.repeat(64);
    expect(parseSums(`${h} *x.tar.bz2\n`).get('x.tar.bz2')).toBe(h);
    expect(() => parseSums('nope\n')).toThrow(/malformed/);
  });

  it('rejects a duplicate file name', () => {
    const line = (h: string) => `${h.repeat(64)} *x.tar.bz2\n`;
    expect(() => parseSums(line('a') + line('b'))).toThrow(/duplicate/);
  });
});

describe('fetch-dump CLI', () => {
  const dist = join(import.meta.dirname, '../../dist/run/fetch-dump-main.js');
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    servers.splice(0).forEach((s) => {
      s.close();
      s.closeAllConnections();
    });
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function scratch(): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), 'fetch-dump-cli-'));
    dirs.push(d);
    return d;
  }

  async function launch(args: string[], config: object) {
    const dir = await scratch();
    const script = join(dir, 'run.mjs');
    await writeFile(
      script,
      `import { main } from ${JSON.stringify(dist)};\n` +
        `await main(JSON.parse(process.env.ARGS), JSON.parse(process.env.CONFIG));\n`,
    );
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ARGS: JSON.stringify(args), CONFIG: JSON.stringify(config) },
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const exit = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    return { child, exit, stderr: () => stderr };
  }

  it('removes the part file and exits non-zero on SIGTERM mid-download', async () => {
    const keys = await generateKey({
      type: 'ecc',
      curve: 'ed25519Legacy',
      userIDs: [{ name: 'cli test' }],
      format: 'object',
    });
    const signer: Keys = {
      armoredKey: keys.publicKey.armor(),
      fingerprint: keys.publicKey.getFingerprint(),
      privateKey: keys.privateKey,
    };
    const sumsText = Buffer.from(sums(ARCHIVES));
    const { server, base } = await serve({
      '/LATEST': DUMP,
      [`/${DUMP}/SHA256SUMS`]: sumsText,
      [`/${DUMP}/SHA256SUMS.asc`]: await detached(sumsText, signer),
      [`/${DUMP}/${CORE}`]: { stallAfter: 50_000, body: ARCHIVES[CORE]! },
    });
    servers.push(server);
    const outDir = await scratch();
    const run = await launch([outDir, CORE], {
      baseUrl: base,
      allowHttpBase: true,
      publicKey: signer.armoredKey,
      fingerprint: signer.fingerprint,
    });
    for (let i = 0; i < 100 && !(await readdir(outDir)).includes(`${CORE}.part`); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await readdir(outDir)).toEqual([`${CORE}.part`]);
    run.child.kill('SIGTERM');
    expect(await run.exit).not.toBe(0);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('rejects --dump without a value', async () => {
    const outDir = await scratch();
    const run = await launch([outDir, '--dump'], {});
    expect(await run.exit).toBe(1);
    expect(run.stderr()).toMatch(/--dump needs a value/);
  });
});
