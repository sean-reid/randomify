import { runCli } from './cli.js';
import { intEnv } from './env.js';
import { pingUrl } from './job-types.js';
import { runThumbs, thumbsConfig } from './thumbs-job.js';

/**
 * Cover-thumb fill cron entry. Exits 2 when the CDN pushed back and the run
 * stopped early. Reads DATABASE_URL, LIMIT, BATCH_SIZE, MIN_INTERVAL_MS,
 * MAX_MINUTES (stop after the batch that crosses this budget, default 55) and
 * HEALTHCHECK_URL, which is pinged after every batch.
 */
await runCli(async () => {
  const config = thumbsConfig(process.env);
  config.maxMs = intEnv(process.env, 'MAX_MINUTES', 55) * 60_000;
  const result = await runThumbs(config, { heartbeat: pingUrl(process.env.HEALTHCHECK_URL) });
  if (result === 'stopped') process.exitCode = 2;
});
