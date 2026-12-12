import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOOL_OID, startFakeServer, type FakeServer } from '../testing/fake-pg-server.js';
import { EXIT_LOCK_LOST, JOB_LOCK_IDS, withJobLock } from './job-lock.js';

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
    expect(server.connections).toBe(1);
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
    await vi.waitFor(() => expect(server!.open).toBe(0));
  });

  it('fails a connect that never succeeds without reporting the lock lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(() => 'ok');
    const url = server.url;
    await server.close();
    server = undefined;
    const onLost = vi.fn();
    const body = vi.fn(async () => {});

    await expect(
      withJobLock(url, 'thumbs', body, { onLost, retryDelaysMs: [10] }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(body).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });

  it('retries a lock connection that drops before the lock is taken', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = await startFakeServer(
      () => locked(true),
      (conn) => (conn === 0 ? 'silent' : 'ok'),
    );
    const body = vi.fn(async () => {});

    await expect(
      withJobLock(server.url, 'thumbs', body, {
        connectionTimeoutMillis: 100,
        retryDelaysMs: [10],
      }),
    ).resolves.toBe(true);
    expect(server.connections).toBe(2);
  });

  it('closes the connection and skips the job when the lock query fails', async () => {
    server = await startFakeServer(() => 'error');
    const onLost = vi.fn();
    const body = vi.fn(async () => {});

    await expect(withJobLock(server.url, 'weights', body, { onLost })).rejects.toThrow(
      'syntax error',
    );
    expect(body).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(server!.open).toBe(0));
    expect(onLost).not.toHaveBeenCalled();
  });

  it('keeps the lock across healthy heartbeats', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql.includes('pg_try_advisory_lock') ? locked(true) : 'ok',
    );
    const onLost = vi.fn();

    await withJobLock(
      server.url,
      'resolve',
      () => vi.waitFor(() => expect(server!.queries.length).toBeGreaterThanOrEqual(4)),
      { onLost, heartbeatMillis: 10 },
    );
    expect(server.queries.slice(1).every((q) => q.sql === 'SELECT 1')).toBe(true);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('finishes promptly when the job ends during an unanswered heartbeat', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql.includes('pg_try_advisory_lock') ? locked(true) : 'hang',
    );
    const onLost = vi.fn();

    const started = Date.now();
    await withJobLock(
      server.url,
      'resolve',
      () => vi.waitFor(() => expect(server!.queries).toHaveLength(2)),
      { onLost, heartbeatMillis: 10, heartbeatTimeoutMillis: 60_000 },
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(onLost).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(server!.open).toBe(0));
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

  it('exits with the lost-lock code by default', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    server = await startFakeServer(() => locked(true));

    await withJobLock(server.url, 'refresh', async () => {
      server!.resetAll();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(EXIT_LOCK_LOST));
    });
    expect(exit).toHaveBeenCalledOnce();
  });

  it('reports a lost lock once and still surfaces the job failing after it', async () => {
    server = await startFakeServer(() => locked(true));
    const onLost = vi.fn();

    await expect(
      withJobLock(
        server.url,
        'refresh',
        async () => {
          server!.resetAll();
          await vi.waitFor(() => expect(onLost).toHaveBeenCalled());
          throw new Error('boom');
        },
        { onLost },
      ),
    ).rejects.toThrow('boom');
    expect(onLost).toHaveBeenCalledOnce();
  });

  it('keeps the lock when the job blocks the event loop past the heartbeat timeout', async () => {
    server = await startFakeServer((_conn, sql) =>
      sql.includes('pg_try_advisory_lock') ? locked(true) : { delayMs: 30 },
    );
    const onLost = vi.fn();

    await withJobLock(
      server.url,
      'refresh',
      async () => {
        await vi.waitFor(() => expect(server!.queries).toHaveLength(2), { interval: 1 });
        const until = Date.now() + 300;
        while (Date.now() < until) {
          // A CPU-bound step that holds the event loop, like the refresh extract.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      },
      { onLost, heartbeatMillis: 20, heartbeatTimeoutMillis: 100 },
    );
    expect(onLost).not.toHaveBeenCalled();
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

  describe('waiting for a held lock', () => {
    function lockOwnedByFirstSession() {
      const state: { owner: number | undefined; polls: number } = { owner: undefined, polls: 0 };
      const reply = (conn: number, sql: string) => {
        if (!sql.includes('pg_try_advisory_lock')) return 'ok' as const;
        if (state.owner === undefined || state.owner === conn) {
          state.owner = conn;
          return locked(true);
        }
        state.polls++;
        return locked(false);
      };
      return { state, reply };
    }

    it('runs a second holder after the first finishes, never together', async () => {
      const { state, reply } = lockOwnedByFirstSession();
      server = await startFakeServer(reply);
      const events: string[] = [];

      const first = withJobLock(server.url, 'migrate', async () => {
        events.push('first start');
        await vi.waitFor(() => expect(state.polls).toBeGreaterThanOrEqual(2));
        events.push('first end');
      }).then(() => {
        state.owner = undefined;
      });
      await vi.waitFor(() => expect(state.owner).toBeDefined());
      const second = withJobLock(
        server.url,
        'migrate',
        async () => {
          events.push('second start');
        },
        { waitMillis: 5_000, pollMillis: 10 },
      );

      await expect(second).resolves.toBe(true);
      await first;
      expect(events).toEqual(['first start', 'first end', 'second start']);
    });

    it('throws without running the body when the wait runs out', async () => {
      const { state, reply } = lockOwnedByFirstSession();
      server = await startFakeServer(reply);
      state.owner = 99;
      const body = vi.fn(async () => {});

      await expect(
        withJobLock(server.url, 'migrate', body, { waitMillis: 50, pollMillis: 10 }),
      ).rejects.toThrow('still locked');
      expect(body).not.toHaveBeenCalled();
      expect(state.polls).toBeGreaterThan(1);
      await vi.waitFor(() => expect(server!.open).toBe(0));
    });
  });
});
