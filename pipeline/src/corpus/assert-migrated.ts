import type { SqlClient } from './export.js';

/** Fail with a pointer to the migrate command when any of `tables` is missing. */
export async function assertMigrated(client: SqlClient, tables: readonly string[]): Promise<void> {
  const { rows } = await client.query(
    `SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NULL`,
    [[...tables]],
  );
  if (rows.length === 0) return;
  throw new Error(
    `schema is missing ${rows.map((r) => String(r.name)).join(', ')}; run the migrate command (pnpm --filter @randomify/pipeline migrate) first`,
  );
}
