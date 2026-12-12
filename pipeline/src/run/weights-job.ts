import { createLoadClient } from './db.js';
import { requireEnv, type Env } from './env.js';
import { withJobLock } from './job-lock.js';
import type { JobResult, JobRuntime } from './job-types.js';
import { rebuildWeights } from './rebuild-weights.js';

export interface WeightsJobConfig {
  databaseUrl: string;
}

export function weightsConfig(env: Env): WeightsJobConfig {
  return { databaseUrl: requireEnv(env, 'DATABASE_URL') };
}

/**
 * Recompute the prefix-sum weight index from the current streamable corpus.
 * The rebuild is one scratch-schema transaction plus a swap, so it has no
 * checkpoint to stop at: an abort before it starts skips it, and one during it
 * waits for it to finish.
 */
export async function runWeights(
  config: WeightsJobConfig,
  runtime: JobRuntime = {},
): Promise<JobResult> {
  let result: JobResult = 'done';
  const held = await withJobLock(
    config.databaseUrl,
    'weights',
    async () => {
      if (runtime.signal?.aborted) {
        result = 'stopped';
        return;
      }
      const client = createLoadClient(config.databaseUrl);
      try {
        const summary = await rebuildWeights(client);
        console.log(JSON.stringify(summary, null, 2));
      } finally {
        await client.close();
      }
    },
    runtime.onLost ? { onLost: runtime.onLost } : {},
  );
  return held ? result : 'skipped';
}
