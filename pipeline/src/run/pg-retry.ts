/** Socket-level error codes that mean the connection dropped, not that the SQL was wrong. */
const TRANSIENT_NODE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/**
 * SQLSTATEs for a lost connection, a server restart, or a compute not yet
 * accepting connections. 08P01 (protocol violation) is left out: it repeats.
 */
const TRANSIENT_SQLSTATES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

const TRANSIENT_MESSAGES = [
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'timeout expired',
  'timeout exceeded when trying to connect',
];

const QUERY_TIMEOUT_MESSAGE = 'Query read timeout';

/**
 * True when a fresh connection may well succeed where this one failed: the
 * socket dropped, the server restarted, or a cold compute refused the connect.
 * A client-side query timeout is excluded, since re-running a statement that
 * already ran past its cap would most likely hit it again.
 */
export function isTransientPgError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (TRANSIENT_NODE_CODES.has(code) || TRANSIENT_SQLSTATES.has(code)) return true;
  }
  return TRANSIENT_MESSAGES.some((m) => error.message.includes(m));
}

/** True when the connection that raised this error can no longer be trusted for more queries. */
export function isConnectionLost(error: unknown): boolean {
  return (
    isTransientPgError(error) || (error instanceof Error && error.message === QUERY_TIMEOUT_MESSAGE)
  );
}

export interface RetryOptions {
  /** Wait before each retry; its length is the number of retries. */
  delaysMs: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run `fn`, retrying after each delay while it fails with a transient pg error. */
export async function withPgRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const delay = options.delaysMs[attempt];
      if (delay == null || !isTransientPgError(error)) throw error;
      options.onRetry?.(error, attempt + 1, delay);
      await sleep(delay);
    }
  }
}
