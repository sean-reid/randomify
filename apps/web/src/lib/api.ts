import {
  filtersToParams,
  type ArtistHit,
  type FacetCatalog,
  type SpinFilters,
  type SpinResponse,
} from '@randomify/shared';
import type { RecentArtists } from './recent.js';

/** The environment's API base, inlined at build time (see vite.config.ts). */
declare const __RANDOMIFY_API__: string;

/** Dev API for preview deployments (*.workers.dev) and other non-environment hosts. */
const DEV_API = 'https://api.dev.randomify.net';

/**
 * Resolve the API base. Production, staging, and dev builds bake in their own
 * `PUBLIC_RANDOMIFY_API` at build time, so there is no runtime guessing. Local
 * dev hits the local Worker; preview builds fall back to the dev API.
 */
export function resolveApiBase(): string {
  const configured = typeof __RANDOMIFY_API__ === 'string' ? __RANDOMIFY_API__ : '';
  if (configured) return configured;
  if (typeof location !== 'undefined') {
    const { hostname } = location;
    if (hostname === 'localhost' || hostname === '127.0.0.1') return 'http://localhost:8787';
  }
  return DEV_API;
}

/** Append query params to a path, omitting the `?` when there are none. */
function withParams(path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
}

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 300;
const MAX_RETRY_AFTER_MS = 5000;
/** Rate limiting and gateway errors are worth another attempt; other statuses are answers. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export const NETWORK_ERROR_MESSAGE =
  'Could not reach randomify. Check your connection and try again.';
export const BUSY_MESSAGE = 'randomify is busy right now. Try again in a moment.';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

/** Milliseconds requested by a Retry-After header in seconds, capped; null when absent. */
function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (raw === null || raw.trim() === '') return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * Fetch with a bounded retry. A phone that wakes or changes networks often fails
 * its first request at the network layer, and one more attempt usually succeeds.
 * Gives up after MAX_ATTEMPTS and reports a network failure in plain words.
 */
async function fetchWithRetry(url: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= MAX_ATTEMPTS;
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      if (init.signal?.aborted) throw err;
      if (last) throw new Error(NETWORK_ERROR_MESSAGE, { cause: err });
      await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1), init.signal ?? undefined);
      continue;
    }
    if (!RETRY_STATUSES.has(res.status)) return res;
    if (last) throw new Error(BUSY_MESSAGE);
    await sleep(
      retryAfterMs(res) ?? BASE_BACKOFF_MS * 2 ** (attempt - 1),
      init.signal ?? undefined,
    );
  }
}

/**
 * Fetch one random song, excluding recently seen artists and honoring any active
 * filters. Resolves null when filters are set but nothing matches (the API
 * returns 200 with a null song), so the caller can prompt to loosen filters
 * rather than treat it as an error.
 */
export async function spin(
  recent: RecentArtists,
  filters: SpinFilters = {},
  signal?: AbortSignal,
): Promise<SpinResponse | null> {
  const params = filtersToParams(filters);
  const exclude = recent.toParam();
  if (exclude) params.exclude = exclude;
  const res = await fetchWithRetry(withParams(`${resolveApiBase()}/spin`, params), { signal });
  if (!res.ok) throw new Error(`spin request failed (${res.status})`);
  const data = (await res.json()) as { song: SpinResponse['song'] | null } & SpinResponse;
  return data.song ? data : null;
}

/** Available filter values per dimension, narrowed by the active filters. */
export async function fetchFacets(
  filters: SpinFilters = {},
  signal?: AbortSignal,
): Promise<FacetCatalog> {
  const res = await fetchWithRetry(
    withParams(`${resolveApiBase()}/facets`, filtersToParams(filters)),
    { signal },
  );
  if (!res.ok) throw new Error(`facets request failed (${res.status})`);
  return (await res.json()) as FacetCatalog;
}

/** Search artists by name fragment, restricted to those matching the filters. */
export async function searchArtists(
  query: string,
  filters: SpinFilters = {},
  signal?: AbortSignal,
): Promise<ArtistHit[]> {
  const params = filtersToParams(filters);
  params.q = query;
  const res = await fetchWithRetry(withParams(`${resolveApiBase()}/artists`, params), { signal });
  if (!res.ok) throw new Error(`artists request failed (${res.status})`);
  return (await res.json()) as ArtistHit[];
}
