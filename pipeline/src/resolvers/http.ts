/** Minimal structural response, so resolvers are easy to mock and do not depend
 * on a DOM/Node lib being present in the type environment. */
export interface JsonResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  /** Release the connection without reading the body. */
  discard?(): Promise<void>;
}
export type FetchLike = (url: string) => Promise<JsonResponse>;

export interface BinaryResponse {
  ok: boolean;
  status: number;
  contentType: string | null;
  bytes(): Promise<Uint8Array>;
  /** Release the connection without reading the body. */
  discard(): Promise<void>;
}
export type BinaryFetchLike = (url: string) => Promise<BinaryResponse>;

/** Identify ourselves politely to the APIs we call. */
export const USER_AGENT = 'randomify/0.1 (+https://randomify.net)';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Largest JSON body politeFetch reads. Deezer track and search (limit=5) responses run 1 to 6 KB. */
export const MAX_JSON_BYTES = 256 * 1024;
/** Largest binary body politeBinaryFetch reads unless a caller asks for less. */
export const MAX_BINARY_BYTES = 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`response body exceeds ${maxBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Read a body incrementally, aborting the request once it passes maxBytes. */
async function readCapped(
  res: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new BodyTooLargeError(maxBytes);
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      controller.abort();
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** A FetchLike over global fetch that sends a User-Agent, times out after 10
 * seconds, and refuses JSON bodies over MAX_JSON_BYTES. */
export const politeFetch: FetchLike = async (url) => {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  });
  return {
    ok: res.ok,
    status: res.status,
    json: async () =>
      JSON.parse(new TextDecoder().decode(await readCapped(res, MAX_JSON_BYTES, controller))),
    discard: async () => {
      await res.body?.cancel().catch(() => undefined);
    },
  } satisfies JsonResponse;
};

/** A BinaryFetchLike over global fetch that sends a User-Agent, times out after
 * 10 seconds, and refuses bodies over maxBytes. */
export function createBinaryFetch(maxBytes: number): BinaryFetchLike {
  return async (url) => {
    const controller = new AbortController();
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    });
    return {
      ok: res.ok,
      status: res.status,
      contentType: res.headers.get('content-type'),
      bytes: () => readCapped(res, maxBytes, controller),
      discard: async () => {
        await res.body?.cancel().catch(() => undefined);
      },
    } satisfies BinaryResponse;
  };
}

export const politeBinaryFetch: BinaryFetchLike = createBinaryFetch(MAX_BINARY_BYTES);

export interface RateLimitOptions {
  /** Minimum gap between request starts (caps requests/sec). */
  minIntervalMs?: number;
  /** How many times to retry on HTTP 429 before giving up. */
  max429Retries?: number;
  /** Once aborted, waiting calls reject without sending their request. */
  signal?: AbortSignal;
}

/**
 * Wrap a fetch function so requests start at least `minIntervalMs` apart no matter
 * the caller's concurrency, and back off on HTTP 429. This keeps us well under
 * a platform's rate limit so we never get the IP flagged. The limiter is shared
 * across every call that uses the returned function (so create one per platform).
 */
export function rateLimitedFetch<R extends { status: number; discard?: () => Promise<void> }>(
  base: (url: string) => Promise<R>,
  options: RateLimitOptions = {},
): (url: string) => Promise<R> {
  const minIntervalMs = options.minIntervalMs ?? 250;
  const max429Retries = options.max429Retries ?? 2;
  const signal = options.signal;
  let nextAllowedAt = 0;

  const reserveSlot = async (penaltyMs = 0): Promise<void> => {
    const now = Date.now();
    const startAt = Math.max(now, nextAllowedAt) + penaltyMs;
    nextAllowedAt = startAt + minIntervalMs;
    const wait = startAt - now;
    if (wait <= 0) return;
    if (!signal) return delay(wait);
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, wait);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  return async (url) => {
    for (let attempt = 0; ; attempt++) {
      await reserveSlot(attempt === 0 ? 0 : minIntervalMs * 4 * attempt);
      signal?.throwIfAborted();
      const res = await base(url);
      if (res.status === 429 && attempt < max429Retries) {
        await res.discard?.().catch(() => undefined);
        continue;
      }
      return res;
    }
  };
}
