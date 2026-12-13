import { mkdir, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { extractDump } from './extract-dump.js';
import { fetchDump, type FetchDumpOptions } from './fetch-dump.js';
import { withJobLock } from './job-lock.js';
import { progressMeter, type ProgressMeter } from './progress.js';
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

        const fetchOne = (archive: string, dump?: string, onDump?: (name: string) => void) =>
          fetchDump({
            ...opts.fetch,
            outDir: scratch,
            archives: [archive],
            ...(dump ? { dump } : {}),
            ...(signal ? { signal } : {}),
            ...(onDump ? { onDump } : {}),
            onDownload: (name, total) =>
              progressMeter({ label: `download ${name}`, ...(total ? { total } : {}) }),
          });

        const core = await fetchOne(CORE_ARCHIVE, opts.dump, (name) => console.log(`dump ${name}`));
        await extractAndDrop(core.files[CORE_ARCHIVE]!, scratch, CORE_TABLES, signal);

        const derived = await fetchOne(DERIVED_ARCHIVE, core.dump);
        await extractAndDrop(derived.files[DERIVED_ARCHIVE]!, scratch, DERIVED_TABLES, signal);

        signal?.throwIfAborted();
        const backlog = await (opts.rebuild ?? rebuildBacklog)({
          dumpDir: join(scratch, 'mbdump'),
          databaseUrl: opts.databaseUrl,
          candidateLimit: opts.candidateLimit,
        });
        result = { dump: core.dump, ...backlog };
      } finally {
        await removeQuietly(scratch, { recursive: true });
      }
    },
    opts.onLost ? { onLost: opts.onLost } : {},
  );
  return result;
}

async function extractAndDrop(
  archive: string,
  outDir: string,
  required: readonly string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  let progress: ProgressMeter | undefined;
  try {
    progress = progressMeter({
      label: `extract ${basename(archive)}`,
      total: (await stat(archive)).size,
    });
    await extractDump({ archive, outDir, required, progress, ...(signal ? { signal } : {}) });
  } finally {
    progress?.stop();
    await removeQuietly(archive);
  }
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
