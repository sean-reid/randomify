import { createLoadClient } from './db.js';
import { withJobLock } from './job-lock.js';
import { exitCodeFor, migrate } from './migrate-schema.js';

/**
 * Apply the corpus, backlog, and cache schema plus the cover-thumb index.
 * Idempotent and serialised: a concurrent run waits up to 30 minutes for the
 * lock. Run it as the database owner before the jobs, and after any release
 * that changes the schema. Exits 3 when only the cover-thumb index failed, and 4 when only the job roles failed.
 *
 * DATABASE_URL  Postgres connection string for the corpus
 *
 * --hand-off-weights  move the weight tables to job_weights and let the API role read them
 *                     there. Without it the handoff never starts, so a scheduled run cannot
 *                     take the tables from an API that still connects as the owner; once it
 *                     has happened every run maintains it.
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const MAX_WAIT_MS = 30 * 60_000;
const LOCK_TIMEOUT_MS = 5_000;

const INDEX_QUERY_TIMEOUT_MS = 2 * 60 * 60_000;

try {
  await withJobLock(
    databaseUrl,
    'migrate',
    async () => {
      const client = createLoadClient(databaseUrl, { lockTimeoutMillis: LOCK_TIMEOUT_MS });
      const indexClient = createLoadClient(databaseUrl, {
        max: 1,
        queryTimeoutMillis: INDEX_QUERY_TIMEOUT_MS,
      });
      try {
        await migrate(client, indexClient, {
          handOffWeights: process.argv.includes('--hand-off-weights'),
        });
        console.log('schema is up to date');
      } finally {
        await Promise.allSettled([client.close(), indexClient.close()]);
      }
    },
    { waitMillis: MAX_WAIT_MS },
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = exitCodeFor(error);
}
