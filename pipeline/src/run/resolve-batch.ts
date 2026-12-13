import type { PlatformId } from '@randomify/shared';
import type { NormalizedRecording } from '../ingest/ingest.js';
import { resolvePlatform } from '../resolvers/resolve.js';
import type { Fingerprint, PlatformResolver, Resolution } from '../resolvers/types.js';
import {
  evaluateHealth,
  type Baseline,
  type HealthVerdict,
  type RunMetrics,
} from '../resolvers/health.js';
import { mapWithConcurrency } from './concurrency.js';

/**
 * Permanent cache of resolved links, keyed by ISRC + platform. Async so it can
 * be backed by Postgres (persisting across runs) as well as by memory.
 */
export interface ResolutionCache {
  get(isrc: string, platform: PlatformId): Promise<Resolution | undefined>;
  set(isrc: string, platform: PlatformId, resolution: Resolution): Promise<void>;
  /** Optionally warm the cache for a batch of ISRCs in one round-trip. */
  preload?(isrcs: readonly string[]): Promise<void>;
  /** Optionally persist buffered writes in one round-trip. */
  flush?(): Promise<void>;
}

export class InMemoryResolutionCache implements ResolutionCache {
  private readonly map = new Map<string, Resolution>();
  private key(isrc: string, platform: PlatformId): string {
    return `${isrc}\u0000${platform}`;
  }
  get(isrc: string, platform: PlatformId): Promise<Resolution | undefined> {
    return Promise.resolve(this.map.get(this.key(isrc, platform)));
  }
  set(isrc: string, platform: PlatformId, resolution: Resolution): Promise<void> {
    this.map.set(this.key(isrc, platform), resolution);
    return Promise.resolve();
  }
}

export interface ResolveAllOptions {
  cache?: ResolutionCache;
  concurrency?: number;
  baselines?: ReadonlyMap<PlatformId, Baseline>;
  /** Stop starting new recordings once aborted; those already in flight finish. */
  signal?: AbortSignal;
}

export interface ResolveAllResult {
  resolutionsByRecording: Map<string, Resolution[]>;
  metricsByPlatform: Map<PlatformId, RunMetrics>;
  healthByPlatform: Map<PlatformId, HealthVerdict>;
}

function toFingerprint(recording: NormalizedRecording): Fingerprint {
  return {
    isrc: recording.isrc,
    artist: recording.artist,
    title: recording.title,
    album: recording.releaseTitle,
    durationMs: recording.durationMs,
  };
}

function emptyMetrics(): RunMetrics {
  return { attempts: 0, exactHits: 0, fallbacks: 0, errors: 0, canaryPass: 0, canaryTotal: 0 };
}

/**
 * Resolve every recording across every platform resolver. Exact ISRC matches
 * are cached permanently so re-runs only touch what is new, which is how the
 * population grows. Returns per-recording resolutions plus per-platform metrics
 * and health verdicts. When `signal` aborts, only the recordings resolved so
 * far appear in the result.
 */
export async function resolveAll(
  recordings: readonly NormalizedRecording[],
  resolvers: readonly PlatformResolver[],
  options: ResolveAllOptions = {},
): Promise<ResolveAllResult> {
  const cache = options.cache;
  const metricsByPlatform = new Map<PlatformId, RunMetrics>();
  for (const resolver of resolvers) metricsByPlatform.set(resolver.platform, emptyMetrics());

  // Warm the cache for the whole batch in one round-trip so resolution does not
  // hit the database once per recording (the dominant cost on a remote DB).
  const isrcs = recordings.map((r) => r.isrc).filter((v): v is string => Boolean(v));
  if (cache?.preload) await cache.preload(isrcs);

  const entries = await mapWithConcurrency(
    recordings,
    options.concurrency ?? 4,
    async (recording) => {
      const fingerprint = toFingerprint(recording);
      const resolutions: Resolution[] = [];

      for (const resolver of resolvers) {
        const metrics = metricsByPlatform.get(resolver.platform)!;
        metrics.attempts += 1;

        const cached = fingerprint.isrc
          ? await cache?.get(fingerprint.isrc, resolver.platform)
          : undefined;
        const resolution = cached ?? (await resolvePlatform(resolver, fingerprint));

        if (resolution.kind === 'exact') {
          metrics.exactHits += 1;
          if (!cached && fingerprint.isrc)
            await cache?.set(fingerprint.isrc, resolver.platform, resolution);
        } else {
          metrics.fallbacks += 1;
        }
        resolutions.push(resolution);
      }

      return [recording.recordingId, resolutions] as const;
    },
    options.signal,
  );

  // Persist all newly resolved links in one round-trip.
  if (cache?.flush) await cache.flush();

  const healthByPlatform = new Map<PlatformId, HealthVerdict>();
  for (const [platform, metrics] of metricsByPlatform) {
    healthByPlatform.set(
      platform,
      evaluateHealth(metrics, options.baselines?.get(platform) ?? null),
    );
  }

  return {
    resolutionsByRecording: new Map(entries),
    metricsByPlatform,
    healthByPlatform,
  };
}
