import { optionalIntEnv } from './env.js';
import { runRefresh } from './refresh.js';

const USAGE = 'usage: refresh <scratchDir> [--dump <yyyymmdd-hhmmss>]';

/**
 * Download, verify, extract and load the MusicBrainz dump in one process.
 *
 * DATABASE_URL         Postgres connection string for the corpus
 * MB_CANDIDATE_LIMIT   optional cap on candidates
 */
const args = process.argv.slice(2);
let dump: string | undefined;
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dump') {
    dump = args[++i];
    if (!dump || dump.startsWith('--')) {
      console.error(`--dump needs a value\n${USAGE}`);
      process.exit(1);
    }
  } else positional.push(args[i]!);
}
const [scratchDir] = positional;
const databaseUrl = process.env.DATABASE_URL;
if (!scratchDir || positional.length > 1 || !databaseUrl) {
  console.error(`${USAGE}\nDATABASE_URL is required`);
  process.exit(1);
}

const controller = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => controller.abort(new Error(`received ${sig}`)));
}

try {
  const result = await runRefresh({
    databaseUrl,
    scratchDir,
    candidateLimit: optionalIntEnv(process.env, 'MB_CANDIDATE_LIMIT'),
    dump,
    signal: controller.signal,
  });
  if (result) console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(`refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
