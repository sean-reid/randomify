import { format } from 'node:util';
import type { Env } from './env.js';

const MIN_SECRET_LENGTH = 3;
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Every string in the job's environment that must never reach a log line or a notification. */
export function secretsFrom(env: Env): string[] {
  const found = new Set<string>();
  const add = (value: string | undefined): void => {
    if (value && value.length >= MIN_SECRET_LENGTH) found.add(value);
  };
  const addUrl = (raw: string | undefined, parts: boolean): void => {
    if (!raw) return;
    add(raw);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (!parts) return;
    for (const part of [url.password, url.username]) {
      add(part);
      add(decoded(part));
      add(encodeURIComponent(decoded(part)));
    }
    add(url.hostname);
    add(url.host);
  };
  addUrl(env.DATABASE_URL, true);
  addUrl(env.HEALTHCHECK_URL, false);
  add(env.NTFY_TOPIC);
  if (env.NTFY_TOPIC) add(encodeURIComponent(env.NTFY_TOPIC));
  return [...found].sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.replaceAll(secret, '[redacted]');
  return out;
}

/**
 * Route every console line through one redactor, so a secret in any caller's
 * message, including connection retries logged by the db layer, never prints.
 * Returns a function that restores the original console.
 */
export function installRedaction(env: Env): () => void {
  const secrets = secretsFrom(env);
  const originals = CONSOLE_METHODS.map((method) => console[method]);
  CONSOLE_METHODS.forEach((method, i) => {
    const original = originals[i]!;
    console[method] = (...args: unknown[]) => original(redactText(format(...args), secrets));
  });
  return () => {
    CONSOLE_METHODS.forEach((method, i) => {
      console[method] = originals[i]!;
    });
  };
}
