import { fileURLToPath } from 'node:url';
import { awsCli, required } from './deploy-lib.mjs';
import { runTask } from './ecs-task.mjs';

export const CONTAINER = 'job';

// The job runner ends its log with one JSON summary; a load that found its lock held exits 0 too.
export function summary(text) {
  for (const line of text.split('\n').reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && 'outcome' in parsed) return parsed;
    } catch {
      // not the summary line
    }
  }
  return null;
}

const SKIP_RETRIES = 2;
const SKIP_WAIT_MS = Number(process.env.SKIP_WAIT_MS) || 5 * 60_000;
const BUDGET_MS = Number(process.env.BUDGET_MS) || 50 * 60_000;
// Covers stopping a task at its deadline and re-reading a late log.
const RESERVE_MS = 3 * 60_000;
const MIN_RUN_MS = 10 * 60_000;

export function judgeExit(exitCode, reason, text = '') {
  const outcome = summary(text)?.outcome;
  if (exitCode === 0 && !outcome) {
    return { outcome: 'fail', message: 'load exited 0 but its log has no summary line' };
  }
  if (exitCode === 0 && outcome === 'done') return { outcome: 'pass', message: 'load finished' };
  if (outcome === 'skipped') {
    return {
      outcome: 'fail',
      skipped: true,
      message: 'another load held the lock, so this image was not tried',
    };
  }
  const detail = [outcome && `outcome ${outcome}`, reason].filter(Boolean).join(', ');
  return { outcome: 'fail', message: `load exited ${exitCode}${detail ? ` (${detail})` : ''}` };
}

export async function checkLoad({
  aws,
  environment,
  image,
  cluster,
  subnets,
  securityGroup,
  sleep,
  log,
  now = Date.now,
}) {
  const family = `randomify-${environment}-load`;
  const { taskDefinition } = await aws([
    'ecs',
    'describe-task-definition',
    '--task-definition',
    family,
  ]);
  const actual = taskDefinition.containerDefinitions.find((c) => c.name === CONTAINER)?.image;
  if (actual !== image) {
    return {
      outcome: 'fail',
      message: `${taskDefinition.taskDefinitionArn} runs ${actual ?? 'no job container'}, not ${image}`,
    };
  }
  const end = now() + BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    log(`running ${taskDefinition.taskDefinitionArn}`);
    const verdict = await runTask({
      aws,
      cluster,
      taskDefinition,
      container: CONTAINER,
      subnets,
      securityGroup,
      judgeExit,
      logComplete: (text) => summary(text) !== null,
      deadlineMs: end - now() - RESERVE_MS,
      stopReason: 'load check',
      sleep,
      log,
      now,
    });
    const roomForAnother = now() + SKIP_WAIT_MS + MIN_RUN_MS + RESERVE_MS <= end;
    if (!verdict.skipped || attempt >= SKIP_RETRIES || !roomForAnother) return verdict;
    log(`${verdict.message}; trying again in ${SKIP_WAIT_MS / 60_000} minutes`);
    await sleep(SKIP_WAIT_MS);
  }
}

async function main() {
  try {
    const verdict = await checkLoad({
      aws: awsCli,
      environment: required('ENVIRONMENT'),
      image: required('IMAGE'),
      cluster: process.env.CLUSTER || 'randomify-jobs',
      subnets: required('SUBNETS'),
      securityGroup: required('SECURITY_GROUP'),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: console.log,
    });
    if (verdict.outcome === 'pass') console.log(verdict.message);
    else {
      console.log(`::error title=load::${verdict.message}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.log(`::error title=load::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
