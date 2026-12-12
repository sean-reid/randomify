import { describe, expect, it } from 'vitest';
import { isConnectionLost, isTransientPgError, withPgRetry } from './pg-retry.js';

function pgError(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

describe('isTransientPgError', () => {
  it.each([
    ['read ETIMEDOUT', 'ETIMEDOUT'],
    ['read ECONNRESET', 'ECONNRESET'],
    ['connect ECONNREFUSED', 'ECONNREFUSED'],
    ['getaddrinfo EAI_AGAIN', 'EAI_AGAIN'],
    ['terminating connection due to administrator command', '57P01'],
    ['the database system is starting up', '57P03'],
    ['too many connections', '53300'],
    ['connection failure', '08006'],
  ])('treats %s (%s) as transient', (message, code) => {
    expect(isTransientPgError(pgError(message, code))).toBe(true);
  });

  it.each([
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'timeout expired',
    'timeout exceeded when trying to connect',
  ])('treats "%s" as transient', (message) => {
    expect(isTransientPgError(pgError(message))).toBe(true);
  });

  it.each([
    ['syntax error at or near "SELEC"', '42601'],
    ['duplicate key value violates unique constraint', '23505'],
    ['canceling statement due to lock timeout', '55P03'],
    ['getaddrinfo ENOTFOUND', 'ENOTFOUND'],
    ['invalid message format', '08P01'],
  ])('treats %s (%s) as permanent', (message, code) => {
    expect(isTransientPgError(pgError(message, code))).toBe(false);
  });

  it('does not retry a client-side query timeout but does treat its connection as lost', () => {
    const timeout = pgError('Query read timeout');
    expect(isTransientPgError(timeout)).toBe(false);
    expect(isConnectionLost(timeout)).toBe(true);
  });

  it('ignores values that are not errors', () => {
    expect(isTransientPgError('ETIMEDOUT')).toBe(false);
    expect(isTransientPgError(undefined)).toBe(false);
  });
});

describe('withPgRetry', () => {
  const noSleep = () => Promise.resolve();

  it('retries transient failures with the given delays, then returns', async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await withPgRetry(
      () => {
        calls++;
        if (calls < 3) return Promise.reject(pgError('read ETIMEDOUT', 'ETIMEDOUT'));
        return Promise.resolve('ok');
      },
      { delaysMs: [10, 20, 30], sleep: (ms) => (waits.push(ms), Promise.resolve()) },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(waits).toEqual([10, 20]);
  });

  it('rethrows the last transient failure once the delays run out', async () => {
    let calls = 0;
    const failure = withPgRetry(
      () => {
        calls++;
        return Promise.reject(pgError('read ECONNRESET', 'ECONNRESET'));
      },
      { delaysMs: [1, 1], sleep: noSleep },
    );
    await expect(failure).rejects.toThrow('ECONNRESET');
    expect(calls).toBe(3);
  });

  it('rethrows a permanent failure without retrying', async () => {
    let calls = 0;
    const failure = withPgRetry(
      () => {
        calls++;
        return Promise.reject(pgError('syntax error', '42601'));
      },
      { delaysMs: [1, 1], sleep: noSleep },
    );
    await expect(failure).rejects.toThrow('syntax error');
    expect(calls).toBe(1);
  });
});
