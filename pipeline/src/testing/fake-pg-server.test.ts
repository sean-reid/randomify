import { Client } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeServer, type FakeServer } from './fake-pg-server.js';

let server: FakeServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function timed(sql: string, params?: unknown[]): Promise<number> {
  const client = new Client({ connectionString: server!.url });
  await client.connect();
  const began = Date.now();
  await client.query(sql, params);
  const elapsed = Date.now() - began;
  await client.end();
  return elapsed;
}

describe('fake postgres server', () => {
  it('delays a reply over the simple protocol', async () => {
    server = await startFakeServer(() => ({ delayMs: 300 }));
    expect(await timed('SELECT 1')).toBeGreaterThanOrEqual(280);
  });

  it('delays a reply over the extended protocol', async () => {
    server = await startFakeServer(() => ({ delayMs: 300 }));
    expect(await timed('SELECT $1::int', [1])).toBeGreaterThanOrEqual(280);
  });
});
