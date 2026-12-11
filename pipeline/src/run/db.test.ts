import { Socket, createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLoadClient, type LoadClient } from './db.js';

type Reply = 'ok' | 'drop' | 'reset' | 'hang' | 'error';

interface FakeServer {
  url: string;
  connections: number;
  /** Simple-protocol statements received, tagged with the connection index. */
  queries: { conn: number; sql: string }[];
  /** Send a TCP reset on every open connection. */
  resetAll(): void;
  close(): Promise<void>;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'ascii');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const authOk = message('R', Buffer.from([0, 0, 0, 0]));
const readyForQuery = message('Z', Buffer.from('I'));
const commandComplete = message('C', Buffer.from('SELECT 0\0'));
const syntaxError = message(
  'E',
  Buffer.from('SERROR\0C42601\0Msyntax error at or near "SELEC"\0\0', 'ascii'),
);

/**
 * A Postgres wire-protocol server just complete enough for node-postgres to
 * connect and run simple-protocol statements, answering each one as `reply`
 * says: succeed, close the socket, reset it, never answer, or return a syntax
 * error.
 */
async function startFakeServer(
  reply: (conn: number, sql: string) => Reply,
  onConnect: (conn: number) => 'ok' | 'silent' = () => 'ok',
): Promise<FakeServer> {
  const sockets = new Set<Socket>();
  const state: FakeServer = {
    url: '',
    connections: 0,
    queries: [],
    resetAll: () => {
      for (const s of sockets) s.resetAndDestroy();
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((socket) => {
    const conn = state.connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const silent = onConnect(conn) === 'silent';
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const len = buffer.readInt32BE(0);
          if (buffer.length < len) return;
          buffer = buffer.subarray(len);
          started = true;
          if (!silent) socket.write(Buffer.concat([authOk, readyForQuery]));
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]!);
        const len = buffer.readInt32BE(1);
        if (buffer.length < len + 1) return;
        const body = buffer.subarray(5, len + 1);
        buffer = buffer.subarray(len + 1);
        if (type === 'X') {
          socket.end();
          return;
        }
        if (type !== 'Q') continue;
        const sql = body.subarray(0, body.length - 1).toString();
        state.queries.push({ conn, sql });
        const action = reply(conn, sql);
        if (action === 'drop') {
          socket.destroy();
          return;
        }
        if (action === 'reset') {
          socket.resetAndDestroy();
          return;
        }
        if (action === 'hang') continue;
        socket.write(
          Buffer.concat([action === 'error' ? syntaxError : commandComplete, readyForQuery]),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `postgres://user:pass@127.0.0.1:${port}/db`;
  return state;
}

const fast = {
  connectionTimeoutMillis: 500,
  queryTimeoutMillis: 500,
  retryDelaysMs: [10, 10],
};

let server: FakeServer | undefined;
let client: LoadClient | undefined;

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  vi.restoreAllMocks();
});

describe('createLoadClient', () => {
  it('retries a statement on a fresh connection after the first one drops', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer((conn) => (conn === 0 ? 'drop' : 'ok'));
    client = createLoadClient(server.url, fast);

    await expect(client.query('SELECT 1')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('gives up once the retries run out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(() => 'drop');
    client = createLoadClient(server.url, fast);

    await expect(client.query('SELECT 1')).rejects.toThrow('Connection terminated unexpectedly');
    expect(server.connections).toBe(3);
  });

  it('fails a connect that never completes instead of waiting on it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(
      () => 'ok',
      () => 'silent',
    );
    client = createLoadClient(server.url, { ...fast, retryDelaysMs: [] });

    const started = Date.now();
    await expect(client.query('SELECT 1')).rejects.toThrow(/timeout/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('fails a statement that never gets a reply, without retrying it', async () => {
    server = await startFakeServer(() => 'hang');
    client = createLoadClient(server.url, fast);

    await expect(client.query('SELECT pg_sleep(3600)')).rejects.toThrow('Query read timeout');
    expect(server.queries).toHaveLength(1);
  });

  it('does not retry a statement the server rejected', async () => {
    server = await startFakeServer(() => 'error');
    client = createLoadClient(server.url, fast);

    await expect(client.query('SELEC 1')).rejects.toThrow('syntax error');
    expect(server.queries).toHaveLength(1);
  });

  it('rejects a transaction whose connection drops, and the next statement reconnects', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer((conn, sql) => (conn === 0 && sql !== 'BEGIN' ? 'drop' : 'ok'));
    client = createLoadClient(server.url, fast);

    const tx = client.transaction!(async (t) => {
      await t.query('SELECT 1');
    });
    await expect(tx).rejects.toThrow();
    expect(server.queries.filter((q) => q.sql === 'ROLLBACK')).toHaveLength(0);

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('abandons a transaction whose statement times out without waiting on a rollback', async () => {
    server = await startFakeServer((_conn, sql) => (sql === 'SELECT 1' ? 'hang' : 'ok'));
    client = createLoadClient(server.url, fast);

    const started = Date.now();
    const tx = client.transaction!(async (t) => {
      await t.query('SELECT 1');
    });
    await expect(tx).rejects.toThrow('Query read timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(server.queries.filter((q) => q.sql === 'ROLLBACK')).toHaveLength(0);

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('gives up on a rollback that never completes and discards the connection', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql === 'SELEC 1' ? 'error' : sql === 'ROLLBACK' ? 'hang' : 'ok',
    );
    client = createLoadClient(server.url, {
      ...fast,
      queryTimeoutMillis: 60_000,
      rollbackTimeoutMillis: 200,
    });

    const started = Date.now();
    const tx = client.transaction!(async (t) => {
      await t.query('SELEC 1');
    });
    await expect(tx).rejects.toThrow('syntax error');
    expect(Date.now() - started).toBeLessThan(5_000);

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('rolls back a transaction that failed on bad SQL and keeps the connection', async () => {
    server = await startFakeServer((_conn, sql) => (sql === 'SELEC 1' ? 'error' : 'ok'));
    client = createLoadClient(server.url, fast);

    const tx = client.transaction!(async (t) => {
      await t.query('SELEC 1');
    });
    await expect(tx).rejects.toThrow('syntax error');
    expect(server.queries.map((q) => q.sql)).toEqual(['BEGIN', 'SELEC 1', 'ROLLBACK']);

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(1);
  });

  it('survives a connection reset inside a transaction and discards that connection', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer((conn, sql) => (conn === 0 && sql !== 'BEGIN' ? 'reset' : 'ok'));
    client = createLoadClient(server.url, fast);

    const tx = client.transaction!(async (t) => {
      await t.query('SELECT 1');
    });
    await expect(tx).rejects.toThrow();
    expect(server.queries.filter((q) => q.sql === 'ROLLBACK')).toHaveLength(0);

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('survives an idle pooled connection being reset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(() => 'ok');
    client = createLoadClient(server.url, fast);

    await client.query('SELECT 1');
    server.resetAll();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('idle connection dropped')),
    );

    await expect(client.query('SELECT 2')).resolves.toEqual({ rows: [] });
    expect(server.connections).toBe(2);
  });

  it('turns on TCP keepalive for its connections', async () => {
    const keepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');
    server = await startFakeServer(() => 'ok');
    client = createLoadClient(server.url, { ...fast, keepAliveInitialDelayMillis: 12_000 });

    await client.query('SELECT 1');
    expect(keepAlive).toHaveBeenCalledWith(true, 12_000);
  });

  it('commits a transaction on one connection', async () => {
    server = await startFakeServer(() => 'ok');
    client = createLoadClient(server.url, fast);

    await client.transaction!(async (t) => {
      await t.query('SELECT 1');
      await t.query('SELECT 2');
    });
    expect(server.queries).toEqual([
      { conn: 0, sql: 'BEGIN' },
      { conn: 0, sql: 'SELECT 1' },
      { conn: 0, sql: 'SELECT 2' },
      { conn: 0, sql: 'COMMIT' },
    ]);
  });
});
