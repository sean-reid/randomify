import { afterEach, describe, expect, it } from 'vitest';
import { startFakeServer, type FakeServer } from '../testing/fake-pg-server.js';
import { createLoadClient, type LoadClient } from './db.js';
import { haltDatabase, resetHalt } from './halt.js';

let server: FakeServer | undefined;
let client: LoadClient | undefined;

afterEach(async () => {
  resetHalt();
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
});

const sent = (): string[] => server!.queries.map((q) => q.sql);

describe('a halted database client', () => {
  it('does not commit a transaction whose lock was lost on its last statement', async () => {
    server = await startFakeServer(() => 'ok');
    client = createLoadClient(server.url);

    await expect(
      client.transaction!(async (tx) => {
        await tx.query('UPDATE swap SET done = true');
        haltDatabase('job lock lost');
      }),
    ).rejects.toThrow('halted');

    expect(sent()).toContain('UPDATE swap SET done = true');
    expect(sent()).not.toContain('COMMIT');
  });

  it('does not begin a transaction after the halt', async () => {
    server = await startFakeServer(() => 'ok');
    client = createLoadClient(server.url);
    haltDatabase('job lock lost');

    await expect(client.transaction!(async () => {})).rejects.toThrow('halted');
    expect(sent()).not.toContain('BEGIN');
  });

  it('refuses a query that was queued behind a busy connection when the halt lands', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql === 'SELECT first' ? { delayMs: 300 } : 'ok',
    );
    client = createLoadClient(server.url, { max: 1 });

    const first = client.query('SELECT first');
    const queued = client.query('SELECT queued');
    const refused = expect(queued).rejects.toThrow('halted');
    setTimeout(() => haltDatabase('job lock lost'), 100);

    await first;
    await refused;
    expect(sent()).toEqual(['SELECT first']);
  });
});
