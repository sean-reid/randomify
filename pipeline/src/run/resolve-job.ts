import { createLoadClient } from './db.js';
import { intEnv, optionalIntEnv, requireEnv, type Env } from './env.js';
import { withJobLock } from './job-lock.js';
import type { JobResult, JobRuntime } from './job-types.js';
import { PostgresResolutionCache } from './postgres-cache.js';
import { resolveBacklog } from './resolve-backlog.js';

export interface ResolveJobConfig {
  databaseUrl: string;
  limit: number;
  checkpointSize?: number;
}

/** DATABASE_URL, the recording count in `limitVar` (default 1000), and CHECKPOINT_SIZE (optional). */
export function resolveConfig(env: Env, limitVar: string): ResolveJobConfig {
  const checkpointSize = optionalIntEnv(env, 'CHECKPOINT_SIZE');
  return {
    databaseUrl: requireEnv(env, 'DATABASE_URL'),
    limit: intEnv(env, limitVar, 1000),
    ...(checkpointSize != null ? { checkpointSize } : {}),
  };
}

/**
 * Incremental resolve pass: resolve a chunk of unresolved backlog recordings
 * and upsert them into the serving corpus. Resumable across runs, and a no-op
 * (one cheap query) once the backlog is fully drained.
 */
export async function runResolve(
  config: ResolveJobConfig,
  runtime: JobRuntime = {},
): Promise<JobResult> {
  let result: JobResult = 'done';
  const held = await withJobLock(
    config.databaseUrl,
    'resolve',
    async () => {
      // Each checkpoint's long Deezer phase does no DB work, so the pool drops idle
      // connections quickly and reopens one on the next write.
      const client = createLoadClient(config.databaseUrl, { idleTimeoutMillis: 1_000 });
      try {
        const cache = new PostgresResolutionCache(client);

        const summary = await resolveBacklog(client, {
          limit: config.limit,
          cache,
          ...(runtime.heartbeat ? { onCheckpoint: runtime.heartbeat } : {}),
          ...(runtime.signal ? { signal: runtime.signal } : {}),
          ...(config.checkpointSize != null ? { checkpointSize: config.checkpointSize } : {}),
        });
        console.log(JSON.stringify(summary, null, 2));
        if (summary.stopped) result = 'stopped';
      } finally {
        await client.close();
      }
    },
    runtime.onLost ? { onLost: runtime.onLost } : {},
  );
  return held ? result : 'skipped';
}
