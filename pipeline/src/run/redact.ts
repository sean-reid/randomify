import { format } from 'node:util';
import { directUrl } from './db.js';
import type { Env } from './env.js';

const MIN_PLAIN_LENGTH = 3;
const MIN_BOUNDED_LENGTH = 2;
/** DATABASE_URL and the load's per-step DATABASE_URL_<STEP>. */
const DATABASE_URL_NAME = /^DATABASE_URL(_[A-Z]+)?$/;
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface Secrets {
  /** Replaced wherever they appear. */
  plain: string[];
  /** Short, common-looking parts such as a user or host, replaced only as whole words. */
  bounded: string[];
}

/** Every string in the job's environment that must never reach a log line or a notification. */
export function secretsFrom(env: Env): Secrets {
  const plain = new Set<string>();
  const bounded = new Set<string>();
  const add = (into: Set<string>, min: number, value: string | undefined): void => {
    if (value && value.length >= min) into.add(value);
  };
  const addDatabaseUrl = (raw: string): void => {
    add(plain, MIN_PLAIN_LENGTH, raw);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    add(plain, MIN_PLAIN_LENGTH, url.password);
    add(plain, MIN_PLAIN_LENGTH, decoded(url.password));
    add(plain, MIN_PLAIN_LENGTH, encodeURIComponent(decoded(url.password)));
    for (const user of [url.username, decoded(url.username)])
      add(bounded, MIN_BOUNDED_LENGTH, user);
    add(bounded, MIN_BOUNDED_LENGTH, url.hostname);
    add(bounded, MIN_BOUNDED_LENGTH, url.host);
  };
  for (const [name, value] of Object.entries(env)) {
    if (!value || !DATABASE_URL_NAME.test(name)) continue;
    addDatabaseUrl(value);
    addDatabaseUrl(directUrl(value));
  }
  add(plain, MIN_PLAIN_LENGTH, env.HEALTHCHECK_URL);
  add(plain, MIN_PLAIN_LENGTH, env.NTFY_TOPIC);
  if (env.NTFY_TOPIC) add(plain, MIN_PLAIN_LENGTH, encodeURIComponent(env.NTFY_TOPIC));
  const longestFirst = (a: string, b: string): number => b.length - a.length;
  return { plain: [...plain].sort(longestFirst), bounded: [...bounded].sort(longestFirst) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(text: string, secrets: Secrets): string {
  let out = text;
  for (const secret of secrets.plain) out = out.replaceAll(secret, '[redacted]');
  for (const secret of secrets.bounded) {
    out = out.replace(
      new RegExp(`(?<![\\w-])${escapeRegExp(secret)}(?![\\w-])`, 'g'),
      '[redacted]',
    );
  }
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
