import { ConfigError, optionalIntEnv, requireEnv, type Env } from './env.js';
import type { JobResult, JobRuntime } from './job-types.js';
import { runRefresh, type RunRefreshOptions } from './refresh.js';
import { dumpCache, s3Store } from './table-cache.js';

export type RefreshJobConfig = Pick<
  RunRefreshOptions,
  'databaseUrl' | 'scratchDir' | 'candidateLimit' | 'dump' | 'memoryLimit'
> & {
  /** S3 bucket holding extracted tables between runs; no cache when unset. */
  cacheBucket?: string | undefined;
};

/** Working directory under the task's scratch volume; the mount point itself cannot be removed. */
export const DEFAULT_SCRATCH_DIR = '/scratch/refresh';

/**
 * DATABASE_URL, SCRATCH_DIR, MB_CANDIDATE_LIMIT, MB_DUMP, DUCKDB_MEMORY_LIMIT
 * and DUMP_CACHE_BUCKET (all but the first optional).
 */
export function refreshConfig(env: Env): RefreshJobConfig {
  return {
    databaseUrl: requireEnv(env, 'DATABASE_URL'),
    scratchDir: env.SCRATCH_DIR || DEFAULT_SCRATCH_DIR,
    candidateLimit: optionalIntEnv(env, 'MB_CANDIDATE_LIMIT'),
    dump: env.MB_DUMP || undefined,
    cacheBucket: env.DUMP_CACHE_BUCKET || undefined,
    memoryLimit: memoryLimitEnv(env),
  };
}

function memoryLimitEnv(env: Env): string | undefined {
  const raw = env.DUCKDB_MEMORY_LIMIT;
  if (!raw) return undefined;
  if (!/^[1-9]\d*(MB|GB)$/.test(raw)) {
    throw new ConfigError(`invalid DUCKDB_MEMORY_LIMIT: ${JSON.stringify(raw)} (want e.g. 3276MB)`);
  }
  return raw;
}

/** Download, verify and extract the latest dump, then rebuild the backlog from it. */
export async function runRefreshJob(
  config: RefreshJobConfig,
  runtime: JobRuntime = {},
): Promise<JobResult> {
  try {
    const { cacheBucket, ...options } = config;
    const result = await runRefresh({
      ...options,
      ...(cacheBucket ? { cache: dumpCache(s3Store(cacheBucket)) } : {}),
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
