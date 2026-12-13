const MB = 1024 * 1024;

export interface ProgressMeter {
  /** Count bytes. */
  add(bytes: number): void;
  /** Log the final total and stop. */
  done(): void;
  /** Stop without a final line, on a failure the caller reports itself. */
  stop(): void;
}

export interface MeterOptions {
  label: string;
  /** Size in bytes when known, for a percentage. */
  total?: number;
  intervalMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}

function line(label: string, bytes: number, total: number | undefined, ms: number): string {
  const rate = ms > 0 ? (bytes / MB / (ms / 1000)).toFixed(1) : '0.0';
  const share = total
    ? ` of ${(total / MB).toFixed(0)} MB (${((bytes / total) * 100).toFixed(0)}%)`
    : '';
  return `${label}: ${(bytes / MB).toFixed(0)} MB${share}, ${rate} MB/s`;
}

/**
 * Byte counter that logs its total and rate on a timer, so a long step shows
 * its progress in the log and a stalled one shows the count stopped moving.
 */
export function progressMeter(opts: MeterOptions): ProgressMeter {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;
  const started = now();
  let bytes = 0;
  const report = (): void => log(line(opts.label, bytes, opts.total, now() - started));
  const timer = setInterval(report, opts.intervalMs ?? 60_000);
  timer.unref();
  return {
    add(n) {
      bytes += n;
    },
    done() {
      clearInterval(timer);
      report();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
