import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMessage, generateKey, sign } from 'openpgp';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fetchDump, parseSums, verifySignature } from './fetch-dump.js';
import { MUSICBRAINZ_KEY_FINGERPRINT, MUSICBRAINZ_PUBLIC_KEY } from './musicbrainz-key.js';
import { readKey } from 'openpgp';

const DUMP = '20260101-000000';
const ARCHIVES: Record<string, Buffer> = {
  'mbdump.tar.bz2': Buffer.alloc(300_000, 'core-dump-bytes '),
  'mbdump-derived.tar.bz2': Buffer.alloc(100_000, 'derived '),
};

interface Keys {
  armoredKey: string;
  fingerprint: string;
  privateKey: Awaited<ReturnType<typeof generateKey>>['privateKey'];
}

async function makeKeys(): Promise<Keys> {
  const { privateKey, publicKey } = await generateKey({
    type: 'ecc',
    curve: 'ed25519Legacy',
    userIDs: [{ name: 'test dump key' }],
    format: 'object',
  });
  return {
    armoredKey: publicKey.armor(),
    fingerprint: publicKey.getFingerprint(),
    privateKey,
  };
}

async function detached(data: Buffer, signer: Keys): Promise<string> {
  return (await sign({
    message: await createMessage({ binary: data }),
    signingKeys: signer.privateKey,
    detached: true,
  })) as string;
}

function sums(files: Record<string, Buffer>): string {
  return Object.entries(files)
    .map(([name, buf]) => `${createHash('sha256').update(buf).digest('hex')} *${name}`)
    .join('\n')
    .concat('\n');
}

type Routes = Record<string, Buffer | string | { redirect: string }>;

async function serve(routes: Routes): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ''];
    if (route === undefined) {
      res.statusCode = 404;
      res.end();
    } else if (typeof route === 'object' && 'redirect' in route) {
      res.statusCode = 302;
      res.setHeader('location', route.redirect);
      res.end();
    } else {
      res.end(route);
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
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
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function setup(
    opts: {
      signedBy?: Keys;
      archives?: Record<string, Buffer>;
      sumsOf?: Record<string, Buffer>;
    } = {},
  ) {
    const archives = opts.archives ?? ARCHIVES;
    const sumsText = Buffer.from(sums(opts.sumsOf ?? ARCHIVES));
    const routes: Routes = {
      '/LATEST': `${DUMP}\n`,
      [`/${DUMP}/SHA256SUMS`]: sumsText,
      [`/${DUMP}/SHA256SUMS.asc`]: await detached(sumsText, opts.signedBy ?? signer),
    };
    for (const [name, buf] of Object.entries(archives)) routes[`/${DUMP}/${name}`] = buf;
    const { server, base } = await serve(routes);
    servers.push(server);
    const outDir = await mkdtemp(join(tmpdir(), 'fetch-dump-'));
    dirs.push(outDir);
    return {
      outDir,
      run: (extra: Partial<Parameters<typeof fetchDump>[0]> = {}) =>
        fetchDump({
          outDir,
          baseUrl: base,
          allowHttpBase: true,
          publicKey: signer.armoredKey,
          fingerprint: signer.fingerprint,
          ...extra,
        }),
    };
  }

  it('downloads both archives for LATEST when everything verifies', async () => {
    const { run, outDir } = await setup();
    const result = await run();
    expect(result.dump).toBe(DUMP);
    expect((await readdir(outDir)).sort()).toEqual(Object.keys(ARCHIVES).sort());
    expect((await stat(result.files['mbdump.tar.bz2']!)).size).toBe(300_000);
  });

  it('fails and deletes the partial file when an archive byte is flipped', async () => {
    const bad = Buffer.from(ARCHIVES['mbdump-derived.tar.bz2']!);
    bad[1234] = (bad[1234] ?? 0) ^ 0xff;
    const { run, outDir } = await setup({
      archives: { ...ARCHIVES, 'mbdump-derived.tar.bz2': bad },
    });
    await expect(run()).rejects.toThrow(/sha256 mismatch/);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('fails when SHA256SUMS was signed by a different key', async () => {
    const { run, outDir } = await setup({ signedBy: other });
    await expect(run()).rejects.toThrow();
    expect(await readdir(outDir)).toEqual([]);
  });

  it('fails when the verifying key is not the one that signed', async () => {
    const { run } = await setup();
    await expect(
      run({ publicKey: other.armoredKey, fingerprint: other.fingerprint }),
    ).rejects.toThrow();
  });

  it('fails when the supplied key does not match the pinned fingerprint', async () => {
    const { run } = await setup();
    await expect(run({ fingerprint: other.fingerprint })).rejects.toThrow(/pinned fingerprint/);
  });

  it('fails when SHA256SUMS was tampered after signing', async () => {
    const tampered = { ...ARCHIVES, 'mbdump.tar.bz2': Buffer.from('evil') };
    const { run } = await setup({ archives: tampered, sumsOf: tampered });
    const sumsText = Buffer.from(sums(ARCHIVES));
    const routes: Routes = {
      '/LATEST': DUMP,
      [`/${DUMP}/SHA256SUMS`]: Buffer.from(sums(tampered)),
      [`/${DUMP}/SHA256SUMS.asc`]: await detached(sumsText, signer),
    };
    const { server, base } = await serve(routes);
    servers.push(server);
    await expect(run({ baseUrl: base })).rejects.toThrow();
  });

  it('refuses a redirect to a non-HTTPS URL', async () => {
    const { server, base } = await serve({ '/LATEST': { redirect: 'http://127.0.0.1:9/LATEST' } });
    servers.push(server);
    const { run } = await setup();
    await expect(run({ baseUrl: base })).rejects.toThrow(/non-HTTPS/);
  });

  it('refuses a plain-HTTP base by default', async () => {
    const { run } = await setup();
    await expect(run({ allowHttpBase: false })).rejects.toThrow(/non-HTTPS/);
  });

  it('rejects a LATEST value that is not a dump name', async () => {
    const { server, base } = await serve({ '/LATEST': '../../etc' });
    servers.push(server);
    const { run } = await setup();
    await expect(run({ baseUrl: base })).rejects.toThrow(/unexpected dump name/);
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
    ).rejects.toThrow();
  });
});

describe('parseSums', () => {
  it('reads sha256sum output and rejects junk', () => {
    const h = 'a'.repeat(64);
    expect(parseSums(`${h} *x.tar.bz2\n`).get('x.tar.bz2')).toBe(h);
    expect(() => parseSums('nope\n')).toThrow(/malformed/);
  });
});
