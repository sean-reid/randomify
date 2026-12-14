import { fileURLToPath } from 'node:url';
import { awsCli, registerWithImage, required } from './deploy-lib.mjs';
import { runTask, taskState } from './ecs-task.mjs';

export const EXIT_INDEX_FAILED = 3;
export const EXIT_ROLES_FAILED = 4;

export const CONTAINER = 'migrate';

export function judgeExit(exitCode, reason) {
  if (exitCode === 0) return { outcome: 'pass', message: 'migrate finished' };
  if (exitCode === EXIT_ROLES_FAILED) {
    return {
      outcome: 'warn',
      message: `migrate applied the schema but could not update the job roles (exit ${exitCode})`,
    };
  }
  if (exitCode === EXIT_INDEX_FAILED) {
    return { outcome: 'fail', message: `the cover-thumb index build failed (exit ${exitCode})` };
  }
  return { outcome: 'fail', message: `migrate exited ${exitCode}${reason ? `: ${reason}` : ''}` };
}

export function judge(response, poll = Infinity) {
  const state = taskState(response, CONTAINER, poll);
  return state.outcome === 'stopped' ? judgeExit(state.exitCode, state.reason) : state;
}

export async function migrateEnvironment({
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
  const family = `randomify-${environment}-migrate`;
  const registered = await registerWithImage(aws, family, image, CONTAINER);
  log(`registered ${registered.taskDefinitionArn}`);
  return runTask({
    aws,
    cluster,
    taskDefinition: registered,
    container: CONTAINER,
    subnets,
    securityGroup,
    judgeExit,
    stopReason: 'migrate',
    sleep,
    log,
    now,
  });
}

async function main() {
  try {
    const verdict = await migrateEnvironment({
      aws: awsCli,
      environment: required('ENVIRONMENT'),
      image: required('IMAGE'),
      cluster: process.env.CLUSTER || 'randomify-jobs',
      subnets: required('SUBNETS'),
      securityGroup: required('SECURITY_GROUP'),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: console.log,
    });
    if (verdict.outcome === 'warn') console.log(`::warning title=migrate::${verdict.message}`);
    else if (verdict.outcome === 'fail') {
      console.log(`::error title=migrate::${verdict.message}`);
      process.exitCode = 1;
    } else console.log(verdict.message);
  } catch (error) {
    console.log(`::error title=migrate::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
