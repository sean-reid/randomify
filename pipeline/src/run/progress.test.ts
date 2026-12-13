import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { progressMeter } from './progress.js';

const MB = 1024 * 1024;

describe('progressMeter', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('logs size, share and rate each interval, including while no bytes arrive', () => {
    const lines: string[] = [];
    const meter = progressMeter({
      label: 'download mbdump.tar.bz2',
      total: 400 * MB,
      intervalMs: 60_000,
      log: (l) => lines.push(l),
    });
    meter.add(60 * MB);
    vi.advanceTimersByTime(59_999);
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(60_000);
    expect(lines).toEqual([
      'download mbdump.tar.bz2: 60 MB of 400 MB (15%), 1.0 MB/s',
      'download mbdump.tar.bz2: 60 MB of 400 MB (15%), 0.5 MB/s',
    ]);
    meter.add(180 * MB);
    meter.done();
    expect(lines.at(-1)).toBe('download mbdump.tar.bz2: 240 MB of 400 MB (60%), 2.0 MB/s');
    vi.advanceTimersByTime(600_000);
    expect(lines).toHaveLength(3);
  });

  it('leaves out the share when the size is unknown', () => {
    const lines: string[] = [];
    const meter = progressMeter({ label: 'x', log: (l) => lines.push(l) });
    meter.add(30 * MB);
    vi.advanceTimersByTime(10_000);
    meter.done();
    expect(lines).toEqual(['x: 30 MB, 3.0 MB/s']);
  });

  it('stops quietly', () => {
    const lines: string[] = [];
    const meter = progressMeter({ label: 'x', intervalMs: 1_000, log: (l) => lines.push(l) });
    meter.stop();
    vi.advanceTimersByTime(10_000);
    expect(lines).toEqual([]);
  });
});
