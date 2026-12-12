import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sweep } from './sweep.mjs';

const family = 'randomify-production-thumbs';
const caps = { [family]: 1800 };
const now = Date.parse('2026-01-01T12:00:00Z');
const overdue = (id) => ({
  taskArn: id,
  taskDefinitionArn: `arn:aws:ecs:us-west-2:559650868504:task-definition/${family}:1`,
  startedAt: new Date(now - 3 * 3600_000),
});

function fakeApi({ tasks, failStop = [], failDescribe = false }) {
  const stopped = [];
  return {
    stopped,
    listRunning: async () => tasks.map((t) => t.taskArn),
    describe: async () => {
      if (failDescribe) throw new Error('throttled');
      return tasks;
    },
    stop: async (arn) => {
      if (failStop.includes(arn)) throw new Error('denied');
      stopped.push(arn);
    },
  };
}

test('a failed stop does not keep the next overdue task running', async () => {
  const api = fakeApi({ tasks: [overdue('a'), overdue('b')], failStop: ['a'] });
  const result = await sweep(api, caps, now);
  assert.deepEqual(api.stopped, ['b']);
  assert.deepEqual(result.stopped, ['b']);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /stop a: denied/);
});

test('a failed describe is reported and the sweep finishes', async () => {
  const api = fakeApi({ tasks: [overdue('a')], failDescribe: true });
  const result = await sweep(api, caps, now);
  assert.deepEqual(result.stopped, []);
  assert.match(result.errors[0], /describe: throttled/);
});

test('no errors when every overdue task stops', async () => {
  const api = fakeApi({ tasks: [overdue('a')] });
  const result = await sweep(api, caps, now);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.stopped, ['a']);
});
