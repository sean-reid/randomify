import { EXIT_CODES, type ExitCode } from './exit-codes.js';
import { intEnv, type Env } from './env.js';
import type { JobResult, JobRuntime } from './job-types.js';
import { notifyFailure, pingHealthcheck } from './notify.js';
import { isTransientPgError } from './pg-retry.js';
import { resolveConfig, runResolve } from './resolve-job.js';
import { runThumbs, thumbsConfig } from './thumbs-job.js';
import { runWeights, weightsConfig } from './weights-job.js';

export interface JobDefinition {
  /** Default runtime cap in seconds. */
  capSeconds: number;
  run(env: Env, runtime: JobRuntime): Promise<JobResult>;
}

const HOUR = 3600;

/** Every job the entrypoint can run, by name. */
export const JOBS: Readonly<Record<string, JobDefinition>> = {
  resolve: {
    capSeconds: 5 * HOUR,
    run: async (env, runtime) => runResolve(resolveConfig(env, 'RESOLVE_LIMIT'), runtime),
  },
  weights: {
    capSeconds: HOUR,
    run: async (env, runtime) => runWeights(weightsConfig(env), runtime),
  },
  thumbs: {
    capSeconds: HOUR / 2,
    run: async (env, runtime) => runThumbs(thumbsConfig(env), runtime),
  },
};

/** Seconds between asking a job to stop and giving up on it; under Fargate's 120 s stopTimeout. */
const DEFAULT_STOP_GRACE_SECONDS = 80;

type Outcome = 'done' | 'skipped' | 'stopped' | 'lock_lost' | 'transient' | 'failed' | 'usage';

interface Ending {
  outcome: Outcome;
  code: ExitCode;
  error?: unknown;
}

function redact(text: string, env: Env): string {
  let out = text;
  const secrets = [env.DATABASE_URL, env.HEALTHCHECK_URL, env.NTFY_TOPIC];
  try {
    secrets.push(new URL(env.DATABASE_URL ?? '').password);
  } catch {
    // Not a URL; the whole-value redaction above is all there is.
  }
  for (const secret of secrets) if (secret) out = out.replaceAll(secret, '[redacted]');
  return out;
}

function describe(error: unknown, env: Env): string {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  return redact(text, env);
}

function classify(result: JobResult): Ending {
  if (result === 'stopped') return { outcome: 'stopped', code: EXIT_CODES.transient };
  return { outcome: result, code: EXIT_CODES.ok };
}

function classifyError(error: unknown): Ending {
  return isTransientPgError(error)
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
  const startedAt = performance.now();
  const summarize = (ending: Ending): ExitCode => {
    console.log(
      JSON.stringify({
        job: name ?? null,
        outcome: ending.outcome,
        exitCode: ending.code,
        durationSeconds: Number(((performance.now() - startedAt) / 1000).toFixed(1)),
        peakRssMb: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
      }),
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
  try {
    capSeconds = intEnv(env, 'MAX_RUNTIME_SECONDS', definition.capSeconds);
    graceSeconds = intEnv(env, 'STOP_GRACE_SECONDS', DEFAULT_STOP_GRACE_SECONDS);
  } catch (error) {
    console.error(describe(error, env));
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
        console.error(`${name}: lost the job lock (${redact(error.message, env)})`);
        forceEnding({ outcome: 'lock_lost', code: EXIT_CODES.transient });
      },
    })
    .then(classify, classifyError);

  const ending = await Promise.race([finished, forced]);
  clearTimeout(capTimer);
  clearTimeout(graceTimer);
  process.off('SIGTERM', onSigterm);
  process.off('SIGINT', onSigint);

  if (ending.error !== undefined) console.error(`${name} failed: ${describe(ending.error, env)}`);

  await started;
  if (ending.outcome === 'done') {
    await pingHealthcheck(env.HEALTHCHECK_URL, 'success');
  } else if (ending.outcome !== 'skipped') {
    await pingHealthcheck(env.HEALTHCHECK_URL, 'fail');
  }
  if (ending.outcome === 'failed') {
    const seconds = Math.round((performance.now() - startedAt) / 1000);
    await notifyFailure(
      env.NTFY_TOPIC,
      env.NTFY_SERVER || 'https://ntfy.sh',
      `randomify ${name} failed`,
      `${name} failed after ${seconds}s. Check the task logs.`,
    );
  }
  return summarize(ending);
}
