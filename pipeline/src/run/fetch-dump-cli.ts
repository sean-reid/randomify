import { DEFAULT_ARCHIVES, fetchDump, removePartFiles } from './fetch-dump.js';

/**
 * Download and verify the MusicBrainz dump archives.
 *
 * Usage: fetch-dump <outDir> [--dump <yyyymmdd-hhmmss>] [archive...]
 * Defaults to the LATEST dump and mbdump.tar.bz2 + mbdump-derived.tar.bz2.
 */
const args = process.argv.slice(2);
let dump: string | undefined;
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dump') dump = args[++i];
  else positional.push(args[i]!);
}
const [outDir, ...archives] = positional;
if (!outDir) {
  console.error('usage: fetch-dump <outDir> [--dump <name>] [archive...]');
  process.exit(1);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void removePartFiles(outDir).finally(() => process.exit(1));
  });
}

try {
  const result = await fetchDump({
    outDir,
    ...(dump ? { dump } : {}),
    onDump: (name) => console.log(`dump ${name}`),
    archives: archives.length > 0 ? archives : DEFAULT_ARCHIVES,
  });
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(`fetch-dump failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
