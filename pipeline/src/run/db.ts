import { Pool, type PoolClient, type QueryConfig, type QueryResult } from 'pg';
import type { SqlClient } from '../corpus/export.js';
import { assertNotHalted } from './halt.js';
import { isConnectionLost, withPgRetry } from './pg-retry.js';

/** A pooled corpus client for the load jobs, plus a close handle. */
export interface LoadClient extends SqlClient {
  close(): Promise<void>;
}

export interface LoadClientOptions {
  /** Fail any statement that waits this many ms for a lock, on every pooled connection. */
  lockTimeoutMillis?: number;
  /** Max pooled connections (default 4). */
  max?: number;
  /**
   * Close idle connections after this many ms (default: pg's own, ~10s), and
   * let the process exit once the pool drains. The pool reopens on the next
   * query.
   */
  idleTimeoutMillis?: number;
  /** Give up on opening a connection after this many ms (default 30s, covers a Neon cold start). */
  connectionTimeoutMillis?: number;
  /** Fail any single statement still waiting for a reply after this many ms (default 20 min). */
  queryTimeoutMillis?: number;
  /** Start TCP keepalive probes after this many ms of socket silence (default 30s). */
  keepAliveInitialDelayMillis?: number;
  /** Give up on a ROLLBACK after this many ms and discard the connection (default 10s). */
  rollbackTimeoutMillis?: number;
  /** Waits before each retry of a statement or connect that failed transiently. */
  retryDelaysMs?: readonly number[];
}

export const DEFAULT_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000];

/** The connection string with lock_timeout appended to its own `options` parameter. */
function withLockTimeout(connectionString: string, lockTimeoutMillis: number): string {
  const url = new URL(connectionString);
  const existing = url.searchParams.get('options');
  url.searchParams.set(
    'options',
    [existing, `-c lock_timeout=${lockTimeoutMillis}`].filter(Boolean).join(' '),
  );
  return url.toString();
}

/**
 * The direct endpoint for a Neon connection string. Jobs bypass the pooler:
 * it runs in transaction mode, which cannot hold a session advisory lock and
 * gains nothing for a handful of connections.
 */
export function directUrl(connectionString: string): string {
  return connectionString.replace('-pooler.', '.');
}

/**
 * Open a pooled Postgres client for a load job. A pool (rather than a single
 * long-lived Client) keeps a multi-hour load resilient: a connection dropped by
 * Neon is replaced on the next query instead of killing the run.
 *
 * Statements outside a transaction are retried on a dropped connection, so
 * every such statement must be safe to repeat: an upsert, an idempotent update,
 * a read, or DDL guarded by IF EXISTS / IF NOT EXISTS. A transaction is never
 * retried, because its body may not be safe to run twice; only acquiring its
 * connection is.
 *
 * `transaction` pins one connection for the whole BEGIN..COMMIT, which a pool
 * requires: routing BEGIN/COMMIT through `pool.query` could land them on
 * different connections and corrupt the transaction.
 */
export function createLoadClient(
  connectionString: string,
  options: LoadClientOptions = {},
): LoadClient {
  const pool = new Pool({
    connectionString:
      options.lockTimeoutMillis != null
        ? withLockTimeout(directUrl(connectionString), options.lockTimeoutMillis)
        : directUrl(connectionString),
    enableChannelBinding: true,
    max: options.max ?? 4,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 30_000,
    query_timeout: options.queryTimeoutMillis ?? 20 * 60_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: options.keepAliveInitialDelayMillis ?? 30_000,
    // allowExitOnIdle lets the process exit cleanly once the pool has drained.
    ...(options.idleTimeoutMillis != null
      ? { idleTimeoutMillis: options.idleTimeoutMillis, allowExitOnIdle: true }
      : {}),
  });
  // An idle pooled connection that drops emits here; without a listener the process crashes.
  pool.on('error', (error) => console.warn(`pg: idle connection dropped: ${error.message}`));

  // pg reads a per-query query_timeout that @types/pg does not declare.
  const rollback: QueryConfig & { query_timeout: number } = {
    text: 'ROLLBACK',
    query_timeout: options.rollbackTimeoutMillis ?? 10_000,
  };

  const retry = {
    delaysMs: options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    onRetry: (error: unknown, attempt: number, delayMs: number) =>
      console.warn(
        `pg: transient error (${error instanceof Error ? error.message : String(error)}); retry ${attempt} in ${delayMs}ms`,
      ),
  };

  // Check the halt once a connection is free, not when the statement is queued behind others.
  async function queryOnPool(sql: string, params?: unknown[]): Promise<QueryResult> {
    assertNotHalted();
    const conn = await pool.connect();
    // A checked-out client has no pool listener; the failed query reports the same error.
    const onError = (): void => {};
    conn.on('error', onError);
    try {
      assertNotHalted();
      const result = await conn.query(sql, params);
      conn.off('error', onError);
      conn.release();
      return result;
    } catch (error) {
      conn.off('error', onError);
      conn.release(error as Error);
      throw error;
    }
  }

  return {
    query: (sql, params) =>
      withPgRetry(() => queryOnPool(sql, params), retry).then((r) => ({ rows: r.rows })),
    async transaction(fn) {
      const conn: PoolClient = await withPgRetry(() => {
        assertNotHalted();
        return pool.connect();
      }, retry);
      // A checked-out client has no pool listener; an unheard socket error would crash the process.
      let lost: Error | undefined;
      const onError = (error: Error) => {
        lost = error;
      };
      conn.on('error', onError);
      let discard: Error | undefined;
      try {
        assertNotHalted();
        await conn.query('BEGIN');
        const tx: SqlClient = {
          query: (sql, params) => {
            assertNotHalted();
            return conn.query(sql, params).then((r) => ({ rows: r.rows }));
          },
        };
        const result = await fn(tx);
        assertNotHalted();
        await conn.query('COMMIT');
        return result;
      } catch (error) {
        if (lost || isConnectionLost(error)) {
          discard = lost ?? (error as Error);
        } else {
          try {
            await conn.query(rollback);
          } catch (rollbackError) {
            discard = rollbackError as Error;
          }
        }
        throw error;
      } finally {
        conn.off('error', onError);
        // Releasing with an error destroys the connection instead of returning it to the pool.
        conn.release(discard ?? lost);
      }
    },
    close: () => pool.end(),
  };
}
