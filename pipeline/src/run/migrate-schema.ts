import { ensureCoverThumbIndex } from '../corpus/cover-thumbs.js';
import { recordSchemaVersion } from '../corpus/schema-version.js';
import { applySchema, type SqlClient } from '../corpus/export.js';
import { applyBacklogSchema } from './backlog.js';
import { applyCacheSchema } from './postgres-cache.js';

/**
 * Apply every schema statement the pipeline jobs depend on. Safe to run
 * repeatedly. The schema version is recorded before the cover-thumb index so a
 * stuck build cannot gate the other jobs; a failed build still fails the run.
 * `indexClient` should have no lock timeout, since a concurrent build waits on
 * older transactions.
 */
export async function migrate(client: SqlClient, indexClient: SqlClient = client): Promise<void> {
  await applySchema(client);
  await applyBacklogSchema(client);
  await applyCacheSchema(client);
  await recordSchemaVersion(client);
  await ensureCoverThumbIndex(indexClient);
}
