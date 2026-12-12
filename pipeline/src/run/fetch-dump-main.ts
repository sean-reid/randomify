import {
  DEFAULT_ARCHIVES,
  fetchDump,
  removeInFlightParts,
  type FetchDumpOptions,
} from './fetch-dump.js';

const USAGE = 'usage: fetch-dump <outDir> [--dump <name>] [archive...]';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Download and verify the MusicBrainz dump archives.
 *
 * Usage: fetch-dump <outDir> [--dump <yyyymmdd-hhmmss>] [archive...]
 * Defaults to the LATEST dump and mbdump.tar.bz2 + mbdump-derived.tar.bz2.
 */
export async function main(
  args: string[],
  overrides: Partial<FetchDumpOptions> = {},
): Promise<void> {
  let dump: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dump') {
      const value = args[++i];
      if (!value || value.startsWith('--')) fail(`--dump needs a value\n${USAGE}`);
      dump = value;
    } else positional.push(args[i]!);
  }
  const [outDir, ...archives] = positional;
  if (!outDir) fail(USAGE);

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      removeInFlightParts();
      process.exit(1);
    });
  }

  try {
    const result = await fetchDump({
      ...overrides,
      outDir,
      ...(dump ? { dump } : {}),
      onDump: (name) => console.log(`dump ${name}`),
      archives: archives.length > 0 ? archives : DEFAULT_ARCHIVES,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    fail(`fetch-dump failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
