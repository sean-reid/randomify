import { directUrl } from './db.js';

export const NEON_API = 'https://console.neon.tech/api/v2';

const DONE = new Set(['finished', 'skipped']);
const FAILED = new Set(['failed', 'error', 'cancelling', 'cancelled']);
const NO_PASSWORD = /role without password/i;
const MAX_ATTEMPTS = 4;

export interface NeonPasswordDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Run ALTER ROLE through the owner connection: a password, or null to remove it. */
  setSqlPassword: (role: string, password: string | null) => Promise<void>;
  /** Random throwaway for a role that has no password yet, which the API refuses to reset. */
  throwaway: () => string;
  log?: (message: string) => void;
  pollMillis?: number;
  timeoutMillis?: number;
}

interface Branch {
  projectId: string;
  branchId: string;
}

interface Operation {
  id: string;
  status: string;
}

export class NeonApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The Neon endpoint id a connection string points at: the first label of its direct host. */
export function endpointId(ownerUrl: string): string {
  const host = new URL(directUrl(ownerUrl)).hostname;
  const id = host.split('.')[0]!;
  if (!id.startsWith('ep-')) throw new Error(`${host} is not a Neon endpoint host`);
  return id;
}

function retryDelay(response: Response, attempt: number): number {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000 * 2 ** attempt;
}

async function request<T>(
  deps: NeonPasswordDeps,
  apiKey: string,
  path: string,
  method = 'GET',
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await deps.fetch(`${NEON_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    if (response.ok) return (await response.json()) as T;
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt + 1 < MAX_ATTEMPTS) {
      await deps.sleep(retryDelay(response, attempt));
      continue;
    }
    const body = await response.text();
    let message = body;
    try {
      message = (JSON.parse(body) as { message?: string }).message ?? body;
    } catch {
      // Not JSON; the raw body is the message.
    }
    throw new NeonApiError(
      `Neon API ${method} ${path}: ${response.status} ${message}`,
      response.status,
    );
  }
}

/** The branch behind an endpoint of the project. */
export async function findBranch(
  deps: NeonPasswordDeps,
  apiKey: string,
  projectId: string,
  id: string,
): Promise<Branch> {
  const { endpoints } = await request<{ endpoints: { id: string; branch_id: string }[] }>(
    deps,
    apiKey,
    `/projects/${encodeURIComponent(projectId)}/endpoints`,
  );
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) throw new Error(`project ${projectId} has no endpoint ${id}`);
  return { projectId, branchId: endpoint.branch_id };
}

async function waitFor(
  deps: NeonPasswordDeps,
  apiKey: string,
  projectId: string,
  operations: Operation[],
): Promise<void> {
  const deadline = Date.now() + (deps.timeoutMillis ?? 120_000);
  for (const { id } of operations) {
    for (;;) {
      const { operation } = await request<{ operation: Operation }>(
        deps,
        apiKey,
        `/projects/${encodeURIComponent(projectId)}/operations/${encodeURIComponent(id)}`,
      );
      if (DONE.has(operation.status)) break;
      if (FAILED.has(operation.status)) throw new Error(`Neon operation ${id} ${operation.status}`);
      if (Date.now() > deadline) throw new Error(`Neon operation ${id} still ${operation.status}`);
      await deps.sleep(deps.pollMillis ?? 1000);
    }
  }
}

async function postReset(
  deps: NeonPasswordDeps,
  apiKey: string,
  branch: Branch,
  role: string,
): Promise<{ password: string; operations: Operation[] }> {
  const path = `/projects/${encodeURIComponent(branch.projectId)}/branches/${encodeURIComponent(branch.branchId)}/roles/${encodeURIComponent(role)}/reset_password`;
  const { role: reset, operations } = await request<{
    role: { password?: string };
    operations: Operation[];
  }>(deps, apiKey, path, 'POST');
  if (!reset.password) throw new Error('Neon API returned no password');
  return { password: reset.password, operations };
}

async function resetOnce(
  deps: NeonPasswordDeps,
  apiKey: string,
  branch: Branch,
  role: string,
): Promise<string> {
  const { password, operations } = await postReset(deps, apiKey, branch, role);
  await waitFor(deps, apiKey, branch.projectId, operations);
  return password;
}

/**
 * Have Neon generate a new password for a role and return it once the change
 * has applied, so the password never appears in SQL text. A role created with
 * no password first gets a random throwaway through SQL, replaced at once by the
 * reset, and removed again if Neon refuses that reset. Once Neon accepts it the
 * throwaway stays, since the reset may still apply.
 */
export async function resetRolePassword(
  deps: NeonPasswordDeps,
  apiKey: string,
  projectId: string,
  endpoint: string,
  role: string,
): Promise<string> {
  const branch = await findBranch(deps, apiKey, projectId, endpoint);
  try {
    return await resetOnce(deps, apiKey, branch, role);
  } catch (error) {
    if (!(error instanceof NeonApiError) || !NO_PASSWORD.test(error.message)) throw error;
  }
  deps.log?.(`${role}: has no password yet, setting a throwaway to replace`);
  await deps.setSqlPassword(role, deps.throwaway());
  let accepted: { password: string; operations: Operation[] };
  try {
    accepted = await postReset(deps, apiKey, branch, role);
  } catch (error) {
    try {
      await deps.setSqlPassword(role, null);
    } catch {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; the throwaway password could not be removed, so run the command again`,
      );
    }
    throw error;
  }
  await waitFor(deps, apiKey, branch.projectId, accepted.operations);
  return accepted.password;
}
