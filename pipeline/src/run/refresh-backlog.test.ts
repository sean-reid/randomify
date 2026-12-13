import { describe, expect, it } from 'vitest';
import { spillDirectory } from './refresh-backlog.js';

describe('spillDirectory', () => {
  it('sits beside the extracted tables inside the refresh scratch', () => {
    expect(spillDirectory('/scratch/refresh/mbdump')).toBe('/scratch/refresh/duckdb-tmp');
  });
});
