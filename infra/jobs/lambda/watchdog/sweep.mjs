import { isOverdue } from './caps.mjs';

const BATCH = 100;

export async function sweep(api, caps, now) {
  const arns = await api.listRunning();
  const stopped = [];
  const errors = [];
  for (let i = 0; i < arns.length; i += BATCH) {
    let tasks;
    try {
      tasks = await api.describe(arns.slice(i, i + BATCH));
    } catch (error) {
      errors.push(`describe: ${error.message}`);
      console.error(`describe failed: ${error.message}`);
      continue;
    }
    for (const task of tasks.filter((t) => isOverdue(t, caps, now))) {
      try {
        await api.stop(task.taskArn);
        stopped.push(task.taskArn);
      } catch (error) {
        errors.push(`stop ${task.taskArn}: ${error.message}`);
        console.error(`stop failed for ${task.taskArn}: ${error.message}`);
      }
    }
  }
  return { running: arns.length, stopped, errors };
}
