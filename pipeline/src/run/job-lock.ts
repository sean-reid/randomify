import { Client, type QueryConfig } from 'pg';
import { directUrl } from './db.js';

/** First half of every job lock key, so these locks never collide with another app's. */
const LOCK_NAMESPACE = 0x52_4e_44; // "RND"

/** Second half of the lock key per job. Never reuse or renumber one. */
export const JOB_LOCK_IDS = {
  refresh: 1,
  resolve: 2,
  weights: 3,
  thumbs: 4,
} as const;

export type JobName = keyof typeof JOB_LOCK_IDS;

/** Exit code for a run that stopped because it could no longer prove it holds its lock. */
export const EXIT_LOCK_LOST = 75;

export interface JobLockOptions {
  /** Give up on opening the lock connection after this many ms (default 30s). */
  connectionTimeoutMillis?: number;
  /** Check the lock connection is alive this often (default 60s). */
  heartbeatMillis?: number;
  /** Fail a heartbeat that gets no reply within this many ms (default 15s). */
  heartbeatTimeoutMillis?: number;
  /** Called once if the lock connection dies mid-run. Defaults to exiting the process. */
  onLost?: (error: Error) => void;
}

function exitOnLost(job: JobName) {
  return (error: Error) => {
    console.error(`${job}: lost the job lock (${error.message}); stopping`);
    process.exit(EXIT_LOCK_LOST);
  };
}

/**
 * Run `body` only while holding this job's Postgres advisory lock, so two runs
 * of one job never overlap, even from different hosts. Returns false without
 * running `body` when another run holds the lock.
 *
 * The lock lives on its own direct connection for the whole run. Postgres
 * releases it the moment that connection dies, so a dead connection means
 * another run may start: `onLost` fires and, by default, the process exits.
 */
export async function withJobLock(
  connectionString: string,
  job: JobName,
  body: () => Promise<void>,
  options: JobLockOptions = {},
): Promise<boolean> {
  const client = new Client({
    connectionString: directUrl(connectionString),
    enableChannelBinding: true,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
  });
  const onLost = options.onLost ?? exitOnLost(job);
  let done = false;
  let lost = false;
  const lose = (error: Error) => {
    if (done || lost) return;
    lost = true;
    onLost(error);
  };
  client.on('error', lose);
  client.on('end', () => lose(new Error('lock connection closed')));

  await client.connect();
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(${LOCK_NAMESPACE}, ${JOB_LOCK_IDS[job]}) AS locked`,
    );
    if (rows[0]?.locked !== true) {
      console.warn(`${job}: another run holds the job lock; skipping`);
      return false;
    }

    // pg reads a per-query query_timeout that @types/pg does not declare.
    const ping: QueryConfig & { query_timeout: number } = {
      text: 'SELECT 1',
      query_timeout: options.heartbeatTimeoutMillis ?? 15_000,
    };
    heartbeat = setInterval(() => {
      client.query(ping).catch((error: Error) => {
        lose(error);
        client.end().catch(() => {});
      });
    }, options.heartbeatMillis ?? 60_000);
    heartbeat.unref();

    await body();
    return true;
  } finally {
    clearInterval(heartbeat);
    done = true;
    // Closing the session releases the lock; no explicit unlock is needed.
    await client.end().catch(() => {});
  }
}
