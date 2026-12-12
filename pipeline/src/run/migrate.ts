import { createLoadClient } from './db.js';
import { migrate } from './migrate-schema.js';

/**
 * Apply the corpus, backlog, and cache schema plus the cover-thumb index.
 * Idempotent; run it as the table owner before the jobs, and after any release
 * that changes the schema.
 *
 * DATABASE_URL  Postgres connection string for the corpus
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const client = createLoadClient(databaseUrl);
try {
  await migrate(client);
  console.log('schema is up to date');
} finally {
  await client.close();
}
