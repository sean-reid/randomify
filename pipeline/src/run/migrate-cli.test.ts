import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CLI = new URL('../../dist/run/migrate.js', import.meta.url).pathname;

describe.skipIf(!existsSync(CLI))('migrate CLI arguments', () => {
  for (const args of [['--hand-off-weight'], ['--hand-off-weights', 'now'], ['hand-off']]) {
    it(`rejects ${args.join(' ')} with a usage error before touching the database`, () => {
      const r = spawnSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('unknown argument');
      expect(r.stderr).toContain('usage: migrate [--hand-off-weights]');
    });
  }
});
