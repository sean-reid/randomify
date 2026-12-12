import { createLoadClient } from './db.js';
import { withJobLock } from './job-lock.js';
import { rebuildWeights } from './rebuild-weights.js';

/**
 * Daily weight-rebuild cron entry: recompute the prefix-sum weight index from
 * the current streamable corpus.
 *
 * DATABASE_URL  Postgres connection string for the corpus
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

await withJobLock(databaseUrl, 'weights', async () => {
  const client = createLoadClient(databaseUrl);
  try {
    const summary = await rebuildWeights(client);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await client.close();
  }
});
