import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';
import { sweep } from './sweep.mjs';

const ecs = new ECSClient({});
const cluster = process.env.CLUSTER;
const caps = JSON.parse(process.env.CAPS);

const api = {
  async listRunning() {
    const arns = [];
    let nextToken;
    do {
      const page = await ecs.send(
        new ListTasksCommand({ cluster, desiredStatus: 'RUNNING', nextToken }),
      );
      arns.push(...(page.taskArns ?? []));
      nextToken = page.nextToken;
    } while (nextToken);
    return arns;
  },
  async describe(tasks) {
    const { tasks: described = [] } = await ecs.send(new DescribeTasksCommand({ cluster, tasks }));
    return described;
  },
  async stop(task) {
    await ecs.send(
      new StopTaskCommand({ cluster, task, reason: 'watchdog: past the job runtime cap' }),
    );
  },
};

export async function handler() {
  const result = await sweep(api, caps, Date.now());
  console.log(JSON.stringify(result));
  if (result.errors.length > 0) throw new Error(result.errors.join('; '));
  return result;
}
