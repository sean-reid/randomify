import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Env } from './env.js';
import { JOBS } from './job-runner.js';
import type { JobResult } from './job-types.js';
import {
  LOAD_STEPS,
  runLoad,
  stepUrlVariable,
  type LoadStep,
  type StepRunner,
} from './load-job.js';
import { parameterName, ROTATE_JOBS } from './rotate-role.js';

const URLS: Env = {
  DATABASE_URL_REFRESH: 'postgres://refresh',
  DATABASE_URL_RESOLVE: 'postgres://resolve',
  DATABASE_URL_WEIGHTS: 'postgres://weights',
  DATABASE_URL_THUMBS: 'postgres://thumbs',
};

function steps(results: Partial<Record<LoadStep, JobResult>> = {}) {
  const calls: { step: LoadStep; env: Env }[] = [];
  const runner =
    (step: LoadStep): StepRunner =>
    async (env) => {
      calls.push({ step, env });
      return results[step] ?? 'done';
    };
  const runners: Record<LoadStep, StepRunner> = {
    refresh: runner('refresh'),
    resolve: runner('resolve'),
    weights: runner('weights'),
    thumbs: runner('thumbs'),
  };
  return { calls, runners };
}

describe('runLoad', () => {
  it('runs every step in order, each with its own role URL', async () => {
    const { calls, runners } = steps();
    await expect(runLoad({ ...URLS, MB_CANDIDATE_LIMIT: '1000' }, {}, runners)).resolves.toBe(
      'done',
    );
    expect(calls.map((c) => [c.step, c.env.DATABASE_URL])).toEqual([
      ['refresh', 'postgres://refresh'],
      ['resolve', 'postgres://resolve'],
      ['weights', 'postgres://weights'],
      ['thumbs', 'postgres://thumbs'],
    ]);
    expect(calls[0]!.env.MB_CANDIDATE_LIMIT).toBe('1000');
    for (const { env } of calls) {
      expect(Object.keys(env).filter((k) => k.startsWith('DATABASE_URL'))).toEqual([
        'DATABASE_URL',
      ]);
    }
  });

  it('checks every URL before the first step runs', async () => {
    const { calls, runners } = steps();
    const { DATABASE_URL_THUMBS: _, ...missing } = URLS;
    await expect(runLoad(missing, {}, runners)).rejects.toThrow('DATABASE_URL_THUMBS is required');
    expect(calls).toEqual([]);
  });

  it('refuses a malformed URL without printing it, before any step runs', async () => {
    const { calls, runners } = steps();
    const bad = { ...URLS, DATABASE_URL_WEIGHTS: 'not a url s3cret' };
    const failure = runLoad(bad, {}, runners);
    await expect(failure).rejects.toThrow('DATABASE_URL_WEIGHTS is not a valid URL');
    await expect(failure).rejects.not.toThrow(/s3cret/);
    expect(calls).toEqual([]);
  });

  it('passes over a step whose lock is held', async () => {
    const { calls, runners } = steps({ refresh: 'skipped' });
    await expect(runLoad(URLS, {}, runners)).resolves.toBe('done');
    expect(calls).toHaveLength(4);
  });

  it('reports skipped when every step was', async () => {
    const all = Object.fromEntries(LOAD_STEPS.map((s) => [s, 'skipped' as const]));
    await expect(runLoad(URLS, {}, steps(all).runners)).resolves.toBe('skipped');
  });

  it('ends at a stopped step', async () => {
    const { calls, runners } = steps({ resolve: 'stopped' });
    await expect(runLoad(URLS, {}, runners)).resolves.toBe('stopped');
    expect(calls.map((c) => c.step)).toEqual(['refresh', 'resolve']);
  });

  it('starts no step once aborted', async () => {
    const { calls, runners } = steps();
    await expect(runLoad(URLS, { signal: AbortSignal.abort() }, runners)).resolves.toBe('stopped');
    expect(calls).toEqual([]);
  });

  it('lets a failing step fail the load', async () => {
    const { runners } = steps();
    runners.weights = async () => {
      throw new Error('boom');
    };
    await expect(runLoad(URLS, {}, runners)).rejects.toThrow('boom');
  });
});

describe('the scheduled jobs in infra/jobs', () => {
  const locals = readFileSync(
    fileURLToPath(new URL('../../../infra/jobs/locals.tf', import.meta.url)),
    'utf8',
  );

  it('are all jobs the entrypoint can run', () => {
    const names = [...locals.matchAll(/\bjob\s*=\s*"([a-z]+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(Object.keys(JOBS)).toContain(name);
  });

  it('hand the load one URL per step, under the names it reads', () => {
    const roles = /load_roles\s*=\s*\[([^\]]*)\]/.exec(locals)?.[1];
    expect(roles && [...roles.matchAll(/"([a-z]+)"/g)].map((m) => m[1])).toEqual([...LOAD_STEPS]);
    expect(locals).toContain('"DATABASE_URL_${upper(role)}"');
    expect(locals).toContain('"/randomify/${job.environment}/${role}/database-url"');
    const tasks = readFileSync(
      fileURLToPath(new URL('../../../infra/jobs/task-definitions.tf', import.meta.url)),
      'utf8',
    );
    expect(tasks).toContain('for id, secret in local.job_secrets[each.key]');
    expect(tasks).toContain('name = secret.variable');
    expect([...ROTATE_JOBS].sort()).toEqual([...LOAD_STEPS].sort());
    expect(parameterName('dev', 'thumbs')).toBe('/randomify/dev/thumbs/database-url');
    for (const step of LOAD_STEPS) {
      expect(stepUrlVariable(step)).toBe(`DATABASE_URL_${step.toUpperCase()}`);
    }
  });
});
