import { afterEach, describe, expect, it, vi } from 'vitest';
import { installRedaction, redactText, secretsFrom } from './redact.js';

const env = {
  DATABASE_URL:
    'postgres://us3r:p%40ssw0rd%21@ep-cool-1.eu-west-2.aws.neon.tech/app?sslmode=require',
  HEALTHCHECK_URL: 'https://hc-ping.com/0a1b2c3d-uuid',
  NTFY_TOPIC: 'my-private-topic',
};

afterEach(() => vi.restoreAllMocks());

describe('redaction', () => {
  it('collects the URL, both password forms, the user, the host, the ping URL and the topic', () => {
    const { plain, bounded } = secretsFrom(env);
    for (const expected of [
      env.DATABASE_URL,
      'p@ssw0rd!',
      'p%40ssw0rd%21',
      env.HEALTHCHECK_URL,
      env.NTFY_TOPIC,
    ]) {
      expect(plain).toContain(expected);
    }
    for (const expected of ['us3r', 'ep-cool-1.eu-west-2.aws.neon.tech']) {
      expect(bounded).toContain(expected);
    }
  });

  it("collects each load step's URL", () => {
    const { plain, bounded } = secretsFrom({
      DATABASE_URL_REFRESH: 'postgres://job_refresh:r3fresh-pw@ep-a.neon.tech/app',
      DATABASE_URL_THUMBS: 'postgres://job_thumbs:thumb5-pw@ep-a.neon.tech/app',
    });
    expect(plain).toEqual(expect.arrayContaining(['r3fresh-pw', 'thumb5-pw']));
    expect(bounded).toEqual(expect.arrayContaining(['job_refresh', 'job_thumbs']));
  });

  it('redacts what a db-layer retry warning would print', () => {
    const line =
      'lock: connect failed (connect ECONNREFUSED ep-cool-1.eu-west-2.aws.neon.tech:5432 for us3r); retry 1 in 1000ms';
    expect(redactText(line, secretsFrom(env))).toBe(
      'lock: connect failed (connect ECONNREFUSED [redacted]:5432 for [redacted]); retry 1 in 1000ms',
    );
  });

  it('wraps every console method until restored', () => {
    const seen: string[] = [];
    const warn = vi
      .spyOn(console, 'warn')
      .mockImplementation((line: string) => void seen.push(line));
    const restore = installRedaction(env);
    console.warn('pw %s for %s', 'p@ssw0rd!', 'us3r');
    restore();
    console.warn('p@ssw0rd!');

    expect(seen).toEqual(['pw [redacted] for [redacted]', 'p@ssw0rd!']);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('redacts the direct host a pooler URL connects to', () => {
    const pooled = {
      DATABASE_URL: 'postgres://us3r:p4ssw0rd@ep-cool-1-pooler.eu-west-2.aws.neon.tech/app',
    };
    const line =
      'connect ECONNREFUSED ep-cool-1.eu-west-2.aws.neon.tech:5432 via ep-cool-1-pooler.eu-west-2.aws.neon.tech';
    expect(redactText(line, secretsFrom(pooled))).toBe(
      'connect ECONNREFUSED [redacted]:5432 via [redacted]',
    );
  });

  it('replaces a short user only as a whole word', () => {
    const secrets = secretsFrom({ DATABASE_URL: 'postgres://app:p4ssw0rd@db.internal/app' });
    expect(
      redactText('apply the appendix: password authentication failed for user "app"', secrets),
    ).toBe('apply the appendix: password authentication failed for user "[redacted]"');
    expect(redactText('rapper app-db', secrets)).toBe('rapper app-db');
  });
});
