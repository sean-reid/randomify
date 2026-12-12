import assert from 'node:assert/strict';
import { test } from 'node:test';
import { familyOf, GRACE_MS, isOverdue } from './caps.mjs';

const arn = (family) => `arn:aws:ecs:us-west-2:559650868504:task-definition/${family}:7`;
const caps = { 'randomify-production-thumbs': 1800, 'randomify-production-refresh': 14400 };
const now = Date.parse('2026-01-01T12:00:00Z');
const startedAgo = (ms) => new Date(now - ms);

test('familyOf drops the path and the revision', () => {
  assert.equal(familyOf(arn('randomify-production-thumbs')), 'randomify-production-thumbs');
});

test('a task inside cap plus grace is left alone', () => {
  const task = {
    taskDefinitionArn: arn('randomify-production-thumbs'),
    startedAt: startedAgo(1800_000 + GRACE_MS),
  };
  assert.equal(isOverdue(task, caps, now), false);
});

test('a task past cap plus grace is overdue', () => {
  const task = {
    taskDefinitionArn: arn('randomify-production-thumbs'),
    startedAt: startedAgo(1800_000 + GRACE_MS + 1),
  };
  assert.equal(isOverdue(task, caps, now), true);
});

test('each family uses its own cap', () => {
  const task = {
    taskDefinitionArn: arn('randomify-production-refresh'),
    startedAt: startedAgo(3 * 3600_000),
  };
  assert.equal(isOverdue(task, caps, now), false);
});

test('unknown families and unstarted tasks are never overdue', () => {
  assert.equal(
    isOverdue({ taskDefinitionArn: arn('other'), startedAt: startedAgo(99 * 3600_000) }, caps, now),
    false,
  );
  assert.equal(
    isOverdue({ taskDefinitionArn: arn('randomify-production-thumbs') }, caps, now),
    false,
  );
});
