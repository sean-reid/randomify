/** A missing or malformed setting: the message alone says what to fix. */
export class ConfigError extends Error {}

export type Env = Readonly<Record<string, string | undefined>>;

/** Read a required env var, throwing when it is unset or empty. */
export function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(`${name} is required`);
  return value;
}

/** Read a non-negative integer env var, throwing on a malformed value
 * (bare Number('oops') -> NaN silently yields zero-work downstream). */
export function intEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`invalid ${name}: ${JSON.stringify(raw)} (want a non-negative integer)`);
  }
  return n;
}

/** Like intEnv but returns undefined when unset (for optional caps). */
export function optionalIntEnv(env: Env, name: string): number | undefined {
  const raw = env[name];
  if (raw == null || raw === '') return undefined;
  return intEnv(env, name, 0);
}
