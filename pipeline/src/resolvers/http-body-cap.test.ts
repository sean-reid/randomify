import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { BodyTooLargeError, MAX_JSON_BYTES, createBinaryFetch, politeFetch } from './http.js';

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

describe('createBinaryFetch', () => {
  it('aborts a slow oversized body long before the server finishes', async () => {
    const probe = await serve({ total: 200_000, contentType: 'image/webp' });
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

  it('catches a Content-Length that understates the body', async () => {
    const probe = await serve({ total: 200_000, declared: 100, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    const outcome = await res.bytes().then(
      (b) => b.length,
      (e: unknown) => e,
    );
    // the client may stop at the declared length (100) or at the cap; it must never read the full body
    if (typeof outcome === 'number') expect(outcome).toBeLessThanOrEqual(4096);
    else expect(outcome).toBeInstanceOf(BodyTooLargeError);
    expect(probe.written()).toBeLessThan(40_000);
  });

  it('rejects a declared Content-Length over the cap before reading the body', async () => {
    const probe = await serve({ total: 200_000, contentType: 'image/webp' });
    const res = await createBinaryFetch(4096)(probe.url);
    await expect(res.bytes()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(probe.written()).toBeLessThan(40_000);
  });
});

describe('politeFetch', () => {
  it('parses a JSON body under the cap', async () => {
    const probe = await serve({ total: 0, contentType: 'application/json', declared: 0 });
    const res = await politeFetch(probe.url);
    await expect(res.json()).rejects.toThrow(SyntaxError);
  });

  it('aborts a JSON body that passes the cap', async () => {
    const probe = await serve({ total: MAX_JSON_BYTES * 8, contentType: 'application/json' });
    const res = await politeFetch(probe.url);
    await expect(res.json()).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(await probe.closedEarly).toBe(true);
    expect(probe.written()).toBeLessThan(MAX_JSON_BYTES * 2);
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
