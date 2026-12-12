import { ensureCoverThumbIndex } from '../corpus/cover-thumbs.js';
import { recordSchemaVersion } from '../corpus/schema-version.js';
import { applySchema, type SqlClient } from '../corpus/export.js';
import { applyBacklogSchema } from './backlog.js';
import { applyCacheSchema } from './postgres-cache.js';

/** Apply every schema statement the pipeline jobs depend on. Safe to run repeatedly. */
export async function migrate(client: SqlClient): Promise<void> {
  await applySchema(client);
  await applyBacklogSchema(client);
  await applyCacheSchema(client);
  await ensureCoverThumbIndex(client);
  await recordSchemaVersion(client);
}
