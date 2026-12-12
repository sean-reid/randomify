import { Client } from 'pg';
import { DEFAULT_RETRY_DELAYS_MS, directUrl } from './db.js';
import { withPgRetry } from './pg-retry.js';

/** First half of every job lock key, so these locks never collide with another app's. */
const LOCK_NAMESPACE = 0x52_4e_44; // "RND"

/** Second half of the lock key per job. Never reuse or renumber one. */
export const JOB_LOCK_IDS = {
  refresh: 1,
  resolve: 2,
  weights: 3,
  thumbs: 4,
  migrate: 5,
} as const;

export type JobName = keyof typeof JOB_LOCK_IDS;

/** Exit code for a run that stopped because it could no longer prove it holds its lock. */
export const EXIT_LOCK_LOST = 75;

export interface JobLockOptions {
  /** Wait up to this many ms for a held lock instead of skipping, then throw (default: do not wait). */
  waitMillis?: number;
  /** Gap between attempts while waiting (default 5s). */
  pollMillis?: number;
  /** Give up on opening the lock connection after this many ms (default 30s). */
  connectionTimeoutMillis?: number;
  /** Waits before each retry of a lock connection that failed to open. */
  retryDelaysMs?: readonly number[];
  /** Check the lock connection is alive this often (default 30s). */
  heartbeatMillis?: number;
  /** Treat the lock as lost when a heartbeat is past this many ms unanswered on two ticks in a row (default 15s). */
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

/** Open the lock connection, retrying a transient failure such as a Neon cold start. */
function connectLockClient(connectionString: string, options: JobLockOptions): Promise<Client> {
  return withPgRetry(
    async () => {
      const client = new Client({
        connectionString: directUrl(connectionString),
        enableChannelBinding: true,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? 30_000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 30_000,
      });
      // Until the lock is held, a failure surfaces as a rejected connect or query instead.
      client.on('error', () => {});
      try {
        await client.connect();
        return client;
      } catch (error) {
        await client.end().catch(() => {});
        throw error;
      }
    },
    {
      delaysMs: options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
      onRetry: (error, attempt, delayMs) =>
        console.warn(
          `lock: connect failed (${error instanceof Error ? error.message : String(error)}); retry ${attempt} in ${delayMs}ms`,
        ),
    },
  );
}

/** Try for the lock, polling until `waitMillis` runs out when waiting is enabled. */
async function acquire(client: Client, job: JobName, options: JobLockOptions): Promise<boolean> {
  const deadline = Date.now() + (options.waitMillis ?? 0);
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(${LOCK_NAMESPACE}, ${JOB_LOCK_IDS[job]}) AS locked`,
    );
    if (rows[0]?.locked === true) return true;
    if (options.waitMillis === undefined) return false;
    if (Date.now() >= deadline) {
      throw new Error(`${job}: still locked by another run after ${options.waitMillis}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMillis ?? 5_000));
  }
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
  const client = await connectLockClient(connectionString, options);
  const onLost = options.onLost ?? exitOnLost(job);
  let done = false;
  let lost = false;
  const lose = (error: Error) => {
    if (done || lost) return;
    lost = true;
    onLost(error);
  };

  let heartbeat: NodeJS.Timeout | undefined;
  try {
    if (!(await acquire(client, job, options))) {
      console.warn(`${job}: another run holds the job lock; skipping`);
      return false;
    }
    client.on('error', lose);
    client.on('end', () => lose(new Error('lock connection closed')));

    const timeoutMs = options.heartbeatTimeoutMillis ?? 15_000;
    const fail = (error: Error) => {
      lose(error);
      client.end().catch(() => {});
    };
    let pingSentAt: number | undefined;
    let overdue = false;
    heartbeat = setInterval(() => {
      if (pingSentAt === undefined) {
        pingSentAt = Date.now();
        client.query('SELECT 1').then(() => {
          pingSentAt = undefined;
          overdue = false;
        }, fail);
        return;
      }
      if (Date.now() - pingSentAt < timeoutMs) return;
      // A tick right after a long synchronous step runs before pending I/O, so give a waiting reply one more tick.
      if (!overdue) {
        overdue = true;
        return;
      }
      fail(new Error('lock connection stopped answering'));
    }, options.heartbeatMillis ?? 30_000);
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
