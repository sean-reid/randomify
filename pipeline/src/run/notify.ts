const PING_TIMEOUT_MS = 10_000;
const PING_TRIES = 3;
const PING_RETRY_DELAY_MS = 500;

export type PingKind = 'start' | 'success' | 'fail';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Send one request, trying up to three times. A failure is logged without the
 * URL, which is a secret, and never thrown.
 */
async function sendWithRetry(label: string, url: string, init: RequestInit): Promise<void> {
  for (let attempt = 1; attempt <= PING_TRIES; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
      await res.body?.cancel();
      if (res.ok) return;
      console.warn(`${label}: HTTP ${res.status} (try ${attempt}/${PING_TRIES})`);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      console.warn(`${label}: ${name} (try ${attempt}/${PING_TRIES})`);
    }
    if (attempt < PING_TRIES) await sleep(PING_RETRY_DELAY_MS * attempt);
  }
}

/** Ping a healthchecks.io-style URL: `/start`, `/fail`, or the bare URL for success. */
export async function pingHealthcheck(baseUrl: string | undefined, kind: PingKind): Promise<void> {
  if (!baseUrl) return;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    console.warn('healthcheck: HEALTHCHECK_URL is not a valid URL');
    return;
  }
  if (kind !== 'success') url.pathname = `${url.pathname.replace(/\/+$/, '')}/${kind}`;
  await sendWithRetry(`healthcheck ${kind}`, url.toString(), { method: 'POST' });
}

/** Push a notification to an ntfy topic. */
export async function notifyFailure(
  topic: string | undefined,
  server: string,
  title: string,
  message: string,
): Promise<void> {
  if (!topic) return;
  let url: URL;
  try {
    url = new URL(`${server.replace(/\/+$/, '')}/${encodeURIComponent(topic)}`);
  } catch {
    console.warn('ntfy: NTFY_SERVER is not a valid URL');
    return;
  }
  await sendWithRetry('ntfy', url.toString(), {
    method: 'POST',
    headers: { Title: title, Priority: 'high', Tags: 'warning' },
    body: message,
  });
}
