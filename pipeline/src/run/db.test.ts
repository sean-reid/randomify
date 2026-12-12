import { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startFakeServer, type FakeServer } from '../testing/fake-pg-server.js';
import { createLoadClient, directUrl, type LoadClient } from './db.js';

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

describe('lockTimeoutMillis', () => {
  it('reaches the server as a startup option', async () => {
    server = await startFakeServer(() => 'ok');
    const client = createLoadClient(server.url, { lockTimeoutMillis: 5_000 });
    await client.query('SELECT 1');
    await client.close();
    expect(server.startups[0]?.options).toBe('-c lock_timeout=5000');
  });

  it('is appended to options already in the connection string', async () => {
    server = await startFakeServer(() => 'ok');
    const url = `${server.url}?options=${encodeURIComponent('-c statement_timeout=9000')}`;
    const client = createLoadClient(url, { lockTimeoutMillis: 5_000 });
    await client.query('SELECT 1');
    await client.close();
    expect(server.startups[0]?.options).toBe('-c statement_timeout=9000 -c lock_timeout=5000');
  });

  it('sends no options when unset', async () => {
    server = await startFakeServer(() => 'ok');
    const client = createLoadClient(server.url);
    await client.query('SELECT 1');
    await client.close();
    expect(server.startups[0]?.options).toBeUndefined();
  });
});

describe('directUrl', () => {
  it('points a Neon pooler string at the direct endpoint', () => {
    expect(
      directUrl('postgresql://u:p@ep-x-123-pooler.us-west-2.aws.neon.tech/db?sslmode=require'),
    ).toBe('postgresql://u:p@ep-x-123.us-west-2.aws.neon.tech/db?sslmode=require');
  });

  it('leaves a direct string alone', () => {
    const url = 'postgresql://u:p@ep-x-123.us-west-2.aws.neon.tech/db';
    expect(directUrl(url)).toBe(url);
  });
});
