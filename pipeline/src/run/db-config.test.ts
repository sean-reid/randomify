import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => ({ pool: [] as unknown[], client: [] as unknown[] }));

vi.mock('pg', () => {
  class Pool {
    constructor(config: unknown) {
      created.pool.push(config);
    }
    on() {}
  }
  class Client {
    constructor(config: unknown) {
      created.client.push(config);
    }
    on() {}
    connect() {
      return Promise.resolve();
    }
    query() {
      return Promise.resolve({ rows: [{ locked: false }] });
    }
    end() {
      return Promise.resolve();
    }
  }
  return { Pool, Client, default: { Pool, Client } };
});

const { createLoadClient } = await import('./db.js');
const { withJobLock } = await import('./job-lock.js');

const pooled = 'postgresql://u:p@ep-x-123-pooler.us-west-2.aws.neon.tech/db?sslmode=require';
const direct = {
  connectionString: 'postgresql://u:p@ep-x-123.us-west-2.aws.neon.tech/db?sslmode=require',
  enableChannelBinding: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  created.pool.length = 0;
  created.client.length = 0;
});

describe('job connections', () => {
  it('open the load pool on the direct endpoint with channel binding', () => {
    createLoadClient(pooled);
    expect(created.pool).toEqual([expect.objectContaining(direct)]);
  });

  it('open the lock connection on the direct endpoint with channel binding', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withJobLock(pooled, 'weights', async () => {});
    expect(created.client).toEqual([expect.objectContaining(direct)]);
  });
});
