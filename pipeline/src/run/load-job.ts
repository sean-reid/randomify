import { ConfigError, requireEnv, type Env } from './env.js';
import type { JobResult, JobRuntime } from './job-types.js';

/** The steps of the dev and staging load, in order; each connects as its own role. */
export const LOAD_STEPS = ['refresh', 'resolve', 'weights', 'thumbs'] as const;
export type LoadStep = (typeof LOAD_STEPS)[number];

export type StepRunner = (env: Env, runtime: JobRuntime) => Promise<JobResult>;

/** The variable holding a step's connection string, e.g. DATABASE_URL_REFRESH. */
export function stepUrlVariable(step: LoadStep): string {
  return `DATABASE_URL_${step.toUpperCase()}`;
}

/**
 * Run every load step in order, each seeing only its own role's URL, as
 * DATABASE_URL. All URLs are checked before the first step starts. A step that finds
 * its lock held is passed over; a stopped step ends the load.
 */
export async function runLoad(
  env: Env,
  runtime: JobRuntime,
  steps: Readonly<Record<LoadStep, StepRunner>>,
): Promise<JobResult> {
  const urls = LOAD_STEPS.map((step) => {
    const name = stepUrlVariable(step);
    const url = requireEnv(env, name);
    // The message names the variable only: the value holds a password.
    if (!URL.canParse(url)) throw new ConfigError(`${name} is not a valid URL`);
    return url;
  });
  const shared = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('DATABASE_URL')),
  );
  let ran = false;
  for (const [i, step] of LOAD_STEPS.entries()) {
    if (runtime.signal?.aborted) return 'stopped';
    console.log(`load: ${step}`);
    const result = await steps[step]({ ...shared, DATABASE_URL: urls[i] }, runtime);
    if (result === 'stopped') return 'stopped';
    if (result === 'done') ran = true;
  }
  return ran ? 'done' : 'skipped';
}
