import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const BIN = new URL('../../../bin/rotate-neon-role', import.meta.url).pathname;
const CLI = new URL('../../dist/run/rotate-role-cli.js', import.meta.url).pathname;
const OWNER_PASSWORD = 'owner-secret-for-cli-test';
const NEON_API_KEY = 'neon-key-for-cli-test';

let dir: string;
let envFile: string;

function run(...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NEON_API_KEY, NEON_PROJECT_ID: 'prj-cli-test' },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe.skipIf(!existsSync(CLI))('rotate-neon-role api', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'rotate-cli-'));
    envFile = join(dir, 'owner.env');
    writeFileSync(
      envFile,
      `DATABASE_URL=postgres://owner:${OWNER_PASSWORD}@ep-cli-test-1.us-west-2.aws.neon.tech/neondb\n`,
    );
  });

  it('requires --out', () => {
    const { status, output } = run('dev', 'api', '--env-file', envFile);
    expect(status).toBe(1);
    expect(output).toContain('api needs --out');
  });

  it('accepts --out for api only', () => {
    const { status, output } = run(
      'dev',
      'weights',
      '--env-file',
      envFile,
      '--out',
      join(dir, 'x'),
    );
    expect(status).toBe(1);
    expect(output).toContain('--out applies to api only');
  });

  it('refuses an existing file before it touches the database and prints no secret', () => {
    const out = join(dir, 'taken.url');
    writeFileSync(out, 'keep me\n');
    const { status, output } = run('production', 'api', '--env-file', envFile, '--out', out);
    expect(status).toBe(1);
    expect(output).toMatch(/could not create .*Nothing changed/s);
    expect(output).not.toContain(OWNER_PASSWORD);
    expect(readFileSync(out, 'utf8')).toBe('keep me\n');
  });

  it('requires the Neon key and project outside a dry run', () => {
    const result = spawnSync(process.execPath, [BIN, 'dev', 'thumbs', '--env-file', envFile], {
      encoding: 'utf8',
      env: { ...process.env, NEON_API_KEY: '' },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain(
      'NEON_API_KEY and NEON_PROJECT_ID are required',
    );
  });

  it('requires the project when only the key is set', () => {
    const result = spawnSync(process.execPath, [BIN, 'dev', 'thumbs', '--env-file', envFile], {
      encoding: 'utf8',
      env: { ...process.env, NEON_API_KEY, NEON_PROJECT_ID: '' },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain(
      'NEON_API_KEY and NEON_PROJECT_ID are required',
    );
  });

  it('dry run needs no Neon key or project', () => {
    const result = spawnSync(
      process.execPath,
      [BIN, 'dev', 'thumbs', '--dry-run', '--env-file', envFile],
      { encoding: 'utf8', env: { ...process.env, NEON_API_KEY: '', NEON_PROJECT_ID: '' } },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('job_thumbs');
  });

  it('dry run creates nothing and prints no secret', () => {
    const out = join(dir, 'dry.url');
    const { status, output } = run(
      'staging',
      'api',
      '--dry-run',
      '--env-file',
      envFile,
      '--out',
      out,
    );
    expect(status).toBe(0);
    expect(output).toContain('api_reader');
    expect(output).not.toContain(OWNER_PASSWORD);
    expect(existsSync(out)).toBe(false);
  });
});
