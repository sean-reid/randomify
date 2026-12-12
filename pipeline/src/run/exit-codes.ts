import { EXIT_LOCK_LOST } from './job-lock.js';

/**
 * Exit codes of the job entrypoint. transient means a retry is expected to
 * work: the lock was lost, the cap or a SIGTERM cut the run short, or a
 * connection failed in a way pg-retry classifies as transient.
 */
export const EXIT_CODES = {
  ok: 0,
  failure: 1,
  usage: 2,
  transient: EXIT_LOCK_LOST,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];
