import { mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { extractDump } from './extract-dump.js';
import { fetchDump, resolveDump, type FetchDumpOptions } from './fetch-dump.js';
import { withJobLock } from './job-lock.js';
import { progressMeter } from './progress.js';
import type { DumpCache } from './table-cache.js';
import {
  rebuildBacklog,
  type RefreshBacklogOptions,
  type RefreshBacklogResult,
} from './refresh-backlog.js';

const CORE_ARCHIVE = 'mbdump.tar.bz2';
const DERIVED_ARCHIVE = 'mbdump-derived.tar.bz2';

/** Entity tables from the core dump; genre is a core entity, not a derived one. */
export const CORE_TABLES = [
  'recording',
  'isrc',
  'artist',
  'artist_credit_name',
  'track',
  'medium',
  'release',
  'release_group',
  'area',
  'language',
  'genre',
  'l_recording_url',
  'l_release_url',
  'url',
] as const;

/** Year and tag votes, from the derived dump. */
export const DERIVED_TABLES = ['release_group_meta', 'tag', 'release_group_tag'] as const;

export interface RunRefreshOptions {
  databaseUrl: string;
  /** Absolute path of the working directory; it is emptied before the run and removed after. */
  scratchDir: string;
  /** Cap on candidates; unset for the full catalog. */
  candidateLimit?: number | undefined;
  /** Dump directory name (yyyymmdd-hhmmss); the latest dump when omitted. */
  dump?: string | undefined;
  /** Stops the run between steps and inside the archive decode loop. */
  signal?: AbortSignal | undefined;
  /** Called when the job lock is lost. Defaults to exiting the process. */
  onLost?: ((error: Error) => void) | undefined;
  /** Rebuilds the backlog from the extracted tables; tests replace it. */
  rebuild?: ((opts: RefreshBacklogOptions) => Promise<RefreshBacklogResult>) | undefined;
  /** DuckDB memory_limit for the backlog rebuild. */
  memoryLimit?: string | undefined;
  /** Extracted tables shared between runs of the same dump. */
  cache?: DumpCache | undefined;
  /** Network overrides for the dump download (test servers). */
  fetch?: Partial<Omit<FetchDumpOptions, 'outDir' | 'archives' | 'dump' | 'signal'>> | undefined;
}

export interface RunRefreshResult extends RefreshBacklogResult {
  dump: string;
}

/** An absolute path at least two levels deep, so a mount point or top-level directory is never removed. */
function checkScratch(dir: string): string {
  const path = resolve(dir);
  const depth = path.slice(parse(path).root.length).split(sep).filter(Boolean).length;
  if (!isAbsolute(dir) || depth < 2) throw new Error(`bad scratch dir: ${dir}`);
  return path;
}

/**
 * Download and verify the latest MusicBrainz dump, extract the tables the
 * backlog needs, and rebuild the backlog, all under the refresh lock.
 * Resolves null when another run holds the lock. The scratch directory is
 * removed on every exit.
 */
export async function runRefresh(opts: RunRefreshOptions): Promise<RunRefreshResult | null> {
  const scratch = checkScratch(opts.scratchDir);
  const { signal } = opts;
  let result: RunRefreshResult | null = null;

  await withJobLock(
    opts.databaseUrl,
    'refresh',
    async () => {
      try {
        await rm(scratch, { recursive: true, force: true });
        await mkdir(scratch, { recursive: true, mode: 0o700 });
        signal?.throwIfAborted();

        const dump = await resolveDump({
          ...opts.fetch,
          ...(opts.dump ? { dump: opts.dump } : {}),
        });
        console.log(`dump ${dump}`);
        const dumpDir = join(scratch, 'mbdump');
        const tables = [...CORE_TABLES, ...DERIVED_TABLES];
        const cached = (await opts.cache?.restore(dump, tables, dumpDir, signal)) ?? false;
        if (cached) console.log(`tables for ${dump} restored from the cache`);
        else await fetchAndExtract(opts, scratch, dump);

        signal?.throwIfAborted();
        const stopSaving = new AbortController();
        const saveSignal = signal
          ? AbortSignal.any([signal, stopSaving.signal])
          : stopSaving.signal;
        const saving =
          opts.cache && !cached
            ? opts.cache.save(dump, tables, dumpDir, saveSignal).then(
                () => console.log(`tables for ${dump} saved to the cache`),
                (error: unknown) =>
                  console.warn(
                    `could not cache ${dump}: ${error instanceof Error ? error.message : String(error)}`,
                  ),
              )
            : undefined;
        let backlog;
        try {
          backlog = await (opts.rebuild ?? rebuildBacklog)({
            dumpDir,
            databaseUrl: opts.databaseUrl,
            candidateLimit: opts.candidateLimit,
            memoryLimit: opts.memoryLimit,
          });
        } catch (error) {
          stopSaving.abort(error);
          throw error;
        } finally {
          await saving;
        }
        result = { dump, ...backlog };
      } finally {
        await removeQuietly(scratch, { recursive: true });
      }
    },
    opts.onLost ? { onLost: opts.onLost } : {},
  );
  return result;
}

/** Streams both archives from the mirror into the extractor; the checksum gates them once each ends. */
async function fetchAndExtract(
  opts: RunRefreshOptions,
  scratch: string,
  dump: string,
): Promise<void> {
  const required: Record<string, readonly string[]> = {
    [CORE_ARCHIVE]: CORE_TABLES,
    [DERIVED_ARCHIVE]: DERIVED_TABLES,
  };
  const { signal } = opts;
  await fetchDump({
    ...opts.fetch,
    outDir: scratch,
    archives: [CORE_ARCHIVE, DERIVED_ARCHIVE],
    dump,
    ...(signal ? { signal } : {}),
    onDownload: (name, total) =>
      progressMeter({ label: `download ${name}`, ...(total ? { total } : {}) }),
    consume: async (name, body) => {
      await extractDump({
        archive: body,
        outDir: scratch,
        required: required[name]!,
        ...(signal ? { signal } : {}),
      });
    },
  });
}

/** Cleanup that logs its own failure, so it cannot replace the error that ended the run. */
async function removeQuietly(path: string, opts: { recursive?: boolean } = {}): Promise<void> {
  try {
    await rm(path, { force: true, ...opts });
  } catch (error) {
    console.warn(
      `could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
