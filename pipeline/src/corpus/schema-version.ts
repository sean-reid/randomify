import { applyCreates, type SqlClient } from './export.js';

/** Bump whenever a migration is added; jobs refuse a database older than the build. */
export const SCHEMA_VERSION = 1;

const VERSION_DDL = `CREATE TABLE IF NOT EXISTS schema_version (
  id      BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  version INTEGER NOT NULL
)`;

/** Record SCHEMA_VERSION once every migration has applied; never lowers it. */
export async function recordSchemaVersion(client: SqlClient): Promise<void> {
  await applyCreates(client, VERSION_DDL);
  await client.query(
    `INSERT INTO schema_version (id, version) VALUES (true, $1)
     ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version
     WHERE schema_version.version < EXCLUDED.version`,
    [SCHEMA_VERSION],
  );
}

async function storedVersion(client: SqlClient): Promise<number> {
  const has = await client.query(`SELECT to_regclass('schema_version') IS NOT NULL AS present`);
  if (has.rows[0]?.present !== true) return 0;
  const { rows } = await client.query('SELECT version FROM schema_version');
  return rows[0] ? Number(rows[0].version) : 0;
}

/** Fail with a pointer to the migrate command unless the schema is current and `tables` exist. */
export async function assertMigrated(client: SqlClient, tables: readonly string[]): Promise<void> {
  const version = await storedVersion(client);
  if (version < SCHEMA_VERSION) {
    throw new Error(
      `schema is at version ${version}, this build needs ${SCHEMA_VERSION}; run the migrate command (pnpm --filter @randomify/pipeline migrate) first`,
    );
  }
  const { rows } = await client.query(
    `SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NULL`,
    [[...tables]],
  );
  if (rows.length === 0) return;
  throw new Error(
    `schema is missing ${rows.map((r) => String(r.name)).join(', ')}; run the migrate command (pnpm --filter @randomify/pipeline migrate) first`,
  );
}
