/** How a job ended without throwing: ran to completion, found its lock held, or stopped early. */
export type JobResult = 'done' | 'skipped' | 'stopped';

export interface JobRuntime {
  /** Aborts when the job should stop at its next checkpoint. */
  signal?: AbortSignal;
  /** Called after each checkpoint, for a liveness ping. */
  heartbeat?: () => Promise<void>;
  /** Called when the job lock is lost. Defaults to exiting the process. */
  onLost?: (error: Error) => void;
}

/** Fire-and-forget liveness ping that never throws. */
export function pingUrl(url: string | undefined): () => Promise<void> {
  return async () => {
    if (!url) return;
    try {
      await fetch(url, { signal: AbortSignal.timeout(10_000) });
    } catch {
      // A dropped liveness ping must never fail the job.
    }
  };
}

/** A failure a later run is expected to get past, such as a lock held by a stalled session. */
export class TransientJobError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransientJobError';
  }
}
