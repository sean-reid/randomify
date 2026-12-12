import { describe, expect, it } from 'vitest';
import { ConfigError, intEnv, optionalIntEnv, requireEnv } from './env.js';

describe('env helpers', () => {
  it('requires a non-empty value', () => {
    expect(requireEnv({ A: 'x' }, 'A')).toBe('x');
    expect(() => requireEnv({ A: '' }, 'A')).toThrow('A is required');
    expect(() => requireEnv({}, 'A')).toThrow(ConfigError);
  });

  it('reads integers with a fallback and rejects malformed values', () => {
    expect(intEnv({}, 'N', 7)).toBe(7);
    expect(intEnv({ N: '0' }, 'N', 7)).toBe(0);
    expect(() => intEnv({ N: 'oops' }, 'N', 7)).toThrow(ConfigError);
    expect(() => intEnv({ N: '-1' }, 'N', 7)).toThrow('invalid N');
    expect(optionalIntEnv({}, 'N')).toBeUndefined();
    expect(optionalIntEnv({ N: '5' }, 'N')).toBe(5);
  });
});
