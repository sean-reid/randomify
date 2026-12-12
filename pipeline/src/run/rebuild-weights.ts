import { assertMigrated } from '../corpus/schema-version.js';
import { applyWeightSchema, withTransaction, type SqlClient } from '../corpus/export.js';
import { BASE_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import { fillWeightTables } from '../corpus/weights-sql.js';
import { TransientJobError } from './job-types.js';
import { SCRATCH_SCHEMA, WEIGHTS_SCHEMA } from './job-roles.js';
import { weightsHandedOff } from './weights-handoff.js';

const WEIGHTS_ROLE = 'job_weights';
const JOB_SEARCH_PATH = `${SCRATCH_SCHEMA}, pg_catalog, pg_temp`;
const SWAP_ATTEMPTS = 5;
const SCRATCH_DDL_TIMEOUT = '15s';
const LOCK_TIMEOUT = '55P03';
const STATEMENT_TIMEOUT = '57014';

/**
 * Recompute the tempered prefix-sum weight index from the current streamable
 * corpus and swap it into place. The new tables are built in a scratch schema
 * where readers never look, then moved into public in one short transaction,
 * so a spin waits milliseconds for the swap instead of minutes for the load.
 * Nothing here runs DDL against a live table: even a no-op ALTER TABLE on
 * recording takes an exclusive lock and queues every spin behind it. Run on
 * its own (daily) cadence because it is O(corpus).
 *
 * After migrate hands the weight tables to job_weights they live in the
 * `weights` schema, the build happens in `weights_next`, and the swap moves
 * tables between those two schemas, so the job needs nothing in public. From
 * then on only job_weights may run it. Before that the tables are in public
 * and the table owner runs it.
 */
export async function rebuildWeights(client: SqlClient): Promise<{ recordings: number }> {
  await assertMigrated(client, BASE_TABLES);
  const handedOff = await weightsHandedOff(client);
  if (handedOff) await requireWeightsRole(client);
  await resetScratchSchema(client, handedOff);
  const recordings = await withTransaction(client, async (tx) => {
    await tx.query(`SET LOCAL search_path TO ${handedOff ? JOB_SEARCH_PATH : SCRATCH_SCHEMA}`);
    await applyWeightSchema(tx);
    const filled = await fillWeightTables(tx);
    // Planner statistics travel with the table, so the swapped-in copy plans
    // well from its first query.
    for (const table of WEIGHT_TABLES) await tx.query(`ANALYZE ${table}`);
    return filled;
  });

  await swapIntoLive(client, handedOff ? WEIGHTS_SCHEMA : 'public');
  if (!handedOff) await client.query(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA}`);

  return { recordings };
}

async function requireWeightsRole(client: SqlClient): Promise<void> {
  const { rows } = await client.query('SELECT current_user AS name');
  if (rows[0]?.name !== WEIGHTS_ROLE) {
    throw new Error(
      `the weight tables belong to ${WEIGHTS_ROLE} now; run the weights job as ${WEIGHTS_ROLE} (WEIGHTS_DATABASE_URL on the laptop), not as ${String(rows[0]?.name)}`,
    );
  }
}

/**
 * Empty the scratch schema: drop its tables when job_weights keeps the schema,
 * else drop and recreate it. A run that exited mid-build leaves its
 * transaction open on the server until Postgres notices the dead connection,
 * and that transaction holds the scratch tables; waiting behind it would stall
 * every later run, so give up quickly and let a retry find it gone.
 */
async function resetScratchSchema(client: SqlClient, keepSchema: boolean): Promise<void> {
  try {
    await withTransaction(client, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '${SCRATCH_DDL_TIMEOUT}'`);
      await tx.query(`SET LOCAL statement_timeout = '${SCRATCH_DDL_TIMEOUT}'`);
      if (keepSchema) {
        await tx.query(
          `DROP TABLE IF EXISTS ${WEIGHT_TABLES.map((t) => `${SCRATCH_SCHEMA}.${t}`).join(', ')}`,
        );
        return;
      }
      await tx.query(`DROP SCHEMA IF EXISTS ${SCRATCH_SCHEMA} CASCADE`);
      await tx.query(`CREATE SCHEMA ${SCRATCH_SCHEMA}`);
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== LOCK_TIMEOUT && code !== STATEMENT_TIMEOUT) throw error;
    throw new TransientJobError(`${SCRATCH_SCHEMA} is held by another session`, { cause: error });
  }
}

/**
 * Replace the live weight tables with the scratch copies. Index and constraint
 * names carry over unchanged, so the schema's IF NOT EXISTS DDL stays
 * idempotent. A long-running read can hold the swap off; rather than queue new
 * readers behind it, give up after a short wait and retry.
 */
async function swapIntoLive(client: SqlClient, live: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await withTransaction(client, async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '5s'`);
        await tx.query(
          `DROP TABLE IF EXISTS ${WEIGHT_TABLES.map((t) => `${live}.${t}`).join(', ')}`,
        );
        for (const table of WEIGHT_TABLES) {
          await tx.query(`ALTER TABLE ${SCRATCH_SCHEMA}.${table} SET SCHEMA ${live}`);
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
