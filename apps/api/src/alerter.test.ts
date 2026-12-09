import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushNtfy } from './alerter.js';

const TOPIC = 'secret-topic';

describe('pushNtfy', () => {
  const logged = vi.fn();

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(logged);
  });

  afterEach(() => {
    expect(JSON.stringify(logged.mock.calls)).not.toContain(TOPIC);
    logged.mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('logs nothing when the push is accepted', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await pushNtfy({ NTFY_TOPIC: TOPIC }, 'title', 'message');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logged).not.toHaveBeenCalled();
  });

  it('logs a missing topic and sends nothing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await pushNtfy({}, 'title', 'message');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith('alert not sent, NTFY_TOPIC is unset:', 'title');
  });

  it('logs the status of a rejected push', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 429 })));
    await pushNtfy({ NTFY_TOPIC: TOPIC }, 'title', 'message');
    expect(logged).toHaveBeenCalledWith('alert rejected by ntfy:', 429, 'title');
  });

  it('logs a thrown push without its URL and does not rethrow', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError(`no route to ${TOPIC}`)));
    await pushNtfy({ NTFY_TOPIC: TOPIC }, 'title', 'message');
    expect(logged).toHaveBeenCalledWith('alert push threw:', 'TypeError', 'title');
  });
});
