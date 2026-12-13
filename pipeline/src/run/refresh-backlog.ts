import { dirname, join } from 'node:path';
import { extractMusicBrainz } from '../ingest/musicbrainz.js';
import { populateBacklog } from './backlog.js';
import { createLoadClient } from './db.js';
import { withJobLock } from './job-lock.js';

export interface RefreshBacklogOptions {
  /** Directory of extracted mbdump tables. */
  dumpDir: string;
  databaseUrl: string;
  /** Cap on candidates; dev and staging keep the corpus tiny with this. */
  candidateLimit?: number | undefined;
  /** DuckDB memory_limit for the extract query. */
  memoryLimit?: string | undefined;
}

export interface RefreshBacklogResult {
  candidates: number;
  cap: number | null;
}

/** DuckDB's spill directory: beside the extracted tables, so it goes when the scratch does. */
export function spillDirectory(dumpDir: string): string {
  return join(dirname(dumpDir), 'duckdb-tmp');
}

/** DuckDB's database file, beside the extracted tables for the same reason. */
export function databaseFile(dumpDir: string): string {
  return join(dirname(dumpDir), 'musicbrainz.duckdb');
}

/** Rebuild the candidate backlog from an extracted dump. The caller holds the refresh lock. */
export async function rebuildBacklog(opts: RefreshBacklogOptions): Promise<RefreshBacklogResult> {
  const client = createLoadClient(opts.databaseUrl);
  try {
    const recordings = await extractMusicBrainz(opts.dumpDir, opts.candidateLimit, {
      tempDirectory: spillDirectory(opts.dumpDir),
      databasePath: databaseFile(opts.dumpDir),
      memoryLimit: opts.memoryLimit,
    });
    await populateBacklog(client, recordings);
    return { candidates: recordings.length, cap: opts.candidateLimit ?? null };
  } finally {
    await client.close();
  }
}

/** rebuildBacklog under the refresh lock; null when another run holds it. */
export async function refreshBacklog(
  opts: RefreshBacklogOptions,
): Promise<RefreshBacklogResult | null> {
  let result: RefreshBacklogResult | null = null;
  await withJobLock(opts.databaseUrl, 'refresh', async () => {
    result = await rebuildBacklog(opts);
  });
  return result;
}
