import { EXIT_CODES, type ExitCode } from './exit-codes.js';
import { ConfigError, intEnv, type Env } from './env.js';
import { TransientJobError, type JobResult, type JobRuntime } from './job-types.js';
import { haltDatabase, resetHalt } from './halt.js';
import { installRedaction } from './redact.js';
import { notifyFailure, pingHealthcheck } from './notify.js';
import { isTransientPgError } from './pg-retry.js';
import { runLoad, type LoadStep, type StepRunner } from './load-job.js';
import { refreshConfig, runRefreshJob } from './refresh-job.js';
import { resolveConfig, runResolve } from './resolve-job.js';
import { runThumbs, thumbsConfig } from './thumbs-job.js';
import { runWeights, weightsConfig } from './weights-job.js';

export interface JobDefinition {
  /** Default runtime cap in seconds. */
  capSeconds: number;
  run(env: Env, runtime: JobRuntime): Promise<JobResult>;
}

const HOUR = 3600;

const STEPS: Readonly<Record<LoadStep, StepRunner>> = {
  refresh: async (env, runtime) => runRefreshJob(refreshConfig(env), runtime),
  resolve: async (env, runtime) => runResolve(resolveConfig(env, 'RESOLVE_LIMIT'), runtime),
  weights: async (env, runtime) => runWeights(weightsConfig(env), runtime),
  thumbs: async (env, runtime) => runThumbs(thumbsConfig(env), runtime),
};

/** Every job the entrypoint can run, by name. */
export const JOBS: Readonly<Record<string, JobDefinition>> = {
  refresh: { capSeconds: 4 * HOUR, run: STEPS.refresh },
  resolve: { capSeconds: 5 * HOUR, run: STEPS.resolve },
  weights: { capSeconds: HOUR, run: STEPS.weights },
  thumbs: { capSeconds: HOUR / 2, run: STEPS.thumbs },
  load: { capSeconds: 4 * HOUR, run: async (env, runtime) => runLoad(env, runtime, STEPS) },
};

/** Seconds between asking a job to stop and giving up on it; under Fargate's 120 s stopTimeout. */
export const DEFAULT_STOP_GRACE_SECONDS = 80;
/** Total time the final pings get; grace plus this stays under the 120 s stopTimeout. */
export const DEFAULT_PING_DEADLINE_SECONDS = 20;
/** Pings after a lost lock get less, since the process keeps running until they finish. */
const LOST_LOCK_PING_SECONDS = 2;

type Outcome = 'done' | 'skipped' | 'stopped' | 'lock_lost' | 'transient' | 'failed' | 'usage';

interface Ending {
  outcome: Outcome;
  code: ExitCode;
  error?: unknown;
}

