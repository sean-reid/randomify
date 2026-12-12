import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { SCHEMA_VERSION } from '../corpus/schema-version.js';
import {
  BodyTooLargeError,
  MAX_JSON_BYTES,
  createBinaryFetch,
  politeFetch,
  rateLimitedFetch,
} from './http.js';
import { deezerIsrcStrategy } from './platforms/deezer.js';

interface Probe {
  url: string;
  written: () => number;
  closedEarly: Promise<boolean>;
}

const servers: Server[] = [];
const sockets = new Set<{ destroy(): void }>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/**
 * Raw HTTP server that streams `total` body bytes in 1 KB chunks every 5 ms and
 * sends `declared` as Content-Length (which can understate the body).
 */
async function serve(opts: {
  total: number;
  contentType: string;
  declared?: number;
}): Promise<Probe> {
  let written = 0;
  let finish!: (early: boolean) => void;
  const closedEarly = new Promise<boolean>((resolve) => (finish = resolve));
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('data', () => {
      const length = opts.declared ?? opts.total;
      socket.write(
        `HTTP/1.1 200 OK\r\ncontent-type: ${opts.contentType}\r\ncontent-length: ${length}\r\nconnection: close\r\n\r\n`,
      );
      const timer = setInterval(() => {
        if (written >= opts.total) {
          clearInterval(timer);
          socket.end();
          return;
        }
        const n = Math.min(1024, opts.total - written);
        written += n;
        socket.write(Buffer.alloc(n, 0x61));
      }, 5);
      socket.on('close', () => {
        clearInterval(timer);
        finish(written < opts.total);
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, written: () => written, closedEarly };
}

/** node:http server that streams `total` bytes with transfer-encoding: chunked and no Content-Length. */
async function serveChunked(opts: {
  total: number;
  contentType: string;
  body?: string;
  status?: number;
}): Promise<Probe> {
  const payload = opts.body == null ? null : Buffer.from(opts.body);
  const total = payload?.length ?? opts.total;
  let written = 0;
  let finish!: (early: boolean) => void;
  const closedEarly = new Promise<boolean>((resolve) => (finish = resolve));
  const server = createHttpServer((req, res) => {
    sockets.add(req.socket);
    res.writeHead(opts.status ?? 200, {
      'content-type': opts.contentType,
      'transfer-encoding': 'chunked',
    });
    const timer = setInterval(() => {
      if (written >= total) {
        clearInterval(timer);
        res.end();
        return;
      }
      const n = Math.min(1024, total - written);
      written += n;
      res.write(payload ? payload.subarray(written - n, written) : Buffer.alloc(n, 0x61));
    }, 5);
    res.on('error', () => undefined);
    res.on('close', () => {
      clearInterval(timer);
      finish(written < total);
    });
  });
  servers.push(server as unknown as Server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, written: () => written, closedEarly };
}

describe('createBinaryFetch', () => {
  it('rejects a declared Content-Length over the cap before reading the body', async () => {
    const probe = await serve({ total: 200_000, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    await expect(res.bytes()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(probe.written()).toBeLessThan(40_000);
  });

  it('aborts a slow chunked body with no Content-Length once it passes the cap', async () => {
    const probe = await serveChunked({ total: 200_000, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    await expect(res.bytes()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(await probe.closedEarly).toBe(true);
    expect(probe.written()).toBeLessThan(40_000);
  });

  it('returns a body under the cap', async () => {
    const probe = await serve({ total: 2000, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    expect((await res.bytes()).length).toBe(2000);
  });

  it('reads only the declared length when Content-Length understates the body', async () => {
    const probe = await serve({ total: 200_000, declared: 100, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    expect((await res.bytes()).length).toBe(100);
  });

  it('accepts a chunked body of exactly maxBytes', async () => {
    const probe = await serveChunked({ total: 4096, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    expect((await res.bytes()).length).toBe(4096);
  });

  it('rejects a chunked body of maxBytes + 1', async () => {
    const probe = await serveChunked({ total: 4097, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    await expect(res.bytes()).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe('politeFetch', () => {
  it('parses a small JSON body', async () => {
    const probe = await serveChunked({
      total: 0,
      contentType: 'application/json',
      body: '{"a":1}',
    });
    const res = await politeFetch(probe.url);
    expect(await res.json()).toEqual({ a: 1 });
  });

  it('accepts a chunked JSON body of exactly MAX_JSON_BYTES', async () => {
    const body = JSON.stringify('a'.repeat(MAX_JSON_BYTES - 2));
    const probe = await serveChunked({ total: 0, contentType: 'application/json', body });
    const res = await politeFetch(probe.url);
    expect(await res.json()).toBe('a'.repeat(MAX_JSON_BYTES - 2));
  });

  it('rejects a chunked JSON body of MAX_JSON_BYTES + 1', async () => {
    const body = JSON.stringify('a'.repeat(MAX_JSON_BYTES - 1));
    const probe = await serveChunked({ total: 0, contentType: 'application/json', body });
    const res = await politeFetch(probe.url);
    await expect(res.json()).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('aborts a slow chunked JSON body once it passes the cap', async () => {
    const probe = await serveChunked({
      total: MAX_JSON_BYTES * 8,
      contentType: 'application/json',
    });
    const res = await politeFetch(probe.url);
    await expect(res.json()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(await probe.closedEarly).toBe(true);
    expect(probe.written()).toBeLessThan(MAX_JSON_BYTES * 2);
  });

  it('rejects a declared JSON Content-Length over the cap', async () => {
    const probe = await serve({ total: MAX_JSON_BYTES * 8, contentType: 'application/json' });
    const res = await politeFetch(probe.url);
    await expect(res.json()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(probe.written()).toBeLessThan(MAX_JSON_BYTES * 2);
  });

  it('releases the socket of a non-ok response through discard', async () => {
    const probe = await serveChunked({
      total: 10_000_000,
      contentType: 'application/json',
      status: 429,
    });
    const res = await politeFetch(probe.url);
    await res.discard?.();
    expect(await probe.closedEarly).toBe(true);
  });
});

describe('discarding non-ok JSON responses', () => {
  it('closes the socket of a 404 from the deezer client before the body finishes', async () => {
    const probe = await serveChunked({
      total: 10_000_000,
      contentType: 'application/json',
      status: 404,
    });
    const strategy = deezerIsrcStrategy(() => politeFetch(probe.url));
    await expect(strategy.run({ isrc: 'USRC17607839' } as never)).rejects.toThrow(
      'deezer responded 404',
    );
    expect(await probe.closedEarly).toBe(true);
  });

  it('discards a slow 429 before rateLimitedFetch retries and returns the 200', async () => {
    let requests = 0;
    let slowWritten = 0;
    let finishFirst!: (early: boolean) => void;
    const firstClosedEarly = new Promise<boolean>((resolve) => (finishFirst = resolve));
    const server = createHttpServer((req, res) => {
      sockets.add(req.socket);
      requests += 1;
      if (requests > 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(429, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      const timer = setInterval(() => {
        slowWritten += 1024;
        res.write(Buffer.alloc(1024, 0x61));
      }, 5);
      res.on('error', () => undefined);
      res.on('close', () => {
        clearInterval(timer);
        finishFirst(slowWritten < 5_000_000);
      });
    });
    servers.push(server as unknown as Server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/`;

    const res = await rateLimitedFetch(politeFetch, { minIntervalMs: 1, max429Retries: 1 })(url);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(requests).toBe(2);
    expect(await firstClosedEarly).toBe(true);
    expect(slowWritten).toBeLessThan(100_000);
  });
});

describe('fillCoverThumbs against a real server', () => {
  const COVER = 'https://e-cdns-images.dzcdn.net/images/cover/abc123/1000x1000-000000-80-0-0.jpg';

  async function run(contentType: string, total: number) {
    const probe = await serve({ total, contentType });
    const writes: unknown[][] = [];
    let served = false;
    const client = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes('to_regclass(t)')) return Promise.resolve({ rows: [] });
        if (sql.includes("to_regclass('")) return Promise.resolve({ rows: [{ present: true }] });
        if (sql.includes('FROM schema_version')) {
          return Promise.resolve({ rows: [{ version: SCHEMA_VERSION }] });
        }
        if (sql.includes('SELECT id')) {
          const rows = served ? [] : [{ id: 'r1', cover_art_url: COVER }];
          served = true;
          return Promise.resolve({ rows });
        }
        writes.push(params ?? []);
        return Promise.resolve({ rows: [] });
      },
    };
    const summary = await fillCoverThumbs(client as never, {
      fetch: () => createBinaryFetch(4096)(probe.url),
    });
    return { summary, writes, probe };
  }

  it('stores a small image', async () => {
    const { summary, writes } = await run('image/webp', 100);
    expect(summary.filled).toBe(1);
    expect((writes[0]![1] as string[])[0]).not.toBe('');
  });

  it('marks an oversized body empty without deferring it', async () => {
    const { summary, probe } = await run('image/webp', 200_000);
    expect(summary.marked).toBe(1);
    expect(summary.deferred).toBe(0);
    expect(probe.written()).toBeLessThan(40_000);
  });

  it.each(['image/svg+xml', 'IMAGE/SVG+XML; charset=utf-8', 'image/svg+xml;charset=utf-8'])(
    'rejects %s',
    async (type) => {
      const { summary } = await run(type, 100);
      expect(summary.marked).toBe(1);
      expect(summary.filled).toBe(0);
    },
  );
});
