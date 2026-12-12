import { ensureCoverThumbIndex } from '../corpus/cover-thumbs.js';
import { recordSchemaVersion } from '../corpus/schema-version.js';
import { applySchema, type SqlClient } from '../corpus/export.js';
import { applyBacklogSchema } from './backlog.js';
import { applyJobRoles, type JobRolesOptions } from './job-roles.js';
import { applyCacheSchema } from './postgres-cache.js';

/** Exit code for a migrate that applied the schema and recorded its version but could not build the cover-thumb index. */
export const EXIT_INDEX_FAILED = 3;

/** Raised after the schema version is recorded, when only the cover-thumb index failed. */
export class IndexBuildError extends Error {
  constructor(cause: unknown) {
    super(
      `cover-thumb index build failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      {
        cause,
      },
    );
  }
}

/** The process exit code for a failed migrate. */
export function exitCodeFor(error: unknown): number {
  return error instanceof IndexBuildError ? EXIT_INDEX_FAILED : 1;
}

/**
 * Apply every schema statement the pipeline jobs depend on. Safe to run
 * repeatedly. The schema version is recorded before the cover-thumb index so a
 * stuck build cannot gate the other jobs; a failed build still fails the run.
 * `indexClient` should have no lock timeout, since a concurrent build waits on
 * older transactions. With `jobRoles` set it also applies the per-job roles and
 * their grants, which needs a role allowed to create roles.
 */
export async function migrate(
  client: SqlClient,
  indexClient: SqlClient = client,
  jobRoles?: JobRolesOptions,
): Promise<void> {
  await applySchema(client);
  await applyBacklogSchema(client);
  await applyCacheSchema(client);
  await recordSchemaVersion(client);
  if (jobRoles) await applyJobRoles(client, jobRoles);
  try {
    await ensureCoverThumbIndex(indexClient);
  } catch (error) {
    throw new IndexBuildError(error);
  }
}
