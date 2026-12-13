import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bzip2, tarBytes, type Member } from '../testing/dump-archive.js';
import { BOOL_OID, startFakeServer, type FakeServer } from '../testing/fake-pg-server.js';
import type { Readable } from 'node:stream';
import { dirStore } from '../testing/dir-store.js';
import { makeKeys, serveSignedDump, type Keys, type SignedDump } from '../testing/signed-dump.js';
import { dumpCache } from './table-cache.js';
import { DEFAULT_SCRATCH_DIR, refreshConfig, runRefreshJob } from './refresh-job.js';
import { CORE_TABLES, DERIVED_TABLES, runRefresh } from './refresh.js';

const DUMP = '20260101-000000';
const locked = (value: boolean) => ({ column: 'locked', value: value ? 't' : 'f', oid: BOOL_OID });
const members = (tables: readonly string[]): Member[] =>
  tables.map((name) => ({ name: `mbdump/${name}`, data: `${name}\trow\n` }));

let keys: Keys;
let pg: FakeServer | undefined;
let dump: SignedDump | undefined;
let scratch: string;
let parent: string;

beforeAll(async () => {
  keys = await makeKeys();
});

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), 'refresh-'));
  scratch = join(parent, 'scratch');
});

afterEach(async () => {
  await pg?.close();
  await new Promise((resolve) => {
    dump?.server.close(resolve);
    dump?.server.closeAllConnections();
    if (!dump) resolve(undefined);
  });
  pg = undefined;
  dump = undefined;
  await rm(parent, { recursive: true, force: true });
});

async function start(
  core: readonly string[],
  lock = true,
  derived: readonly string[] = DERIVED_TABLES,
) {
  pg = await startFakeServer((_conn, sql) =>
    sql.includes('pg_try_advisory_lock') ? locked(lock) : 'ok',
  );
  dump = await serveSignedDump(
    DUMP,
    {
      'mbdump.tar.bz2': bzip2(await tarBytes(members(core))),
      'mbdump-derived.tar.bz2': bzip2(await tarBytes(members(derived))),
    },
    keys,
  );
  return {
    databaseUrl: pg.url,
    scratchDir: scratch,
    fetch: {
      baseUrl: dump.base,
      allowHttpBase: true,
      publicKey: keys.armoredKey,
      fingerprint: keys.fingerprint,
    },
  };
}

const archiveRequests = () => dump!.requests.filter((r) => r.endsWith('.tar.bz2'));

