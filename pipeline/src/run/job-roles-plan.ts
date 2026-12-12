import { withTransaction, type SqlClient } from '../corpus/export.js';
import { CORPUS_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import {
  API_ROLE,
  MANAGED_ROLE_NAMES,
  ROLE_SETTINGS,
  TABLE_GRANTS,
  SCRATCH_SCHEMA,
  WEIGHTS_SCHEMA,
  type Grant,
  type JobRole,
  type ManagedRole,
} from './job-roles.js';
import { flag, planApiSearchPath, planHandoff, weightsHandedOff } from './weights-handoff.js';

export interface JobRolesOptions {
  /** Start the weights handoff. Once it has happened every run maintains it, with or without this. */
  handOffWeights?: boolean;
  /** Receives each difference found on objects job_weights owns, which the run reports and does not fail on. */
  warn?: (message: string) => void;
}

const WEIGHTS_ROLE: JobRole = 'job_weights';
const PUBLIC_TABLES = [...CORPUS_TABLES, 'recording_backlog', 'resolution_cache', 'schema_version'];
const ATTRIBUTES = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';

interface RoleRow {
  rolname: string;
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolinherit: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rolconnlimit: number;
  rolconfig: string[] | null;
}

async function planRoles(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit,
            rolreplication, rolbypassrls, rolconnlimit, rolconfig
     FROM pg_roles WHERE rolname = ANY($1)`,
    [[...MANAGED_ROLE_NAMES]],
  );
  const existing = new Map(rows.map((r) => [String(r.rolname), r as unknown as RoleRow]));
  const statements: string[] = [];
  for (const role of MANAGED_ROLE_NAMES) {
    const s = ROLE_SETTINGS[role];
    const row = existing.get(role);
    const attributesOk =
      row &&
      row.rolcanlogin &&
      !row.rolsuper &&
      !row.rolcreatedb &&
      !row.rolcreaterole &&
      !row.rolinherit &&
      !row.rolreplication &&
      !row.rolbypassrls &&
      row.rolconnlimit === s.connectionLimit;
    if (!row)
      statements.push(`CREATE ROLE ${role} ${ATTRIBUTES} CONNECTION LIMIT ${s.connectionLimit}`);
    else if (!attributesOk) {
      statements.push(`ALTER ROLE ${role} ${ATTRIBUTES} CONNECTION LIMIT ${s.connectionLimit}`);
    }
    const config = new Set(row?.rolconfig ?? []);
    const expected = new Set(['statement_timeout', 'idle_in_transaction_session_timeout']);
    if (role === API_ROLE) expected.add('search_path');
    for (const entry of config) {
      const key = entry.slice(0, entry.indexOf('='));
      if (!expected.has(key)) {
        statements.push(`ALTER ROLE ${role} RESET "${key.replace(/"/g, '""')}"`);
      }
    }
    if (!config.has(`statement_timeout=${s.statementTimeout}`)) {
      statements.push(`ALTER ROLE ${role} SET statement_timeout = '${s.statementTimeout}'`);
    }
    if (!config.has(`idle_in_transaction_session_timeout=${s.idleInTransactionTimeout}`)) {
      statements.push(
        `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${s.idleInTransactionTimeout}'`,
      );
    }
  }
  return statements;
}

/** A per-database setting overrides the role-wide one, and a role may set it for itself, so none are kept. */
async function planDatabaseSettings(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT quote_ident(r.rolname) AS role
     FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
     WHERE r.rolname = ANY($1) AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
     ORDER BY 1`,
    [[...MANAGED_ROLE_NAMES]],
  );
  const db = String(
    (await client.query('SELECT quote_ident(current_database()) AS db')).rows[0]!.db,
  );
  return rows.map((r) => `ALTER ROLE ${String(r.role)} IN DATABASE ${db} RESET ALL`);
}

/** Managed roles belong to nothing: any role granted to one is revoked. */
async function planMemberships(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT quote_ident(g.rolname) AS granted, quote_ident(m.rolname) AS member
     FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
     WHERE m.rolname = ANY($1) ORDER BY 1, 2`,
    [[...MANAGED_ROLE_NAMES]],
  );
  return rows.map((r) => `REVOKE ${String(r.granted)} FROM ${String(r.member)}`);
}

