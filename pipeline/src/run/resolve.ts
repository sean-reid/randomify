import { runCli } from './cli.js';
import { pingUrl } from './job-types.js';
import { resolveConfig, runResolve } from './resolve-job.js';

/**
 * Incremental resolve pass for the drain cron. Reads DATABASE_URL, LIMIT
 * (default 1000), CHECKPOINT_SIZE (optional) and HEALTHCHECK_URL, which is
 * pinged after every checkpoint.
 */
await runCli(async () => {
  await runResolve(resolveConfig(process.env, 'LIMIT'), {
    heartbeat: pingUrl(process.env.HEALTHCHECK_URL),
  });
});
