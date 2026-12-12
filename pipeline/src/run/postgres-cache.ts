import type { LinkKind, PlatformId } from '@randomify/shared';
import { bulkUpsert } from '../corpus/bulk.js';
import {
  addMissingColumns,
  applyCreates,
  type ColumnMigration,
  type SqlClient,
} from '../corpus/export.js';
import type { Resolution } from '../resolvers/types.js';
import type { ResolutionCache } from './resolve-batch.js';

/**
 * Resolution cache stored in Postgres so resolved links persist across pipeline
 * runs (its own table, never truncated by the corpus export).
 *
 * Buffered to avoid per-recording round-trips to a remote database: `preload`
 * warms an in-memory map for a batch of ISRCs in one query, `get`/`set` work in
 * memory during resolution, and `flush` writes all new entries in one batched
 * upsert. This is the difference between thousands of serial round-trips and two.
 */
const CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS resolution_cache (
  isrc          TEXT NOT NULL,
  platform      TEXT NOT NULL,
  url           TEXT NOT NULL,
  kind          TEXT NOT NULL,
  confidence    DOUBLE PRECISION NOT NULL,
  strategy      TEXT,
  preview_url   TEXT,
  cover_art_url TEXT,
  year          INTEGER,
  resolved_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (isrc, platform)
);
`;

// Bring forward a cache created before preview/cover/year were stored.
const CACHE_MIGRATIONS: ColumnMigration[] = [
  {
    column: 'preview_url',
    sql: 'ALTER TABLE resolution_cache ADD COLUMN IF NOT EXISTS preview_url TEXT',
  },
  {
    column: 'cover_art_url',
    sql: 'ALTER TABLE resolution_cache ADD COLUMN IF NOT EXISTS cover_art_url TEXT',
  },
  { column: 'year', sql: 'ALTER TABLE resolution_cache ADD COLUMN IF NOT EXISTS year INTEGER' },
];

const PRELOAD_CHUNK = 5000;

/** Create the cache table if it does not exist, then apply column migrations. */
export async function applyCacheSchema(client: SqlClient): Promise<void> {
  await applyCreates(client, CACHE_SCHEMA);
  await addMissingColumns(client, 'resolution_cache', CACHE_MIGRATIONS);
}

export class PostgresResolutionCache implements ResolutionCache {
  private readonly loaded = new Map<string, Resolution>();
  private readonly pending = new Map<
    string,
    { isrc: string; platform: PlatformId; res: Resolution }
  >();

  constructor(private readonly client: SqlClient) {}

  private key(isrc: string, platform: PlatformId): string {
    return `${isrc} ${platform}`;
  }

  /** Load cached resolutions for the given ISRCs into memory, in chunks. */
  async preload(isrcs: readonly string[]): Promise<void> {
    const unique = [...new Set(isrcs)];
    for (let i = 0; i < unique.length; i += PRELOAD_CHUNK) {
      const chunk = unique.slice(i, i + PRELOAD_CHUNK);
      const { rows } = await this.client.query(
        `SELECT isrc, platform, url, kind, confidence, strategy, preview_url, cover_art_url, year
         FROM resolution_cache WHERE isrc = ANY($1)`,
        [chunk],
      );
      for (const row of rows) {
        this.loaded.set(this.key(String(row.isrc), row.platform as PlatformId), {
          platform: row.platform as PlatformId,
          url: String(row.url),
          kind: row.kind as LinkKind,
          confidence: Number(row.confidence),
          strategy: row.strategy == null ? null : String(row.strategy),
          previewUrl: row.preview_url == null ? null : String(row.preview_url),
          coverArtUrl: row.cover_art_url == null ? null : String(row.cover_art_url),
          year: row.year == null ? null : Number(row.year),
        });
      }
    }
  }

  get(isrc: string, platform: PlatformId): Promise<Resolution | undefined> {
    return Promise.resolve(this.loaded.get(this.key(isrc, platform)));
  }

  set(isrc: string, platform: PlatformId, resolution: Resolution): Promise<void> {
    const k = this.key(isrc, platform);
    this.loaded.set(k, resolution);
    this.pending.set(k, { isrc, platform, res: resolution });
    return Promise.resolve();
  }

  /** Upsert all buffered resolutions with one array-bound statement per chunk. */
  async flush(): Promise<void> {
    const rows = [...this.pending.values()];
    this.pending.clear();
    await bulkUpsert(
      this.client,
      'resolution_cache',
      [
        { name: 'isrc', type: 'text' },
        { name: 'platform', type: 'text' },
        { name: 'url', type: 'text' },
        { name: 'kind', type: 'text' },
        { name: 'confidence', type: 'double precision' },
        { name: 'strategy', type: 'text' },
        { name: 'preview_url', type: 'text' },
        { name: 'cover_art_url', type: 'text' },
        { name: 'year', type: 'int' },
      ],
      rows.map(({ isrc, platform, res }) => [
        isrc,
        platform,
        res.url,
        res.kind,
        res.confidence,
        res.strategy,
        res.previewUrl ?? null,
        res.coverArtUrl ?? null,
        res.year ?? null,
      ]),
      'isrc, platform',
      'resolved_at = now()',
    );
  }
}
