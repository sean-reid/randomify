import { optionalIntEnv } from './env.js';
import { refreshBacklog } from './refresh-backlog.js';

/**
 * Refresh the candidate backlog from an extracted MusicBrainz dump.
 *
 * MB_DUMP_DIR          directory of extracted mbdump tables
 * DATABASE_URL         Postgres connection string for the corpus
 * MB_CANDIDATE_LIMIT   optional cap on candidates (dev/staging set ~1000 to keep
 *                      the corpus tiny; prod leaves it unset for the full set)
 */
const dumpDir = process.env.MB_DUMP_DIR;
const databaseUrl = process.env.DATABASE_URL;
if (!dumpDir || !databaseUrl) {
  console.error('MB_DUMP_DIR and DATABASE_URL are required');
  process.exit(1);
}

const result = await refreshBacklog({
  dumpDir,
  databaseUrl,
  candidateLimit: optionalIntEnv(process.env, 'MB_CANDIDATE_LIMIT'),
});
if (result) console.log(JSON.stringify(result, null, 2));
