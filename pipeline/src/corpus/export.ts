import type { LinkKind, PlatformId } from '@randomify/shared';
import { bulkUpsert, toPgArray, type BulkColumn } from './bulk.js';
import { BASE_SCHEMA_SQL, CORPUS_TABLES, SCHEMA_SQL, WEIGHT_SCHEMA_SQL } from './schema.js';
import type { CorpusWeights } from './weights.js';
import type { FacetCatalogRow, SampleRecordingRow } from './sample.js';

/** Minimal Postgres client surface, satisfied by node-postgres and PGlite. */
export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  /**
   * Optionally run `fn` inside a transaction pinned to a single connection. A
   * pooled client MUST implement this so BEGIN/COMMIT do not scatter across
   * connections; a single-connection client (one node-postgres Client, PGlite)
   * may omit it and `withTransaction` falls back to issuing BEGIN/COMMIT inline.
   */
  transaction?<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}

/**
 * Run `fn` as a transaction. With a pooled client this pins one connection (so
 * the whole BEGIN..COMMIT runs on it); otherwise it brackets `fn` with inline
 * BEGIN/COMMIT and rolls back on error.
 */
export async function withTransaction<T>(
  client: SqlClient,
  fn: (tx: SqlClient) => Promise<T>,
): Promise<T> {
  if (client.transaction) return client.transaction(fn);
  await client.query('BEGIN');
  try {
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export interface CorpusArtist {
  id: string;
  name: string;
  country: string | null;
}
export interface CorpusReleaseGroup {
  id: string;
  artistId: string;
  title: string;
  year: number | null;
}
export interface CorpusRecording {
  id: string;
  artistId: string;
  releaseGroupId: string;
  title: string;
  isrc: string | null;
  durationMs: number | null;
  year: number | null;
  language: string | null;
  coverArtUrl: string | null;
  previewUrl: string | null;
  genres: string[];
}
export interface CorpusLink {
  recordingId: string;
  platform: PlatformId;
  url: string;
  kind: LinkKind;
  confidence: number;
}

export interface ServingRows {
  artists: CorpusArtist[];
  releaseGroups: CorpusReleaseGroup[];
  recordings: CorpusRecording[];
  links: CorpusLink[];
}

export interface CorpusData extends ServingRows {
  weights: CorpusWeights;
  sampleRecordings: SampleRecordingRow[];
  facetCatalog: FacetCatalogRow[];
}

/**
 * Add columns introduced after a table's first creation, so an existing
 * database is brought up to date in place (CREATE TABLE IF NOT EXISTS never
 * alters an existing table). Keep these idempotent.
 */
const SCHEMA_MIGRATIONS: ColumnMigration[] = [
  {
    column: 'cover_art_url',
    sql: 'ALTER TABLE recording ADD COLUMN IF NOT EXISTS cover_art_url TEXT',
  },
  {
    column: 'preview_url',
    sql: 'ALTER TABLE recording ADD COLUMN IF NOT EXISTS preview_url TEXT',
  },
  {
    column: 'cover_thumb',
    sql: 'ALTER TABLE recording ADD COLUMN IF NOT EXISTS cover_thumb TEXT',
  },
];

export interface ColumnMigration {
  column: string;
  sql: string;
}

/** Run only the migrations whose column is missing, so a current database never
 * takes an AccessExclusive lock; the lock wait is bounded. */
export async function addMissingColumns(
  client: SqlClient,
  table: string,
  migrations: readonly ColumnMigration[],
): Promise<void> {
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = $1 AND table_schema = current_schema()`,
    [table],
  );
  const present = new Set(rows.map((r) => String(r.column_name)));
  const missing = migrations.filter((m) => !present.has(m.column));
  if (missing.length === 0) return;
  await withTransaction(client, async (tx) => {
    await tx.query("SET LOCAL lock_timeout = '5s'");
    for (const migration of missing) await tx.query(migration.sql);
  });
}

/**
 * Best-effort accelerators that some engines lack. The artist typeahead uses a
 * case-insensitive substring ILIKE; a pg_trgm GIN index makes it fast in
 * production (Neon), but PGlite has no pg_trgm, and the query is still correct
 * without the index (just a scan). So these are applied but tolerated to fail.
 */
const TRIGRAM_INDEX =
  'CREATE INDEX IF NOT EXISTS artist_name_trgm ON artist USING gin (name gin_trgm_ops)';

async function applyTrigramIndex(client: SqlClient): Promise<void> {
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM pg_extension WHERE extname = 'pg_trgm') AS installed,
            (SELECT count(*) FROM pg_available_extensions WHERE name = 'pg_trgm') AS available`,
  );
  if (Number(rows[0]?.available) === 0) return;
  try {
    if (Number(rows[0]?.installed) === 0) await client.query('CREATE EXTENSION pg_trgm');
    await applyCreates(client, TRIGRAM_INDEX);
  } catch {
    // Not permitted to install the extension; the ILIKE search still works unindexed.
  }
}

const CREATE_HEAD = /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+IF NOT EXISTS\s+([^\s(]+)/i;
const BARE_NAME = /^[a-z_][a-z0-9_]*$/;

/** The relation a CREATE statement makes, or undefined for any other statement. */
function createdRelation(statement: string): string | undefined {
  if (!/^CREATE\b/i.test(statement)) return undefined;
  const name = CREATE_HEAD.exec(statement)?.[1];
  if (name === undefined) throw new Error(`cannot classify: ${statement.slice(0, 60)}`);
  if (!BARE_NAME.test(name)) {
    throw new Error(`relation names must be bare lowercase identifiers, got ${name}`);
  }
  return name;
}

/**
 * Run a DDL script, skipping each CREATE TABLE / CREATE INDEX whose relation
 * already exists: even an IF NOT EXISTS index build locks its table first, so
 * a rerun could queue behind a long writer and block everyone behind it.
 * Changing an existing index's definition needs a new name.
 */
export async function applyCreates(client: SqlClient, script: string): Promise<void> {
  const statements = statementsOf(script);
  const names = statements.flatMap((s) => createdRelation(s) ?? []);
  const { rows } = await client.query(
    `SELECT relname FROM pg_class
     WHERE relnamespace = current_schema()::regnamespace AND relname = ANY($1)`,
    [names],
  );
  const present = new Set(rows.map((r) => String(r.relname)));
  for (const statement of statements) {
    const name = createdRelation(statement);
    if (name === undefined || !present.has(name)) await client.query(statement);
  }
}

function semicolonInString(sql: string): boolean {
  let inString = false;
  for (const ch of sql) {
    if (ch === "'") inString = !inString;
    else if (ch === ';' && inString) return true;
  }
  return false;
}

/** Split a DDL script into statements for clients that reject multi-statement
 * queries. Refuses anything a split on semicolons could mis-cut. */
export function statementsOf(sql: string): string[] {
  if (/--|\/\*|\$\$|"/.test(sql) || semicolonInString(sql)) {
    throw new Error('DDL scripts may not hold comments, double quotes, $$, or a ; inside a string');
  }
  return sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Create the weight index tables in whatever schema is first on the
 * search_path. */
export async function applyWeightSchema(client: SqlClient): Promise<void> {
  for (const statement of statementsOf(WEIGHT_SCHEMA_SQL)) await client.query(statement);
}

/**
 * Create the corpus tables if they do not exist, then apply column migrations.
 * With `weightsElsewhere` the weight tables are left alone: they live in a
 * schema job_weights owns, and recreating them in public would shadow them.
 */
export async function applySchema(client: SqlClient, weightsElsewhere = false): Promise<void> {
  await applyCreates(client, weightsElsewhere ? BASE_SCHEMA_SQL : SCHEMA_SQL);
  await addMissingColumns(client, 'recording', SCHEMA_MIGRATIONS);
  await applyTrigramIndex(client);
}

/** Bulk INSERT into a freshly-truncated table via array-bound `unnest`. */
function insertRows(
  client: SqlClient,
  table: string,
  columns: BulkColumn[],
  rows: readonly unknown[][],
): Promise<void> {
  return bulkUpsert(client, table, columns, rows);
}

/**
 * Rebuild the whole serving corpus in a single transaction: truncate every
 * table and reload it. TRUNCATE takes an exclusive lock, so readers wait until
 * the commit; this is for full loads, not the daily weight rebuild.
 */
export async function exportCorpus(client: SqlClient, data: CorpusData): Promise<void> {
  await withTransaction(client, async (tx) => {
    await tx.query(`TRUNCATE ${CORPUS_TABLES.join(', ')}`);

    await insertRows(
      tx,
      'artist',
      [
        { name: 'id', type: 'text' },
        { name: 'name', type: 'text' },
        { name: 'country', type: 'text' },
      ],
      data.artists.map((a) => [a.id, a.name, a.country]),
    );
    await insertRows(
      tx,
      'release_group',
      [
        { name: 'id', type: 'text' },
        { name: 'artist_id', type: 'text' },
        { name: 'title', type: 'text' },
        { name: 'year', type: 'int' },
      ],
      data.releaseGroups.map((rg) => [rg.id, rg.artistId, rg.title, rg.year]),
    );
    await insertRows(
      tx,
      'recording',
      [
        { name: 'id', type: 'text' },
        { name: 'artist_id', type: 'text' },
        { name: 'release_group_id', type: 'text' },
        { name: 'title', type: 'text' },
        { name: 'isrc', type: 'text' },
        { name: 'duration_ms', type: 'int' },
        { name: 'year', type: 'int' },
        { name: 'language', type: 'text' },
        { name: 'cover_art_url', type: 'text' },
        { name: 'preview_url', type: 'text' },
        { name: 'genres', type: 'text', cast: 'text[]' },
      ],
      data.recordings.map((r) => [
        r.id,
        r.artistId,
        r.releaseGroupId,
        r.title,
        r.isrc,
        r.durationMs,
        r.year,
        r.language,
        r.coverArtUrl,
        r.previewUrl,
        toPgArray(r.genres),
      ]),
    );
    await insertRows(
      tx,
      'platform_link',
      [
        { name: 'recording_id', type: 'text' },
        { name: 'platform', type: 'text' },
        { name: 'url', type: 'text' },
        { name: 'kind', type: 'text' },
        { name: 'confidence', type: 'double precision' },
      ],
      data.links.map((l) => [l.recordingId, l.platform, l.url, l.kind, l.confidence]),
    );
    await insertWeights(tx, data.weights);
    await insertSampleRecordings(tx, data.sampleRecordings);
    await insertFacetCatalog(tx, data.facetCatalog);
  });
}

/** Insert the denormalized filtered-sampling index. */
export async function insertSampleRecordings(
  client: SqlClient,
  rows: readonly SampleRecordingRow[],
): Promise<void> {
  await insertRows(
    client,
    'sample_recording',
    [
      { name: 'recording_id', type: 'text' },
      { name: 'artist_id', type: 'text' },
      { name: 'weight', type: 'double precision' },
      { name: 'decade', type: 'int' },
      { name: 'country', type: 'text' },
      { name: 'language', type: 'text' },
      { name: 'genres', type: 'text', cast: 'text[]' },
    ],
    rows.map((r) => [
      r.recordingId,
      r.artistId,
      r.weight,
      r.decade,
      r.country,
      r.language,
      toPgArray(r.genres),
    ]),
  );
}

/** Insert the materialized unfiltered facet catalog. */
export async function insertFacetCatalog(
  client: SqlClient,
  rows: readonly FacetCatalogRow[],
): Promise<void> {
  await insertRows(
    client,
    'facet_catalog',
    [
      { name: 'dimension', type: 'text' },
      { name: 'value', type: 'text' },
      { name: 'count', type: 'int' },
    ],
    rows.map((r) => [r.dimension, r.value, r.count]),
  );
}

/** Insert the four tempered prefix-sum weight index tables. */
export async function insertWeights(client: SqlClient, weights: CorpusWeights): Promise<void> {
  await insertRows(
    client,
    'facet_value',
    [
      { name: 'facet_type', type: 'text' },
      { name: 'facet_id', type: 'text' },
      { name: 'weight', type: 'double precision' },
      { name: 'cum_weight', type: 'double precision' },
    ],
    weights.facetValues.map((f) => [f.facetType, f.facetId, f.weight, f.cumWeight]),
  );
  await insertRows(
    client,
    'facet_artist',
    [
      { name: 'facet_type', type: 'text' },
      { name: 'facet_id', type: 'text' },
      { name: 'artist_id', type: 'text' },
      { name: 'weight', type: 'double precision' },
      { name: 'cum_weight', type: 'double precision' },
    ],
    weights.facetArtists.map((f) => [f.facetType, f.facetId, f.artistId, f.weight, f.cumWeight]),
  );
  await insertRows(
    client,
    'artist_release_group',
    [
      { name: 'artist_id', type: 'text' },
      { name: 'release_group_id', type: 'text' },
      { name: 'weight', type: 'double precision' },
      { name: 'cum_weight', type: 'double precision' },
    ],
    weights.artistReleaseGroups.map((a) => [a.artistId, a.releaseGroupId, a.weight, a.cumWeight]),
  );
  await insertRows(
    client,
    'release_group_recording',
    [
      { name: 'release_group_id', type: 'text' },
      { name: 'recording_id', type: 'text' },
      { name: 'cum_index', type: 'int' },
    ],
    weights.releaseGroupRecordings.map((r) => [r.releaseGroupId, r.recordingId, r.cumIndex]),
  );
}
