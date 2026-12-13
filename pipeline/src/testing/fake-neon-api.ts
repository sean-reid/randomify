import { NEON_API } from '../run/neon-password.js';

export interface FakeNeonOptions {
  key: string;
  endpoint: string;
  /** Sets the role's password the way Neon's control plane would; resolves false when the role has none. */
  setPassword: (role: string, password: string) => Promise<boolean>;
  /** Statuses an operation reports on successive polls; the last one repeats. */
  statuses?: string[];
  /** Responses served before the real one, to exercise retries. */
  failFirst?: { status: number; retryAfter?: string }[];
}

export interface FakeNeon {
  fetch: typeof fetch;
  requests: string[];
  passwords: string[];
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Enough of Neon's v2 API for a password reset: projects, endpoints, reset_password, operations. */
export function fakeNeonApi(options: FakeNeonOptions): FakeNeon {
  const requests: string[] = [];
  const passwords: string[] = [];
  const failures = [...(options.failFirst ?? [])];
  let polls = 0;
  let counter = 0;

  const handle = async (method: string, path: string): Promise<Response> => {
    if (path === '/projects/prj-1/endpoints') {
      return json(200, { endpoints: [{ id: options.endpoint, branch_id: 'br-1' }] });
    }
    const reset = /^\/projects\/prj-1\/branches\/br-1\/roles\/([^/]+)\/reset_password$/.exec(path);
    if (reset && method === 'POST') {
      const password = `neon${++counter}Generated${Math.random().toString(36).slice(2)}`;
      if (!(await options.setPassword(decodeURIComponent(reset[1]!), password))) {
        return json(400, { code: '', message: 'cannot update password for role without password' });
      }
      passwords.push(password);
      return json(200, {
        role: { name: reset[1], password },
        operations: [{ id: 'op-1', status: 'running' }],
      });
    }
    if (path === '/projects/prj-1/operations/op-1') {
      const statuses = options.statuses ?? ['finished'];
      const status = statuses[Math.min(polls++, statuses.length - 1)]!;
      return json(200, { operation: { id: 'op-1', status } });
    }
    return json(404, { message: `no route ${method} ${path}` });
  };

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const path = url.slice(NEON_API.length);
    requests.push(`${method} ${path}`);
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== `Bearer ${options.key}`) return json(401, { message: 'authentication required' });
    const failure = failures.shift();
    if (failure) {
      const headers: Record<string, string> = failure.retryAfter
        ? { 'retry-after': failure.retryAfter }
        : {};
      return new Response('busy', { status: failure.status, headers });
    }
    return handle(method, path);
  };

  return { fetch: fetchImpl as typeof fetch, requests, passwords };
}
