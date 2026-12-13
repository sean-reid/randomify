import { runCli } from './cli.js';
import { runWeights, weightsConfig } from './weights-job.js';

/** Weight-rebuild CLI. Reads DATABASE_URL. */
await runCli(async () => {
  await runWeights(weightsConfig(process.env));
});
