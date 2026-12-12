import { ensureCoverThumbIndex } from '../corpus/cover-thumbs.js';
import { recordSchemaVersion } from '../corpus/schema-version.js';
import { applySchema, type SqlClient } from '../corpus/export.js';
import { applyBacklogSchema } from './backlog.js';
import { applyJobRoles, type JobRolesOptions } from './job-roles-plan.js';
import { weightsHandedOff } from './weights-handoff.js';
import { applyCacheSchema } from './postgres-cache.js';

/** Exit code for a migrate that applied the schema and recorded its version but could not build the cover-thumb index. */
export const EXIT_INDEX_FAILED = 3;

/** Exit code for a migrate that applied the schema but could not apply the job roles. */
export const EXIT_ROLES_FAILED = 4;

/** Raised after the schema and index are done, when only the job roles failed. */
export class JobRolesError extends Error {
  constructor(cause: unknown) {
    super(`job roles failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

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
  if (error instanceof IndexBuildError) return EXIT_INDEX_FAILED;
  return error instanceof JobRolesError ? EXIT_ROLES_FAILED : 1;
}

/**
 * Apply every schema statement the pipeline jobs depend on. Safe to run
 * repeatedly. The schema version is recorded before the cover-thumb index so a
 * stuck build cannot gate the other jobs; a failed build still fails the run.
 * `indexClient` should have no lock timeout, since a concurrent build waits on
 * older transactions. With `jobRoles` set it also applies the per-job roles, the API
 * role, and their grants, after the index, so a roles failure never gates the jobs; it
 * needs a role allowed to create roles.
 */
export async function migrate(
  client: SqlClient,
  indexClient: SqlClient = client,
  jobRoles?: JobRolesOptions,
): Promise<void> {
  await applySchema(client, await weightsHandedOff(client));
  await applyBacklogSchema(client);
  await applyCacheSchema(client);
  await recordSchemaVersion(client);
  let indexError: unknown;
  try {
    await ensureCoverThumbIndex(indexClient);
  } catch (error) {
    indexError = error;
  }
  if (jobRoles) {
    try {
      await applyJobRoles(client, jobRoles);
    } catch (error) {
      if (indexError === undefined) throw new JobRolesError(error);
      console.error(
        `job roles failed too: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (indexError !== undefined) throw new IndexBuildError(indexError);
}
