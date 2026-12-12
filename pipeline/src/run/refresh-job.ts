import { optionalIntEnv, requireEnv, type Env } from './env.js';
import type { JobResult, JobRuntime } from './job-types.js';
import { runRefresh, type RunRefreshOptions } from './refresh.js';

export type RefreshJobConfig = Pick<
  RunRefreshOptions,
  'databaseUrl' | 'scratchDir' | 'candidateLimit' | 'dump'
>;

/** Working directory under the task's scratch volume; the mount point itself cannot be removed. */
export const DEFAULT_SCRATCH_DIR = '/scratch/refresh';

/** DATABASE_URL, SCRATCH_DIR, MB_CANDIDATE_LIMIT and MB_DUMP (all but the first optional). */
export function refreshConfig(env: Env): RefreshJobConfig {
  return {
    databaseUrl: requireEnv(env, 'DATABASE_URL'),
    scratchDir: env.SCRATCH_DIR || DEFAULT_SCRATCH_DIR,
    candidateLimit: optionalIntEnv(env, 'MB_CANDIDATE_LIMIT'),
    dump: env.MB_DUMP || undefined,
  };
}

/** Download, verify and extract the latest dump, then rebuild the backlog from it. */
export async function runRefreshJob(
  config: RefreshJobConfig,
  runtime: JobRuntime = {},
): Promise<JobResult> {
  try {
    const result = await runRefresh({
      ...config,
      signal: runtime.signal,
      onLost: runtime.onLost,
    });
    if (!result) return 'skipped';
    console.log(JSON.stringify(result, null, 2));
    return 'done';
  } catch (error) {
    if (runtime.signal?.aborted && isAbort(error, runtime.signal)) return 'stopped';
    throw error;
  }
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return error === signal.reason || (error instanceof Error && error.name === 'AbortError');
}
