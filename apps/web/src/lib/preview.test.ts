import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPreview } from './preview.js';

const URL = 'https://api.test/preview/1';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('checkPreview', () => {
  it('reads an opaque redirect as live', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ type: 'opaqueredirect', ok: false, status: 0 });
    vi.stubGlobal('fetch', fetchMock);
    await expect(checkPreview(URL)).resolves.toBe('live');
    expect(fetchMock).toHaveBeenCalledWith(URL, { redirect: 'manual' });
  });

  it.each([
    [404, 'dead'],
    [400, 'dead'],
    [429, 'failed'],
    [502, 'failed'],
  ])('reads a %i as %s', async (status, state) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    await expect(checkPreview(URL)).resolves.toBe(state);
  });

  it('reads a network error as failed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Load failed')));
    await expect(checkPreview(URL)).resolves.toBe('failed');
  });
});
