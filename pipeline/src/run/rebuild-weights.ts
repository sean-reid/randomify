import { assertMigrated } from '../corpus/assert-migrated.js';
import { applyWeightSchema, withTransaction, type SqlClient } from '../corpus/export.js';
import { BASE_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import { fillWeightTables } from '../corpus/weights-sql.js';

const SCRATCH_SCHEMA = 'weights_next';
const SWAP_ATTEMPTS = 5;

/**
 * Recompute the tempered prefix-sum weight index from the current streamable
 * corpus and swap it into place. The new tables are built in a scratch schema
 * where readers never look, then moved into public in one short transaction,
 * so a spin waits milliseconds for the swap instead of minutes for the load.
 * Nothing here runs DDL against a live table: even a no-op ALTER TABLE on
 * recording takes an exclusive lock and queues every spin behind it. Run on
 * its own (daily) cadence because it is O(corpus).
 */
export async function rebuildWeights(client: SqlClient): Promise<{ recordings: number }> {
  await assertMigrated(client, BASE_TABLES);
  await client.query(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA} CASCADE`);
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${SCRATCH_SCHEMA}`);
  const recordings = await withTransaction(client, async (tx) => {
    await tx.query(`SET LOCAL search_path TO ${SCRATCH_SCHEMA}`);
    await applyWeightSchema(tx);
    const filled = await fillWeightTables(tx);
    // Planner statistics travel with the table, so the swapped-in copy plans
    // well from its first query.
    for (const table of WEIGHT_TABLES) await tx.query(`ANALYZE ${table}`);
    return filled;
  });

  await swapIntoPublic(client);
  await client.query(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA}`);

  return { recordings };
}

/**
 * Replace the live weight tables with the scratch copies. Index and constraint
 * names carry over unchanged, so the schema's IF NOT EXISTS DDL stays
 * idempotent. A long-running read can hold the swap off; rather than queue new
 * readers behind it, give up after a short wait and retry.
 */
async function swapIntoPublic(client: SqlClient): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await withTransaction(client, async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '5s'`);
        await tx.query(
          `DROP TABLE IF EXISTS ${WEIGHT_TABLES.map((t) => `public.${t}`).join(', ')}`,
        );
        for (const table of WEIGHT_TABLES) {
          await tx.query(`ALTER TABLE ${SCRATCH_SCHEMA}.${table} SET SCHEMA public`);
        }
      });
      return;
    } catch (error) {
      if (attempt >= SWAP_ATTEMPTS || !isLockTimeout(error)) throw error;
      console.warn(`weight swap attempt ${attempt} timed out waiting for a lock; retrying`);
    }
  }
}

function isLockTimeout(error: unknown): boolean {
  return (error as { code?: string }).code === '55P03';
}
