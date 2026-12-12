import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOOL_OID, startFakeServer, type FakeServer } from '../testing/fake-pg-server.js';
import { JOB_LOCK_IDS, withJobLock } from './job-lock.js';

const locked = (value: boolean) => ({ column: 'locked', value: value ? 't' : 'f', oid: BOOL_OID });

let server: FakeServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

describe('withJobLock', () => {
  it('runs the job while holding its lock and closes the lock connection after', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql.includes('pg_try_advisory_lock') ? locked(true) : 'ok',
    );
    const body = vi.fn(async () => {});

    await expect(withJobLock(server.url, 'weights', body)).resolves.toBe(true);
    expect(body).toHaveBeenCalledOnce();
    expect(server.queries[0]?.sql).toMatch(
      new RegExp(`pg_try_advisory_lock\\(\\d+, ${JOB_LOCK_IDS.weights}\\)`),
    );
    await vi.waitFor(() => expect(server!.open).toBe(0));
  });

  it('skips the job when another run holds the lock', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(() => locked(false));
    const body = vi.fn(async () => {});

    await expect(withJobLock(server.url, 'resolve', body)).resolves.toBe(false);
    expect(body).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('another run holds the job lock'));
  });

  it('releases the lock when the job fails', async () => {
    server = await startFakeServer(() => locked(true));

    await expect(
      withJobLock(server.url, 'thumbs', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await vi.waitFor(() => expect(server!.open).toBe(0));
  });

  it('reports a lock connection that resets mid-run', async () => {
    server = await startFakeServer(() => locked(true));
    const onLost = vi.fn();

    await withJobLock(
      server.url,
      'refresh',
      async () => {
        server!.resetAll();
        await vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce());
      },
      { onLost },
    );
    expect(onLost).toHaveBeenCalledOnce();
  });

  it('reports a lock connection that stops answering mid-run', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql.includes('pg_try_advisory_lock') ? locked(true) : 'hang',
    );
    const onLost = vi.fn();

    await withJobLock(
      server.url,
      'resolve',
      () => vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce(), { timeout: 2_000 }),
      { onLost, heartbeatMillis: 50, heartbeatTimeoutMillis: 100 },
    );
    expect(onLost.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('does not report the lock lost when the run closes it on purpose', async () => {
    server = await startFakeServer(() => locked(true));
    const onLost = vi.fn();

    await withJobLock(server.url, 'weights', async () => {}, { onLost, heartbeatMillis: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onLost).not.toHaveBeenCalled();
  });
});
