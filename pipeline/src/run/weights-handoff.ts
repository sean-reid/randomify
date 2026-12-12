import type { SqlClient } from '../corpus/export.js';
import { WEIGHT_TABLES } from '../corpus/schema.js';
import { SCRATCH_SCHEMA, WEIGHTS_SCHEMA } from './job-roles.js';

const WEIGHTS_ROLE = 'job_weights';

export interface RoleName {
  raw: string;
  quoted: string;
}

export async function flag(client: SqlClient, sql: string, params?: unknown[]): Promise<boolean> {
  const { rows } = await client.query(sql, params);
  return rows[0]?.ok === true;
}

/** True once migrate has given job_weights the schema that holds the live weight tables. */
export async function weightsHandedOff(client: SqlClient): Promise<boolean> {
  return flag(
    client,
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
       WHERE n.nspname = $1 AND n.nspowner = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $2)) AS ok`,
    [WEIGHTS_SCHEMA, WEIGHTS_ROLE],
  );
}

/**
 * Statements that give job_weights its two schemas, move the weight tables the
 * owner still owns into the live one, and let the API role read them. They need
 * the owner to act as job_weights, so they run between a membership grant and
 * its revoke. Nothing is planned once the handoff is complete, and after it the
 * owner touches nothing in either schema.
 */
export async function planHandoff(client: SqlClient, api: RoleName): Promise<string[]> {
  const body: string[] = [];
  const owners = new Map(
    (
      await client.query(
        `SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ANY($1)`,
        [[WEIGHTS_SCHEMA, SCRATCH_SCHEMA]],
      )
    ).rows.map((r) => [String(r.nspname), String(r.owner)]),
  );

  const live = owners.get(WEIGHTS_SCHEMA);
  if (live === undefined)
    body.push(`CREATE SCHEMA ${WEIGHTS_SCHEMA} AUTHORIZATION ${WEIGHTS_ROLE}`);
  else if (live !== WEIGHTS_ROLE) {
    throw new Error(`schema ${WEIGHTS_SCHEMA} exists and is owned by ${live}, not ${WEIGHTS_ROLE}`);
  }
  const scratch = owners.get(SCRATCH_SCHEMA);
  if (scratch !== undefined && scratch !== WEIGHTS_ROLE) {
    body.push(`DROP SCHEMA ${SCRATCH_SCHEMA} CASCADE`);
  }
  if (scratch !== WEIGHTS_ROLE) {
    body.push(`CREATE SCHEMA ${SCRATCH_SCHEMA} AUTHORIZATION ${WEIGHTS_ROLE}`);
  }

  const { rows } = await client.query(
    `SELECT relname FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)
       AND relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) ORDER BY relname`,
    [[...WEIGHT_TABLES]],
  );
  for (const r of rows) {
    const table = String(r.relname);
    body.push(`ALTER TABLE public.${table} SET SCHEMA ${WEIGHTS_SCHEMA}`);
    body.push(`ALTER TABLE ${WEIGHTS_SCHEMA}.${table} OWNER TO ${WEIGHTS_ROLE}`);
  }

  const canUse =
    live !== undefined &&
    (await flag(client, `SELECT has_schema_privilege($1, $2, 'USAGE') AS ok`, [
      api.raw,
      WEIGHTS_SCHEMA,
    ]));
  if (!canUse) body.push(`GRANT USAGE ON SCHEMA ${WEIGHTS_SCHEMA} TO ${api.quoted}`);

  const defaults = await flag(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
       WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND d.defaclnamespace = 0 AND d.defaclobjtype = 'r'
         AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $2)
         AND a.privilege_type = 'SELECT') AS ok`,
    [WEIGHTS_ROLE, api.raw],
  );
  if (!defaults) {
    body.push(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${WEIGHTS_ROLE} GRANT SELECT ON TABLES TO ${api.quoted}`,
    );
  }

  if (body.length === 0) return [];
  return [
    `GRANT ${WEIGHTS_ROLE} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`,
    ...body,
    `REVOKE ${WEIGHTS_ROLE} FROM CURRENT_USER`,
  ];
}

/** The API role reads the weight tables unqualified, so its search_path has to reach their schema. */
export async function planApiSearchPath(client: SqlClient, api: RoleName): Promise<string[]> {
  const { rows } = await client.query('SELECT rolconfig FROM pg_roles WHERE rolname = $1', [
    api.raw,
  ]);
  const config = (rows[0]?.rolconfig as string[] | null) ?? [];
  return config.includes(`search_path=public, ${WEIGHTS_SCHEMA}`)
    ? []
    : [`ALTER ROLE ${api.quoted} SET search_path = public, ${WEIGHTS_SCHEMA}`];
}
