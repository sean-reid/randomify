export const GRACE_MS = 10 * 60 * 1000;

export function familyOf(taskDefinitionArn) {
  const name = taskDefinitionArn.split('/').pop() ?? '';
  return name.split(':')[0];
}

export function isOverdue(task, capsSeconds, now) {
  if (!task.startedAt || !task.taskDefinitionArn) return false;
  const cap = capsSeconds[familyOf(task.taskDefinitionArn)];
  if (cap === undefined) return false;
  return now - new Date(task.startedAt).getTime() > cap * 1000 + GRACE_MS;
}
