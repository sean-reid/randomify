import { withTransaction, type SqlClient } from '../corpus/export.js';
import { CORPUS_TABLES } from '../corpus/schema.js';
import {
  JOB_ROLE_NAMES,
  ROLE_SETTINGS,
  TABLE_GRANTS,
  type Grant,
  type JobRole,
} from './job-roles.js';
import { SCRATCH_SCHEMA, SWAP_BODY, SWAP_DDL, SWAP_FUNCTION } from './weights-swap.js';

export interface JobRolesOptions {
  /** The role the web API connects as. Weights, PUBLIC and TEMP changes need it, so they are skipped when it is unset. */
  apiRole?: string | undefined;
  warn?: (message: string) => void;
}

interface RoleName {
  raw: string;
  quoted: string;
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

async function flag(client: SqlClient, sql: string, params?: unknown[]): Promise<boolean> {
  const { rows } = await client.query(sql, params);
  return rows[0]?.ok === true;
}

async function planRoles(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit,
            rolreplication, rolbypassrls, rolconnlimit, rolconfig
     FROM pg_roles WHERE rolname = ANY($1)`,
    [[...JOB_ROLE_NAMES]],
  );
  const existing = new Map(rows.map((r) => [String(r.rolname), r as unknown as RoleRow]));
  const statements: string[] = [];
  for (const role of JOB_ROLE_NAMES) {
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

/** Job roles belong to nothing: any role granted to one is revoked. */
async function planMemberships(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT quote_ident(g.rolname) AS granted, quote_ident(m.rolname) AS member
     FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
     WHERE m.rolname = ANY($1) ORDER BY 1, 2`,
    [[...JOB_ROLE_NAMES]],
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

/** Default privileges that would hand a job role every future object of some kind. */
async function planDefaultPrivilegeCleanup(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT quote_ident(pg_get_userbyid(d.defaclrole)) AS creator, d.defaclobjtype AS kind,
            CASE WHEN d.defaclnamespace = 0 THEN NULL ELSE quote_ident(n.nspname) END AS schema,
            quote_ident(pg_get_userbyid(a.grantee)) AS grantee, a.privilege_type AS privilege
     FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
          LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     WHERE pg_get_userbyid(a.grantee) = ANY($1) AND a.grantee <> d.defaclrole
     ORDER BY 1, 2, 3, 4, 5`,
    [[...JOB_ROLE_NAMES]],
  );
  return rows.map(
    (r) =>
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${String(r.creator)}${r.schema ? ` IN SCHEMA ${String(r.schema)}` : ''} REVOKE ${String(r.privilege)} ON ${OBJECT_TYPES[String(r.kind)]} FROM ${String(r.grantee)}`,
  );
}

async function planPublicDatabase(client: SqlClient, apiSet: boolean): Promise<string[]> {
  const statements: string[] = [];
  const db = String(
    (await client.query('SELECT quote_ident(current_database()) AS db')).rows[0]!.db,
  );
  if (await flag(client, `SELECT has_schema_privilege('public', 'public', 'CREATE') AS ok`)) {
    statements.push('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  }
  if (
    apiSet &&
    (await flag(
      client,
      `SELECT has_database_privilege('public', current_database(), 'TEMPORARY') AS ok`,
    ))
  ) {
    statements.push(`REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
  }
  return statements;
}

async function planRoleDatabase(client: SqlClient, apiSet: boolean): Promise<string[]> {
  const statements: string[] = [];
  const db = String(
    (await client.query('SELECT quote_ident(current_database()) AS db')).rows[0]!.db,
  );
  for (const role of JOB_ROLE_NAMES) {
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
    if (!apiSet) continue;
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

async function planTableGrants(client: SqlClient, role: JobRole): Promise<string[]> {
  const wanted = new Set(
    Object.entries(TABLE_GRANTS[role]).flatMap(([table, grants]) =>
      grants.flatMap((g) => grantKeys(table, g)),
    ),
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

async function planApiGrants(client: SqlClient, api: RoleName): Promise<string[]> {
  const held = await heldPrivileges(client, api.raw);
  const missing = CORPUS_TABLES.map((t) => `${t}|SELECT|`).filter((k) => !held.has(k));
  return statementFor('GRANT', api.quoted, missing);
}

async function planDefaultPrivileges(
  client: SqlClient,
  creator: RoleName,
  api: RoleName,
): Promise<string[]> {
  const granted = await flag(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
       WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND d.defaclnamespace = 0 AND d.defaclobjtype = 'r'
         AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $2)
         AND a.privilege_type = 'SELECT') AS ok`,
    [creator.raw, api.raw],
  );
  return granted
    ? []
    : [
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${creator.quoted} GRANT SELECT ON TABLES TO ${api.quoted}`,
      ];
}

/** The scratch schema, the swap function, and who may use each. */
async function planWeightsSetup(client: SqlClient): Promise<string[]> {
  const statements: string[] = [];
  const scratch = SCRATCH_SCHEMA;
  const hasMembership = await flag(
    client,
    `SELECT EXISTS (SELECT 1 FROM pg_auth_members m
       WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
         AND m.inherit_option AND m.set_option) AS ok`,
    [WEIGHTS_ROLE],
  );
  if (!hasMembership)
    statements.push(`GRANT ${WEIGHTS_ROLE} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`);

  const schema = await client.query(
    `SELECT pg_get_userbyid(nspowner) = current_user AS mine FROM pg_namespace WHERE nspname = $1`,
    [scratch],
  );
  if (schema.rows.length === 0) statements.push(`CREATE SCHEMA ${scratch}`);
  else if (schema.rows[0]!.mine !== true)
    statements.push(`ALTER SCHEMA ${scratch} OWNER TO CURRENT_USER`);

  const fn = await client.query(
    `SELECT p.prosrc, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) = current_user AS mine
     FROM pg_proc p WHERE p.oid = to_regprocedure($1)`,
    [SWAP_FUNCTION],
  );
  const current = fn.rows[0];
  const config = (current?.proconfig as string[] | null) ?? [];
  const functionOk =
    current !== undefined &&
    current.prosrc === SWAP_BODY &&
    current.prosecdef === true &&
    current.mine === true &&
    config.length === 1 &&
    config[0] === 'search_path=pg_catalog';
  if (!functionOk) statements.push(SWAP_DDL);
  return statements;
}

/** Fix who holds privileges on the scratch schema and the swap function; run after planWeightsSetup applies. */
async function planPublicFunction(client: SqlClient): Promise<string[]> {
  const sql = `SELECT has_function_privilege('public', to_regprocedure('${SWAP_FUNCTION}'), 'EXECUTE') AS ok`;
  return (await flag(client, sql)) ? [`REVOKE ALL ON FUNCTION ${SWAP_FUNCTION} FROM PUBLIC`] : [];
}

async function planWeightsAccess(client: SqlClient): Promise<string[]> {
  const statements: string[] = [];
  const fnSql = `SELECT has_function_privilege($1, to_regprocedure('${SWAP_FUNCTION}'), 'EXECUTE') AS ok`;
  for (const role of JOB_ROLE_NAMES) {
    const wants = role === WEIGHTS_ROLE;
    const has = await flag(client, fnSql, [role]);
    if (wants && !has) statements.push(`GRANT EXECUTE ON FUNCTION ${SWAP_FUNCTION} TO ${role}`);
    if (!wants && has) statements.push(`REVOKE EXECUTE ON FUNCTION ${SWAP_FUNCTION} FROM ${role}`);
    for (const privilege of ['USAGE', 'CREATE']) {
      const has = await flag(client, `SELECT has_schema_privilege($1, $2, $3) AS ok`, [
        role,
        SCRATCH_SCHEMA,
        privilege,
      ]);
      if (wants && !has)
        statements.push(`GRANT ${privilege} ON SCHEMA ${SCRATCH_SCHEMA} TO ${role}`);
      if (!wants && has)
        statements.push(`REVOKE ${privilege} ON SCHEMA ${SCRATCH_SCHEMA} FROM ${role}`);
    }
  }
  return statements;
}

/** Compare what each job role can effectively do, PUBLIC and ownership included, with the grant table. */
async function verifyEffective(client: SqlClient): Promise<void> {
  const cols = await client.query(
    `SELECT c.relname, c.oid, a.attname, a.attnum FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
  );
  const columnsByTable = new Map<string, string[]>();
  for (const r of cols.rows) {
    const list = columnsByTable.get(String(r.relname)) ?? [];
    list.push(String(r.attname));
    columnsByTable.set(String(r.relname), list);
  }
  const problems: string[] = [];
  for (const role of JOB_ROLE_NAMES) {
    const { rows } = await client.query(
      `SELECT c.relname || '|' || p.priv || '|' || a.attname AS key
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(priv)
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
         AND has_column_privilege($1, c.oid, a.attnum, p.priv)
       UNION ALL
       SELECT c.relname || '|' || p.priv || '|' FROM pg_class c
            CROSS JOIN (VALUES ('DELETE'), ('TRUNCATE'), ('TRIGGER')) p(priv)
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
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
    throw new Error(`job role privileges differ from the grant table:\n  ${problems.join('\n  ')}`);
  }
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const statement of statements) await client.query(statement);
}

async function quotedRole(client: SqlClient, name: string): Promise<string | undefined> {
  const { rows } = await client.query(
    'SELECT quote_ident(rolname) AS name FROM pg_roles WHERE rolname = $1',
    [name],
  );
  return rows[0] ? String(rows[0].name) : undefined;
}

/**
 * Bring the job roles and their grants to the state declared in job-roles.ts.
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
    const apiQuoted = options.apiRole ? await quotedRole(tx, options.apiRole) : undefined;
    if (options.apiRole && !apiQuoted)
      throw new Error(`API_ROLE ${options.apiRole} does not exist`);
    const apiRole = apiQuoted ? { raw: options.apiRole!, quoted: apiQuoted } : undefined;
    const me = (await tx.query('SELECT current_user AS raw, quote_ident(current_user) AS quoted'))
      .rows[0]!;
    const owner = { raw: String(me.raw), quoted: String(me.quoted) };

    await run(tx, await planRoles(tx));
    await run(tx, await planMemberships(tx));
    await run(tx, await planDefaultPrivilegeCleanup(tx));
    for (const role of JOB_ROLE_NAMES) await run(tx, await planTableGrants(tx, role));

    if (apiRole) {
      await run(tx, await planApiGrants(tx, apiRole));
      await run(tx, await planPublicTableRevokes(tx));
    }
    await run(tx, await planPublicDatabase(tx, apiRole !== undefined));
    await run(tx, await planRoleDatabase(tx, apiRole !== undefined));

    if (!apiRole) {
      options.warn?.(
        'API_ROLE is not set: skipped the weights swap function and scratch schema, the default privileges for the API role, and the PUBLIC and TEMPORARY revokes',
      );
    } else {
      await run(tx, await planWeightsSetup(tx));
      await run(tx, await planPublicFunction(tx));
      await run(tx, await planWeightsAccess(tx));
      await run(
        tx,
        await planDefaultPrivileges(tx, { raw: WEIGHTS_ROLE, quoted: WEIGHTS_ROLE }, apiRole),
      );
      await run(tx, await planDefaultPrivileges(tx, owner, apiRole));
      await verifyEffective(tx);
    }
  });
}
