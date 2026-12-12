import { MAX_THUMB_BYTES, fillCoverThumbs } from '../corpus/cover-thumbs.js';
import { createBinaryFetch, rateLimitedFetch } from '../resolvers/http.js';
import { createLoadClient } from './db.js';
import { intEnv, optionalIntEnv, requireEnv, type Env } from './env.js';
import { withJobLock } from './job-lock.js';
import type { JobResult, JobRuntime } from './job-types.js';

export interface ThumbsJobConfig {
  databaseUrl: string;
  minIntervalMs: number;
  limit?: number;
  batchSize?: number;
  /** Stop after the batch that crosses this budget, which still counts as done. */
  maxMs?: number;
}

/** DATABASE_URL, LIMIT, BATCH_SIZE (optional) and MIN_INTERVAL_MS (default 100). */
export function thumbsConfig(env: Env): ThumbsJobConfig {
  const limit = optionalIntEnv(env, 'LIMIT');
  const batchSize = optionalIntEnv(env, 'BATCH_SIZE');
  return {
    databaseUrl: requireEnv(env, 'DATABASE_URL'),
    minIntervalMs: intEnv(env, 'MIN_INTERVAL_MS', 100),
    ...(limit != null ? { limit } : {}),
    ...(batchSize != null ? { batchSize } : {}),
  };
}

/**
 * Store a tiny base64 WebP for every recording that has a cover URL and no
 * thumb yet. Resumable. Returns stopped when the signal fired or the CDN pushed
 * back and the run quit early.
 */
export async function runThumbs(
  config: ThumbsJobConfig,
  runtime: JobRuntime = {},
): Promise<JobResult> {
  let result: JobResult = 'done';
  const held = await withJobLock(
    config.databaseUrl,
    'thumbs',
    async () => {
      const client = createLoadClient(config.databaseUrl);
      try {
        const summary = await fillCoverThumbs(client, {
          fetch: rateLimitedFetch(createBinaryFetch(MAX_THUMB_BYTES), {
            minIntervalMs: config.minIntervalMs,
            ...(runtime.signal ? { signal: runtime.signal } : {}),
          }),
          ...(config.maxMs != null ? { maxMs: config.maxMs } : {}),
          ...(runtime.heartbeat ? { onBatch: runtime.heartbeat } : {}),
          ...(runtime.signal ? { signal: runtime.signal } : {}),
          ...(config.limit != null ? { limit: config.limit } : {}),
          ...(config.batchSize != null ? { batchSize: config.batchSize } : {}),
        });
        console.log(JSON.stringify(summary, null, 2));
        if (summary.aborted || summary.stopped) result = 'stopped';
      } finally {
        await client.close();
      }
    },
    runtime.onLost ? { onLost: runtime.onLost } : {},
  );
  return held ? result : 'skipped';
}