function describe(error: unknown): string {
  if (error instanceof ConfigError) return error.message;
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function classify(result: JobResult): Ending {
  if (result === 'stopped') return { outcome: 'stopped', code: EXIT_CODES.transient };
  return { outcome: result, code: EXIT_CODES.ok };
}

function classifyError(error: unknown): Ending {
  return isTransientPgError(error) || error instanceof TransientJobError
    ? { outcome: 'transient', code: EXIT_CODES.transient, error }
    : { outcome: 'failed', code: EXIT_CODES.failure, error };
}

/**
 * Run one named job and return the process exit code. Pings the healthcheck,
 * notifies on failure, stops the job on the runtime cap or SIGTERM, and logs a
 * single JSON summary line last.
 */
export async function runJob(
  name: string | undefined,
  env: Env,
  jobs: Readonly<Record<string, JobDefinition>> = JOBS,
): Promise<ExitCode> {
  resetHalt();
  const restoreConsole = installRedaction(env);
  // Node's own crash output would print the message unredacted.
  const onCrash = (error: unknown): void => {
    console.error(`${name}: crashed: ${describe(error)}`);
    process.exit(EXIT_CODES.failure);
  };
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
  try {
    return await runJobRedacted(name, env, jobs);
  } finally {
    process.off('uncaughtException', onCrash);
    process.off('unhandledRejection', onCrash);
    restoreConsole();
  }
}

async function runJobRedacted(
  name: string | undefined,
  env: Env,
  jobs: Readonly<Record<string, JobDefinition>>,
): Promise<ExitCode> {
  const startedAt = performance.now();
  const summarize = (ending: Ending): ExitCode => {
    // Written past the redactor: it holds no secret, and a short user name must not rewrite its keys.
    process.stdout.write(
      `${JSON.stringify({
        job: name ?? null,
        outcome: ending.outcome,
        exitCode: ending.code,
        durationSeconds: Number(((performance.now() - startedAt) / 1000).toFixed(1)),
        peakRssMb: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
      })}\n`,
    );
    return ending.code;
  };

  const definition = name !== undefined && Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!definition) {
    console.error(`usage: job <${Object.keys(jobs).join('|')}>`);
    return summarize({ outcome: 'usage', code: EXIT_CODES.usage });
  }

  let capSeconds: number;
  let graceSeconds: number;
  let pingDeadlineSeconds: number;
  try {
    capSeconds = intEnv(env, 'MAX_RUNTIME_SECONDS', definition.capSeconds);
    graceSeconds = intEnv(env, 'STOP_GRACE_SECONDS', DEFAULT_STOP_GRACE_SECONDS);
    pingDeadlineSeconds = intEnv(env, 'PING_DEADLINE_SECONDS', DEFAULT_PING_DEADLINE_SECONDS);
  } catch (error) {
    console.error(describe(error));
    return summarize({ outcome: 'usage', code: EXIT_CODES.usage });
  }

  const abort = new AbortController();
  let forceEnding: (ending: Ending) => void = () => {};
  const forced = new Promise<Ending>((resolve) => {
    forceEnding = resolve;
  });
  let graceTimer: NodeJS.Timeout | undefined;
  const stop = (reason: string): void => {
    if (abort.signal.aborted) return;
    console.warn(`${name}: stopping (${reason})`);
    abort.abort();
    graceTimer = setTimeout(() => {
      console.warn(`${name}: did not stop within ${graceSeconds}s`);
      forceEnding({ outcome: 'stopped', code: EXIT_CODES.transient });
    }, graceSeconds * 1000);
  };
  const capTimer = setTimeout(() => stop('runtime cap reached'), capSeconds * 1000);
  const onSigterm = (): void => stop('SIGTERM');
  const onSigint = (): void => stop('SIGINT');
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);

  const started = pingHealthcheck(env.HEALTHCHECK_URL, 'start');
  const finished: Promise<Ending> = definition
    .run(env, {
      signal: abort.signal,
      onLost: (error) => {
        console.error(`${name}: lost the job lock (${error.message})`);
        haltDatabase('job lock lost');
        abort.abort();
        forceEnding({ outcome: 'lock_lost', code: EXIT_CODES.transient });
      },
    })
    .then(classify, classifyError);

  const ending = await Promise.race([finished, forced]);
  clearTimeout(capTimer);
  clearTimeout(graceTimer);
  process.off('SIGTERM', onSigterm);
  process.off('SIGINT', onSigint);
  const exitNow = (): void => process.exit(ending.code);
  process.on('SIGTERM', exitNow);
  process.on('SIGINT', exitNow);

  if (ending.error !== undefined) console.error(`${name} failed: ${describe(ending.error)}`);
  const code = summarize(ending);

  const seconds = Math.round((performance.now() - startedAt) / 1000);
  const deadlineSeconds =
    ending.outcome === 'lock_lost' ? LOST_LOCK_PING_SECONDS : pingDeadlineSeconds;
  await withDeadline(
    Promise.allSettled([
      started.then(() => finalPing(env, ending.outcome)),
      ending.outcome === 'failed'
        ? notifyFailure(
            env.NTFY_TOPIC,
            env.NTFY_SERVER || 'https://ntfy.sh',
            `randomify ${name} failed`,
            `${name} failed after ${seconds}s. Check the task logs.`,
          )
        : undefined,
    ]),
    deadlineSeconds * 1000,
  );
  process.off('SIGTERM', exitNow);
  process.off('SIGINT', exitNow);
  return code;
}

function finalPing(env: Env, outcome: Outcome): Promise<void> {
  if (outcome === 'done') return pingHealthcheck(env.HEALTHCHECK_URL, 'success');
  if (outcome === 'skipped') return Promise.resolve();
  return pingHealthcheck(env.HEALTHCHECK_URL, 'fail');
}

/** Resolve when `work` settles or after `ms`, whichever comes first. */
async function withDeadline(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`pings: gave up after ${ms / 1000}s`);
      resolve();
    }, ms);
  });
  await Promise.race([work, expired]);
  clearTimeout(timer);
}
