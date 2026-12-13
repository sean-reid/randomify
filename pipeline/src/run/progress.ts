const MB = 1024 * 1024;

export interface ProgressMeter {
  /** Count bytes; logs at most once per interval. */
  add(bytes: number): void;
  /** Log the final total. */
  done(): void;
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

/** Byte counter that reports throughput, so a long silent step shows its rate in the log. */
export function progressMeter(opts: MeterOptions): ProgressMeter {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;
  const interval = opts.intervalMs ?? 60_000;
  const started = now();
  let last = started;
  let bytes = 0;
  return {
    add(n) {
      bytes += n;
      const t = now();
      if (t - last >= interval) {
        last = t;
        log(line(opts.label, bytes, opts.total, t - started));
      }
    },
    done() {
      log(line(opts.label, bytes, opts.total, now() - started));
    },
  };
}
