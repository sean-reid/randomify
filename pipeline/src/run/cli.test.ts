import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './cli.js';
import { requireEnv } from './env.js';

afterEach(() => vi.restoreAllMocks());

async function failWith(body: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  await runCli(body);
  expect(process.exit).toHaveBeenCalledWith(1);
  return lines.join('\n');
}

describe('runCli', () => {
  it('prints only the message for a config error', async () => {
    const out = await failWith(async () => void requireEnv({}, 'DATABASE_URL'));
    expect(out).toBe('DATABASE_URL is required');
  });

  it('prints the stack for any other error', async () => {
    const out = await failWith(() => Promise.reject(new TypeError('boom')));
    expect(out).toContain('TypeError: boom');
    expect(out).toContain('cli.test.ts');
  });
});