const OBJECT_TYPES: Record<string, string> = {
  r: 'TABLES',
  S: 'SEQUENCES',
  f: 'FUNCTIONS',
  T: 'TYPES',
  n: 'SCHEMAS',
};

/**
 * Default privileges that would hand a managed role every future object of some kind.
 * Ones a job role sets for its own objects stay, including the SELECT job_weights
 * defaults to the API role: revoking them would need the owner to act as that
 * role, and they only reach objects it owns.
 */
async function planDefaultPrivilegeCleanup(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT quote_ident(pg_get_userbyid(d.defaclrole)) AS creator, d.defaclobjtype AS kind,
            CASE WHEN d.defaclnamespace = 0 THEN NULL ELSE quote_ident(n.nspname) END AS schema,
            quote_ident(pg_get_userbyid(a.grantee)) AS grantee, a.privilege_type AS privilege
     FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
          LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     WHERE pg_get_userbyid(a.grantee) = ANY($1) AND a.grantee <> d.defaclrole
       AND NOT pg_get_userbyid(d.defaclrole) = ANY($2)
     ORDER BY 1, 2, 3, 4, 5`,
    [[...MANAGED_ROLE_NAMES], [...MANAGED_ROLE_NAMES]],
  );
  return rows.map(
    (r) =>
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${String(r.creator)}${r.schema ? ` IN SCHEMA ${String(r.schema)}` : ''} REVOKE ${String(r.privilege)} ON ${OBJECT_TYPES[String(r.kind)]} FROM ${String(r.grantee)}`,
  );
}

