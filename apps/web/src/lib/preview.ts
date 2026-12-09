/** live: plays. dead: this track has no clip. failed: the lookup itself broke. */
export type PreviewState = 'live' | 'dead' | 'failed';

/** Failed lookups allowed in one shuffle before giving up on previews. */
export const MAX_PREVIEW_FAILURES = 3;

export const PREVIEWS_DOWN_MESSAGE =
  'Song previews are unavailable right now. Try again in a few minutes.';

/**
 * Preflight a preview. The manual redirect keeps the browser from following a
 * live one to the Deezer CDN, so it resolves to an opaque redirect.
 */
export async function checkPreview(url: string): Promise<PreviewState> {
  try {
    const res = await fetch(url, { redirect: 'manual' });
    if (res.type === 'opaqueredirect' || res.ok) return 'live';
    return res.status === 429 || res.status >= 500 ? 'failed' : 'dead';
  } catch {
    return 'failed';
  }
}
