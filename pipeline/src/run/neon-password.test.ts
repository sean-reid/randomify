import { describe, expect, it } from 'vitest';
import { fakeNeonApi, type FakeNeonOptions } from '../testing/fake-neon-api.js';
import {
  NeonApiError,
  endpointId,
  resetRolePassword,
  type NeonPasswordDeps,
} from './neon-password.js';

const KEY = 'neon-key-secret';
const ENDPOINT = 'ep-cool-123';

function setup(
  neon: Partial<FakeNeonOptions> = {},
  hasPassword = true,
): {
  deps: NeonPasswordDeps;
  api: ReturnType<typeof fakeNeonApi>;
  sql: (string | null)[];
  sleeps: number[];
} {
  const sql: (string | null)[] = [];
  const sleeps: number[] = [];
  let set = hasPassword;
  const api = fakeNeonApi({
    key: KEY,
    endpoint: ENDPOINT,
    setPassword: () => Promise.resolve(set),
    ...neon,
  });
  const deps: NeonPasswordDeps = {
    fetch: api.fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    setSqlPassword: (_role, password) => {
      sql.push(password);
      set = password !== null;
      return Promise.resolve();
    },
    throwaway: () => 'throwaway',
  };
  return { deps, api, sql, sleeps };
}

describe('endpointId', () => {
  it('reads the endpoint from the pooled or direct host', () => {
    expect(
      endpointId(
        'postgres://o:p@ep-cool-123-pooler.us-west-2.aws.neon.tech/neondb?sslmode=require',
      ),
    ).toBe(ENDPOINT);
    expect(endpointId('postgres://o:p@ep-cool-123.us-west-2.aws.neon.tech/neondb')).toBe(ENDPOINT);
  });

  it('refuses a host that is not a Neon endpoint', () => {
    expect(() => endpointId('postgres://o:p@127.0.0.1:5432/db')).toThrow(/not a Neon endpoint/);
  });
});

describe('resetRolePassword', () => {
  it("finds the endpoint's branch, resets the role and waits for the operation to finish", async () => {
    const { deps, api, sql } = setup({ statuses: ['running', 'running', 'finished'] });
    const password = await resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs');
    expect(password).toBe(api.passwords[0]);
    expect(sql).toEqual([]);
    expect(api.requests).toEqual([
      'GET /projects/prj-1/endpoints',
      'POST /projects/prj-1/branches/br-1/roles/job_thumbs/reset_password',
      'GET /projects/prj-1/operations/op-1',
      'GET /projects/prj-1/operations/op-1',
      'GET /projects/prj-1/operations/op-1',
    ]);
  });

  it('sets a throwaway first when the role has no password, then resets it', async () => {
    const { deps, api, sql } = setup({}, false);
    const password = await resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs');
    expect(sql).toEqual(['throwaway']);
    expect(password).toBe(api.passwords[0]);
    expect(api.passwords).toHaveLength(1);
  });

  it('removes the throwaway when Neon refuses the reset after it', async () => {
    const { deps, sql } = setup({ setPassword: () => Promise.resolve(false) }, false);
    await expect(resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs')).rejects.toThrow(
      /role without password/,
    );
    expect(sql).toEqual(['throwaway', null]);
  });

  it('keeps the throwaway once Neon has accepted the reset, which may still apply', async () => {
    const { deps, sql } = setup({ statuses: ['failed'] }, false);
    await expect(resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs')).rejects.toThrow(
      /operation op-1 failed/,
    );
    expect(sql).toEqual(['throwaway']);
  });

  it('fails when the operation fails', async () => {
    const { deps } = setup({ statuses: ['running', 'error'] });
    await expect(resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs')).rejects.toThrow(
      /operation op-1 error/,
    );
  });

  it('gives up on an operation that never finishes', async () => {
    const { deps } = setup({ statuses: ['running'] });
    deps.timeoutMillis = -1;
    await expect(resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs')).rejects.toThrow(
      /operation op-1 still running/,
    );
  });

  it('backs off on 429 and 503, honoring Retry-After', async () => {
    const { deps, sleeps } = setup({
      failFirst: [{ status: 429, retryAfter: '3' }, { status: 503 }],
    });
    await resetRolePassword(deps, KEY, 'prj-1', ENDPOINT, 'job_thumbs');
    expect(sleeps).toEqual([3000, 2000]);
  });

  it('reports a refused key without the key', async () => {
    const { deps } = setup();
    const error = await resetRolePassword(deps, 'wrong', 'prj-1', ENDPOINT, 'job_thumbs').catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(NeonApiError);
    expect((error as NeonApiError).status).toBe(401);
    expect((error as Error).message).toContain('authentication required');
    expect((error as Error).message).not.toContain('wrong');
  });

  it('names an endpoint no readable project has', async () => {
    const { deps } = setup();
    await expect(
      resetRolePassword(deps, KEY, 'prj-1', 'ep-missing-1', 'job_thumbs'),
    ).rejects.toThrow(/project prj-1 has no endpoint ep-missing-1/);
  });
});