async function planPublicDatabase(client: SqlClient): Promise<string[]> {
  const statements: string[] = [];
  const db = String(
    (await client.query('SELECT quote_ident(current_database()) AS db')).rows[0]!.db,
  );
  if (await flag(client, `SELECT has_schema_privilege('public', 'public', 'CREATE') AS ok`)) {
    statements.push('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  }
  if (
    await flag(
      client,
      `SELECT has_database_privilege('public', current_database(), 'TEMPORARY') AS ok`,
    )
  ) {
    statements.push(`REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
  }
  return statements;
}

async function planRoleDatabase(client: SqlClient): Promise<string[]> {
  const statements: string[] = [];
  const db = String(
    (await client.query('SELECT quote_ident(current_database()) AS db')).rows[0]!.db,
  );
  for (const role of MANAGED_ROLE_NAMES) {
    const check = (sql: string): Promise<boolean> => flag(client, sql, [role]);
    if (await check(`SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok`)) {
      statements.push(`REVOKE CREATE ON SCHEMA public FROM ${role}`);
    }
    if (!(await check(`SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok`))) {
      statements.push(`GRANT USAGE ON SCHEMA public TO ${role}`);
    }
    if (await check(`SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok`)) {
      statements.push(`REVOKE CREATE ON DATABASE ${db} FROM ${role}`);
    }
    const wantsTemp = role === WEIGHTS_ROLE;
    const hasTemp = await check(
      `SELECT has_database_privilege($1, current_database(), 'TEMPORARY') AS ok`,
    );
    if (wantsTemp && !hasTemp) statements.push(`GRANT TEMPORARY ON DATABASE ${db} TO ${role}`);
    if (!wantsTemp && hasTemp) statements.push(`REVOKE TEMPORARY ON DATABASE ${db} FROM ${role}`);
  }
  return statements;
}

function grantKeys(table: string, grant: Grant): string[] {
  return grant.columns
    ? grant.columns.map((c) => `${table}|${grant.privilege}|${c}`)
    : [`${table}|${grant.privilege}|`];
}

/** Privileges granted directly to the role on public tables it does not own, as table|privilege|column keys. */
async function heldPrivileges(client: SqlClient, role: string): Promise<Set<string>> {
  const { rows } = await client.query(
    `SELECT c.relname || '|' || a.privilege_type || '|' AS key
     FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
       AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1) AND c.relowner <> a.grantee
     UNION ALL
     SELECT c.relname || '|' || a.privilege_type || '|' || t.attname
     FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
          CROSS JOIN LATERAL aclexplode(t.attacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
       AND NOT t.attisdropped AND c.relowner <> a.grantee
       AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
    [role],
  );
  return new Set(rows.map((r) => String(r.key)));
}

function statementFor(verb: 'GRANT' | 'REVOKE', role: string, keys: string[]): string[] {
  const byTarget = new Map<string, string[]>();
  for (const key of keys) {
    const [table, privilege, column] = key.split('|') as [string, string, string];
    const target = `${table}|${privilege}`;
    byTarget.set(target, [...(byTarget.get(target) ?? []), column]);
  }
  const preposition = verb === 'GRANT' ? 'TO' : 'FROM';
  return [...byTarget].map(([target, columns]) => {
    const [table, privilege] = target.split('|') as [string, string];
    const list = columns[0] === '' ? '' : ` (${columns.join(', ')})`;
    return `${verb} ${privilege}${list} ON public.${table} ${preposition} ${role}`;
  });
}

/** Tables a grant can name: the weight tables leave public once handed to job_weights. */
async function publicTables(client: SqlClient): Promise<Set<string>> {
  const { rows } = await client.query(
    `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')`,
  );
  return new Set(rows.map((r) => String(r.relname)));
}

async function planTableGrants(client: SqlClient, role: ManagedRole): Promise<string[]> {
  const inPublic = await publicTables(client);
  const wanted = new Set(
    Object.entries(TABLE_GRANTS[role])
      .filter(([table]) => inPublic.has(table))
      .flatMap(([table, grants]) => grants.flatMap((g) => grantKeys(table, g))),
  );
  const held = await heldPrivileges(client, role);
  const extra = [...held].filter((k) => !wanted.has(k)).sort();
  const missing = [...wanted].filter((k) => !held.has(k)).sort();
  return [...statementFor('REVOKE', role, extra), ...statementFor('GRANT', role, missing)];
}

/** PUBLIC holds no privilege on the tables the jobs and the API use. */
async function planPublicTableRevokes(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT c.relname,
            (SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
     FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
       AND (EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = 0)
            OR EXISTS (SELECT 1 FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
                       WHERE t.attrelid = c.oid AND a.grantee = 0))
     ORDER BY 1`,
    [PUBLIC_TABLES],
  );
  return rows.flatMap((r) => [
    `REVOKE ALL ON TABLE public.${String(r.relname)} FROM PUBLIC`,
    `REVOKE ALL (${String(r.cols)}) ON public.${String(r.relname)} FROM PUBLIC`,
  ]);
}

/** Only objects the migrating owner owns: what a job role makes for itself is its own business. */
const OWNED = `c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`;

async function verifyEffective(client: SqlClient): Promise<void> {
  const cols = await client.query(
    `SELECT c.relname, c.oid, a.attname, a.attnum FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND ${OWNED}`,
  );
  const columnsByTable = new Map<string, string[]>();
  for (const r of cols.rows) {
    const list = columnsByTable.get(String(r.relname)) ?? [];
    list.push(String(r.attname));
    columnsByTable.set(String(r.relname), list);
  }
  const problems: string[] = [];
  for (const role of MANAGED_ROLE_NAMES) {
    const { rows } = await client.query(
      `SELECT c.relname || '|' || p.priv || '|' || a.attname AS key
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(priv)
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND ${OWNED}
         AND has_column_privilege($1, c.oid, a.attnum, p.priv)
       UNION ALL
       SELECT c.relname || '|' || p.priv || '|' FROM pg_class c
            CROSS JOIN (VALUES ('DELETE'), ('TRUNCATE'), ('TRIGGER')) p(priv)
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND ${OWNED}
         AND has_table_privilege($1, c.oid, p.priv)`,
      [role],
    );
    const effective = new Set(rows.map((r) => String(r.key)));
    const wanted = new Set<string>();
    for (const [table, grants] of Object.entries(TABLE_GRANTS[role])) {
      for (const g of grants) {
        const columns = g.columns ?? columnsByTable.get(table) ?? [];
        for (const c of columns) wanted.add(`${table}|${g.privilege}|${c}`);
      }
    }
    for (const key of effective) if (!wanted.has(key)) problems.push(`${role} holds ${key}`);
    for (const key of wanted)
      if (columnsByTable.has(key.split('|')[0]!) && !effective.has(key)) {
        problems.push(`${role} lacks ${key}`);
      }
  }
  if (problems.length > 0) {
    throw new Error(`role privileges differ from the grant table:\n  ${problems.join('\n  ')}`);
  }
}

const WRITE_PRIVILEGES =
  "('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')";

async function findings(
  client: SqlClient,
  sql: string,
  params: unknown[],
  message: (row: Record<string, unknown>) => string,
): Promise<string[]> {
  return (await client.query(sql, params)).rows.map(message);
}

/**
 * The API role creates nothing outside job_weights' own schemas and has no
 * database CREATE or TEMPORARY. The owner controls all of that, so a
 * difference fails the run.
 */
async function verifyApiReader(client: SqlClient): Promise<void> {
  const problems = [
    ...(await findings(
      client,
      `SELECT nspname AS what FROM pg_namespace
       WHERE has_schema_privilege($1, oid, 'CREATE') AND pg_get_userbyid(nspowner) <> $2`,
      [API_ROLE, WEIGHTS_ROLE],
      (r) => `${API_ROLE} can create in schema ${String(r.what)}`,
    )),
    ...(await findings(
      client,
      `SELECT current_database() AS what WHERE has_database_privilege($1, current_database(), 'CREATE')
         OR has_database_privilege($1, current_database(), 'TEMPORARY')`,
      [API_ROLE],
      (r) => `${API_ROLE} can create or use temporary objects in ${String(r.what)}`,
    )),
  ];
  if (problems.length > 0) {
    throw new Error(
      `${API_ROLE} privileges differ from the grant table:\n  ${problems.join('\n  ')}`,
    );
  }
}

/**
 * What the API role holds on objects job_weights owns. The owner cannot repair
 * these without acting as job_weights, so a difference is reported and the run
 * carries on: failing here would block every other repair.
 */
async function auditApiReaderWeights(client: SqlClient): Promise<string[]> {
  return [
    ...(await findings(
      client,
      `SELECT c.relname AS what FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $2 AND c.relname = ANY($3) AND c.relkind IN ('r', 'p')
         AND NOT (has_table_privilege($1, c.oid, 'SELECT') AND has_schema_privilege($1, n.oid, 'USAGE'))`,
      [API_ROLE, WEIGHTS_SCHEMA, [...WEIGHT_TABLES]],
      (r) => `${API_ROLE} cannot read ${WEIGHTS_SCHEMA}.${String(r.what)}`,
    )),
    ...(await findings(
      client,
      `SELECT n.nspname || '.' || c.relname AS what, p.priv,
              NOT has_table_privilege($1, c.oid, p.priv) AS columns_only
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN (VALUES ${WRITE_PRIVILEGES}) p(priv)
       WHERE n.nspname = ANY($2) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND CASE WHEN p.priv IN ('INSERT', 'UPDATE', 'REFERENCES')
                  THEN has_any_column_privilege($1, c.oid, p.priv)
                  ELSE has_table_privilege($1, c.oid, p.priv) END
       ORDER BY 1, 2`,
      [API_ROLE, [WEIGHTS_SCHEMA, SCRATCH_SCHEMA]],
      (r) =>
        `${API_ROLE} holds ${String(r.priv)}${r.columns_only ? ' (some columns)' : ''} on ${String(r.what)}`,
    )),
    ...(await findings(
      client,
      `SELECT pg_get_userbyid(d.defaclrole) AS creator, a.privilege_type AS priv,
              coalesce(n.nspname, 'every schema') AS schema
       FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
            LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
       WHERE d.defaclobjtype = 'r' AND a.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = $1))
         AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
         AND (pg_get_userbyid(d.defaclrole) = $2 OR n.nspname = ANY($3))
       ORDER BY 1, 2, 3`,
      [API_ROLE, WEIGHTS_ROLE, [WEIGHTS_SCHEMA, SCRATCH_SCHEMA]],
      (r) =>
        `${String(r.creator)} grants ${String(r.priv)} on new tables in ${String(r.schema)} to ${API_ROLE} or PUBLIC`,
    )),
  ];
}

/** The API role's search_path is rewritten, so it must not be the role the owner connects as. */
function assertApiRoleIsNotOwner(client: SqlClient): Promise<void> {
  return flag(client, 'SELECT $1 = current_user AS ok', [API_ROLE]).then((same) => {
    if (same) throw new Error(`${API_ROLE} is the migrating role`);
  });
}

/** Called once the role exists: the owner must not hold it, since its settings would then apply to the owner's sessions. */
async function assertOwnerOutsideApiRole(client: SqlClient): Promise<void> {
  if (await flag(client, `SELECT pg_has_role(current_user, $1, 'USAGE') AS ok`, [API_ROLE])) {
    throw new Error(`the migrating role has the privileges of ${API_ROLE}`);
  }
}

/** The owner acts as job_weights only inside the handoff; any grant left behind fails the run. */
async function assertOwnerOutsideWeightsRole(client: SqlClient): Promise<void> {
  for (const privilege of ['USAGE', 'SET']) {
    const held = await flag(client, `SELECT pg_has_role(current_user, $1, $2) AS ok`, [
      WEIGHTS_ROLE,
      privilege,
    ]);
    if (held) {
      throw new Error(
        `the migrating role still has the privileges of ${WEIGHTS_ROLE} (${privilege}) after the handoff`,
      );
    }
  }
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const statement of statements) await client.query(statement);
}

/**
 * Bring the job roles, the API role, and their grants to the state declared in job-roles.ts.
 * Run as the database owner. Everything runs in one transaction with a
 * search_path of pg_catalog, so no object in another schema can stand in for a
 * function this code calls. Reads the current state first and issues nothing
 * when it already matches. No password is set; the roles cannot log in until
 * rotate-neon-role sets one.
 */
export async function applyJobRoles(
  client: SqlClient,
  options: JobRolesOptions = {},
): Promise<void> {
  await withTransaction(client, async (tx) => {
    await tx.query('SET LOCAL search_path = pg_catalog');
    await assertApiRoleIsNotOwner(tx);

    await run(tx, await planRoles(tx));
    await run(tx, await planDatabaseSettings(tx));
    await assertOwnerOutsideApiRole(tx);
    await run(tx, await planMemberships(tx));
    await run(tx, await planDefaultPrivilegeCleanup(tx));
    for (const role of MANAGED_ROLE_NAMES) await run(tx, await planTableGrants(tx, role));
    await run(tx, await planPublicTableRevokes(tx));
    await run(tx, await planPublicDatabase(tx));
    await run(tx, await planRoleDatabase(tx));

    const api = { raw: API_ROLE, quoted: API_ROLE };
    if (options.handOffWeights || (await weightsHandedOff(tx))) {
      await run(tx, await planHandoff(tx, api));
      await assertOwnerOutsideWeightsRole(tx);
    }
    await run(tx, await planApiSearchPath(tx, api));
    await verifyEffective(tx);
    await verifyApiReader(tx);
    for (const message of await auditApiReaderWeights(tx)) options.warn?.(message);
  });
}
