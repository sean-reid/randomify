import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUSY_MESSAGE, NETWORK_ERROR_MESSAGE, spin } from './api.js';
import { RecentArtists } from './recent.js';

const SONG_BODY = { song: null, facet: 'genre' };

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('spin retry', () => {
  it('retries a network failure and returns the second response', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(json(SONG_BODY));
    vi.stubGlobal('fetch', fetchMock);

    await expect(spin(new RecentArtists())).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honors Retry-After on a 429 before retrying', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(json(SONG_BODY));
    vi.stubGlobal('fetch', fetchMock);

    await expect(spin(new RecentArtists())).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('backs off before retrying a retryable status without Retry-After', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(json(SONG_BODY));
    vi.stubGlobal('fetch', fetchMock);

    const started = Date.now();
    await expect(spin(new RecentArtists())).resolves.toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows a busy message when a retryable status persists', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(spin(new RecentArtists())).rejects.toThrow(BUSY_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a client error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(spin(new RecentArtists())).rejects.toThrow('spin request failed (404)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after three network failures with a plain message', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Load failed'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(spin(new RecentArtists())).rejects.toThrow(NETWORK_ERROR_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
