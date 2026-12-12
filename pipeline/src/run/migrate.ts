import { createLoadClient } from './db.js';
import { withJobLock } from './job-lock.js';
import { migrate } from './migrate-schema.js';

/**
 * Apply the corpus, backlog, and cache schema plus the cover-thumb index.
 * Idempotent and serialised: a concurrent run waits up to 30 minutes for the
 * lock. Run it as the table owner before the jobs, and after any release
 * that changes the schema.
 *
 * DATABASE_URL  Postgres connection string for the corpus
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const MAX_WAIT_MS = 30 * 60_000;
const LOCK_TIMEOUT_MS = 5_000;

await withJobLock(
  databaseUrl,
  'migrate',
  async () => {
    const client = createLoadClient(databaseUrl, { lockTimeoutMillis: LOCK_TIMEOUT_MS });
    const indexClient = createLoadClient(databaseUrl, { max: 1 });
    try {
      await migrate(client, indexClient);
      console.log('schema is up to date');
    } finally {
      await client.close();
      await indexClient.close();
    }
  },
  { waitMillis: MAX_WAIT_MS },
);