describe('runRefresh', () => {
  it('extracts both archives into one mbdump directory and rebuilds from it', async () => {
    const opts = await start(CORE_TABLES);
    let seen: string[] = [];
    const result = await runRefresh({
      ...opts,
      candidateLimit: 5,
      rebuild: async ({ dumpDir, candidateLimit }) => {
        seen = (await readdir(dumpDir)).sort();
        return { candidates: 3, cap: candidateLimit ?? null };
      },
    });
    expect(result).toEqual({ dump: DUMP, candidates: 3, cap: 5 });
    expect(seen).toEqual([...CORE_TABLES, ...DERIVED_TABLES].sort());
    expect(archiveRequests()).toEqual([
      `/${DUMP}/mbdump.tar.bz2`,
      `/${DUMP}/mbdump-derived.tar.bz2`,
    ]);
    expect(dump!.requests.filter((r) => r === '/LATEST')).toHaveLength(1);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('hands the DuckDB memory limit to the rebuild', async () => {
    const opts = await start(CORE_TABLES);
    let seen: string | undefined;
    await runRefresh({
      ...opts,
      memoryLimit: '3276MB',
      rebuild: async ({ memoryLimit }) => {
        seen = memoryLimit;
        return { candidates: 0, cap: null };
      },
    });
    expect(seen).toBe('3276MB');
  });

  it('logs a final download line for each archive', async () => {
    const opts = await start(CORE_TABLES);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runRefresh({ ...opts, rebuild: async () => ({ candidates: 0, cap: null }) });
      const lines = log.mock.calls.map(([line]) => String(line));
      for (const step of ['download']) {
        for (const archive of ['mbdump.tar.bz2', 'mbdump-derived.tar.bz2']) {
          expect(
            lines.some((l) => l.startsWith(`${step} ${archive}: `) && l.includes('(100%)')),
          ).toBe(true);
        }
      }
    } finally {
      log.mockRestore();
    }
  });

  it('saves the tables on a miss and restores them on the next run without fetching archives', async () => {
    const opts = await start(CORE_TABLES);
    const bucket = dirStore(join(scratch, '..', 'bucket'));
    const cache = dumpCache(bucket.store);
    const seen: string[][] = [];
    const rebuild = async ({ dumpDir }: { dumpDir: string }) => {
      seen.push((await readdir(dumpDir)).sort());
      return { candidates: 1, cap: null };
    };
    await runRefresh({ ...opts, cache, rebuild });
    expect(bucket.puts.at(-1)).toBe(`${DUMP}/manifest.json`);
    const fetched = archiveRequests().length;

    await runRefresh({ ...opts, cache, rebuild });
    expect(archiveRequests()).toHaveLength(fetched);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]).toEqual([...CORE_TABLES, ...DERIVED_TABLES].sort());
    await expect(stat(scratch)).rejects.toThrow();
    await rm(join(scratch, '..', 'bucket'), { recursive: true, force: true });
  });

  it('caches nothing when an archive fails its checksum', async () => {
    const opts = await start(CORE_TABLES);
    const bucket = dirStore(join(scratch, '..', 'bucket'));
    dump!.replace(
      'mbdump-derived.tar.bz2',
      bzip2(await tarBytes([...members(DERIVED_TABLES), { name: 'mbdump/extra', data: 'x\n' }])),
    );
    await expect(runRefresh({ ...opts, cache: dumpCache(bucket.store) })).rejects.toThrow(
      /sha256 mismatch/,
    );
    expect(bucket.puts).toEqual([]);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('finishes the run when saving to the cache fails', async () => {
    const opts = await start(CORE_TABLES);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await runRefresh({
        ...opts,
        cache: dumpCache(
          { get: async () => null, put: async () => Promise.reject(new Error('denied')) },
          () => {},
        ),
        rebuild: async () => ({ candidates: 2, cap: null }),
      });
      expect(result).toEqual({ dump: DUMP, candidates: 2, cap: null });
      expect(warn.mock.calls.flat().join()).toMatch(/could not cache .*denied/);
    } finally {
      warn.mockRestore();
    }
  });

  it('stops saving and removes the scratch when the rebuild fails', async () => {
    const opts = await start(CORE_TABLES);
    let aborted = false;
    const put = (_key: string, body: Readable, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        body.resume();
        signal?.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        runRefresh({
          ...opts,
          cache: dumpCache({ get: async () => null, put }, () => {}),
          rebuild: async () => {
            throw new Error('rebuild broke');
          },
        }),
      ).rejects.toThrow(/rebuild broke/);
    } finally {
      warn.mockRestore();
    }
    expect(aborted).toBe(true);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('does nothing when another run holds the lock', async () => {
    const opts = await start(CORE_TABLES, false);
    await expect(runRefresh(opts)).resolves.toBeNull();
    expect(dump!.requests).toEqual([]);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('fails and removes the scratch when a core table is missing', async () => {
    const opts = await start(CORE_TABLES.filter((t) => t !== 'recording'));
    await expect(runRefresh(opts)).rejects.toThrow(/missing recording/);
    expect(archiveRequests()).toEqual([`/${DUMP}/mbdump.tar.bz2`]);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('fails and removes the scratch when a derived table is missing', async () => {
    const opts = await start(
      CORE_TABLES,
      true,
      DERIVED_TABLES.filter((t) => t !== 'tag'),
    );
    await expect(runRefresh(opts)).rejects.toThrow(/missing tag/);
    expect(archiveRequests()).toEqual([
      `/${DUMP}/mbdump.tar.bz2`,
      `/${DUMP}/mbdump-derived.tar.bz2`,
    ]);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('stops before downloading when the signal is already aborted', async () => {
    const opts = await start(CORE_TABLES);
    await expect(runRefresh({ ...opts, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(archiveRequests()).toEqual([]);
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('empties a leftover scratch directory before starting', async () => {
    const opts = await start(CORE_TABLES.filter((t) => t !== 'recording'));
    await mkdir(join(scratch, 'mbdump'), { recursive: true });
    await writeFile(join(scratch, 'mbdump/artist'), 'stale');
    await expect(runRefresh(opts)).rejects.toThrow(/missing recording/);
    expect(await readdir(parent)).toEqual([]);
  });

  it('refuses a relative or root scratch directory', async () => {
    const opts = await start(CORE_TABLES);
    await expect(runRefresh({ ...opts, scratchDir: 'relative/dir' })).rejects.toThrow(
      /bad scratch/,
    );
    await expect(runRefresh({ ...opts, scratchDir: '/' })).rejects.toThrow(/bad scratch/);
    await expect(runRefresh({ ...opts, scratchDir: '/scratch' })).rejects.toThrow(/bad scratch/);
  });
});

describe('runRefreshJob', () => {
  it('reports skipped when another run holds the lock', async () => {
    const opts = await start(CORE_TABLES, false);
    await expect(runRefreshJob(opts)).resolves.toBe('skipped');
  });

  it('reports stopped when the runtime aborts it', async () => {
    const opts = await start(CORE_TABLES);
    await expect(runRefreshJob(opts, { signal: AbortSignal.abort() })).resolves.toBe('stopped');
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('reports done with the rebuilt backlog', async () => {
    const opts = await start(CORE_TABLES);
    const config = { ...opts, rebuild: async () => ({ candidates: 1, cap: null }) };
    await expect(runRefreshJob(config)).resolves.toBe('done');
  });

  it('rethrows a real failure that lands after a stop was asked for', async () => {
    const opts = await start(CORE_TABLES);
    const controller = new AbortController();
    const config = {
      ...opts,
      rebuild: async (): Promise<never> => {
        controller.abort();
        throw new Error('boom');
      },
    };
    await expect(runRefreshJob(config, { signal: controller.signal })).rejects.toThrow('boom');
  });

  it('rethrows a failure it was not asked to stop for', async () => {
    const opts = await start(CORE_TABLES.filter((t) => t !== 'recording'));
    await expect(runRefreshJob(opts)).rejects.toThrow(/missing recording/);
  });
});

describe('refreshConfig', () => {
  it('defaults the scratch directory under the scratch volume', () => {
    expect(refreshConfig({ DATABASE_URL: 'postgres://x' })).toEqual({
      databaseUrl: 'postgres://x',
      scratchDir: DEFAULT_SCRATCH_DIR,
      candidateLimit: undefined,
      dump: undefined,
    });
  });

  it('reads the cap, the dump and the scratch directory', () => {
    expect(
      refreshConfig({
        DATABASE_URL: 'postgres://x',
        SCRATCH_DIR: '/tmp/r',
        MB_CANDIDATE_LIMIT: '1000',
        MB_DUMP: DUMP,
      }),
    ).toEqual({
      databaseUrl: 'postgres://x',
      scratchDir: '/tmp/r',
      candidateLimit: 1000,
      dump: DUMP,
    });
  });

  it('requires DATABASE_URL', () => {
    expect(() => refreshConfig({})).toThrow(/DATABASE_URL/);
  });

  it('reads the DuckDB memory limit and refuses a malformed one', () => {
    const env = { DATABASE_URL: 'postgres://x' };
    expect(refreshConfig({ ...env, DUCKDB_MEMORY_LIMIT: '3276MB' }).memoryLimit).toBe('3276MB');
    for (const bad of ['3276', '0MB', '3 GB', '1TB; DROP']) {
      expect(() => refreshConfig({ ...env, DUCKDB_MEMORY_LIMIT: bad })).toThrow(
        /invalid DUCKDB_MEMORY_LIMIT/,
      );
    }
  });
});
