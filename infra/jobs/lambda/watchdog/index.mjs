import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';
import { isOverdue } from './caps.mjs';

const ecs = new ECSClient({});
const cluster = process.env.CLUSTER;
const caps = JSON.parse(process.env.CAPS);

async function runningTaskArns() {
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
}

export async function handler() {
  const arns = await runningTaskArns();
  const now = Date.now();
  const stopped = [];
  for (let i = 0; i < arns.length; i += 100) {
    const { tasks = [] } = await ecs.send(
      new DescribeTasksCommand({ cluster, tasks: arns.slice(i, i + 100) }),
    );
    for (const task of tasks.filter((t) => isOverdue(t, caps, now))) {
      await ecs.send(
        new StopTaskCommand({
          cluster,
          task: task.taskArn,
          reason: 'watchdog: past the job runtime cap',
        }),
      );
      stopped.push(task.taskArn);
    }
  }
  console.log(JSON.stringify({ running: arns.length, stopped }));
  return { running: arns.length, stopped };
}
