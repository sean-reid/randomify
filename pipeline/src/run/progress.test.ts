import { describe, expect, it } from 'vitest';
import { progressMeter } from './progress.js';

describe('progressMeter', () => {
  it('logs at most once per interval with the size, share and rate', () => {
    let t = 0;
    const lines: string[] = [];
    const meter = progressMeter({
      label: 'download mbdump.tar.bz2',
      total: 400 * 1024 * 1024,
      intervalMs: 60_000,
      log: (l) => lines.push(l),
      now: () => t,
    });
    t = 30_000;
    meter.add(50 * 1024 * 1024);
    expect(lines).toEqual([]);
    t = 60_000;
    meter.add(50 * 1024 * 1024);
    t = 90_000;
    meter.add(100 * 1024 * 1024);
    expect(lines).toEqual(['download mbdump.tar.bz2: 100 MB of 400 MB (25%), 1.7 MB/s']);
    t = 120_000;
    meter.done();
    expect(lines.at(-1)).toBe('download mbdump.tar.bz2: 200 MB of 400 MB (50%), 1.7 MB/s');
  });

  it('leaves out the share when the size is unknown', () => {
    const lines: string[] = [];
    const meter = progressMeter({ label: 'x', log: (l) => lines.push(l), now: () => 2_000 });
    meter.add(3 * 1024 * 1024);
    meter.done();
    expect(lines).toEqual(['x: 3 MB, 0.0 MB/s']);
  });
});
