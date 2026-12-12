import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXIT_INDEX_FAILED, EXIT_ROLES_FAILED } from './migrate-schema.js';

const lib = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/lib.sh');

/** Run migrate_schema with a pnpm that exits `code`, and return its status. */
function migrateStatus(code: number, arg = ''): { status: number | null; stderr: string } {
  const result = spawnSync(
    'bash',
    ['-c', `source "${lib}"; pnpm() { return ${code}; }; migrate_schema ${arg}`],
    { env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://x' }, encoding: 'utf8' },
  );
  return { status: result.status, stderr: result.stderr };
}

describe('migrate_schema', () => {
  it('treats a job roles failure as a warning for every job', () => {
    for (const arg of ['', 'needs-index']) {
      const { status, stderr } = migrateStatus(EXIT_ROLES_FAILED, arg);
      expect(status, arg).toBe(0);
      expect(stderr).toContain('job roles were not applied');
    }
  });

  it('still fails a job that needs the index when only the index failed', () => {
    expect(migrateStatus(EXIT_INDEX_FAILED, 'needs-index').status).toBe(EXIT_INDEX_FAILED);
    expect(migrateStatus(EXIT_INDEX_FAILED).status).toBe(0);
  });

  it('fails on any other exit code', () => {
    expect(migrateStatus(1).status).toBe(1);
  });
});
