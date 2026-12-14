import { fileURLToPath } from 'node:url';
import { awsCli, register, required, revisionWithImage } from './deploy-lib.mjs';

export const CONTAINER = 'job';

export async function rollOutJobs({ aws, environment, image, log }) {
  const familiesParameter = `/randomify/${environment}/job-families`;
  const imageParameter = `/randomify/${environment}/pipeline-image`;
  const { Parameter } = await aws(['ssm', 'get-parameter', '--name', familiesParameter]);
  const families = (Parameter?.Value ?? '').split(',').filter(Boolean);
  if (families.length === 0) throw new Error(`${familiesParameter} lists no job families`);
  // Every family is read and checked before any is registered, so a bad one leaves all of them alone.
  const inputs = [];
  for (const family of families)
    inputs.push(await revisionWithImage(aws, family, image, CONTAINER));
  for (const input of inputs) {
    const registered = await register(aws, input);
    log(`registered ${registered.taskDefinitionArn}`);
  }
  // Written last, so the parameter only ever names an image every family already runs.
  await aws(['ssm', 'put-parameter', '--name', imageParameter, '--value', image, '--overwrite']);
  log(`${imageParameter} is ${image}`);
}

async function main() {
  try {
    await rollOutJobs({
      aws: awsCli,
      environment: required('ENVIRONMENT'),
      image: required('IMAGE'),
      log: console.log,
    });
  } catch (error) {
    console.log(`::error title=jobs::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
