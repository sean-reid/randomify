import { runCli } from './cli.js';
import { runWeights, weightsConfig } from './weights-job.js';

/** Daily weight-rebuild cron entry. Reads DATABASE_URL. */
await runCli(async () => {
  await runWeights(weightsConfig(process.env));
});
