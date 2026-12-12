import { withTransaction, type SqlClient } from '../corpus/export.js';
import { CORPUS_TABLES, WEIGHT_TABLES } from '../corpus/schema.js';
import type { JobName } from './job-lock.js';

export type JobRole = `job_${Exclude<JobName, 'migrate'>}`;

export const JOB_ROLE_NAMES: readonly JobRole[] = [
  'job_refresh',
  'job_resolve',
  'job_thumbs',
  'job_weights',
];

interface RoleSettings {
  /** Lock connection plus the pool the job opens (default 4, used one query at a time except resolve), plus one spare while the server reaps a dropped session. */
  connectionLimit: number;
  /** Longest statement the job runs, held under the client's 20 minute query timeout. */
  statementTimeout: string;
  /** Longest gap between statements inside one of the job's transactions. */
  idleInTransactionTimeout: string;
}

/** Per-role limits, applied with ALTER ROLE. */
export const ROLE_SETTINGS: Record<JobRole, RoleSettings> = {
  job_refresh: { connectionLimit: 3, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_resolve: { connectionLimit: 6, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_thumbs: { connectionLimit: 3, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_weights: { connectionLimit: 3, statementTimeout: '20min', idleInTransactionTimeout: '1min' },
};

/** One privilege on a table, or on named columns of it when `columns` is set. */
export interface Grant {
  privilege: 'SELECT' | 'INSERT' | 'UPDATE';
  columns?: readonly string[];
}

const BACKLOG_WRITABLE = [
  'artist_id',
  'artist',
  'release_group_id',
  'release_title',
  'title',
  'isrc',
  'duration_ms',
  'year',
  'country',
  'language',
  'genres',
  'streaming_links',
  'priority',
] as const;

const READ_WRITE: readonly Grant[] = [
  { privilege: 'SELECT' },
  { privilege: 'INSERT' },
  { privilege: 'UPDATE' },
];

/**
 * The whole grant model. Every privilege a job role holds is listed here and
 * anything else it holds on a public table is revoked. job_weights also owns
 * the weight tables, which this table does not list.
 */
export const TABLE_GRANTS: Record<JobRole, Readonly<Record<string, readonly Grant[]>>> = {
  job_refresh: {
    schema_version: [{ privilege: 'SELECT' }],
    recording_backlog: [
      { privilege: 'SELECT', columns: ['recording_id', ...BACKLOG_WRITABLE] },
      { privilege: 'INSERT', columns: ['recording_id', ...BACKLOG_WRITABLE] },
      { privilege: 'UPDATE', columns: BACKLOG_WRITABLE },
    ],
  },
  job_resolve: {
    schema_version: [{ privilege: 'SELECT' }],
    recording_backlog: [{ privilege: 'SELECT' }, { privilege: 'UPDATE', columns: ['resolved_at'] }],
    resolution_cache: READ_WRITE,
    artist: READ_WRITE,
    release_group: READ_WRITE,
    recording: READ_WRITE,
    platform_link: READ_WRITE,
  },
  job_thumbs: {
    schema_version: [{ privilege: 'SELECT' }],
    recording: [
      { privilege: 'SELECT', columns: ['id', 'cover_art_url', 'cover_thumb'] },
      { privilege: 'UPDATE', columns: ['cover_thumb'] },
    ],
  },
  job_weights: {
    schema_version: [{ privilege: 'SELECT' }],
    artist: [{ privilege: 'SELECT', columns: ['id', 'country'] }],
    recording: [
      {
        privilege: 'SELECT',
        columns: ['id', 'artist_id', 'release_group_id', 'genres', 'year', 'language'],
      },
    ],
  },
};

/** Only job_weights builds objects: a scratch schema, then SET SCHEMA into public. */
const CREATE_ON_DATABASE: readonly JobRole[] = ['job_weights'];
const CREATE_ON_PUBLIC: readonly JobRole[] = ['job_weights'];

const WEIGHTS_ROLE: JobRole = 'job_weights';

export interface JobRolesOptions {
  /** The role the web API connects as. It keeps SELECT on the corpus, including each rebuilt weight table. */
  apiRole?: string | undefined;
  warn?: (message: string) => void;
}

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

const ATTRIBUTES = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';

function wantedConfig(role: JobRole): string[] {
  const s = ROLE_SETTINGS[role];
  return [
    `statement_timeout=${s.statementTimeout}`,
    `idle_in_transaction_session_timeout=${s.idleInTransactionTimeout}`,
  ];
}

function attributesMatch(row: RoleRow): boolean {
  return (
    row.rolcanlogin &&
    !row.rolsuper &&
    !row.rolcreatedb &&
    !row.rolcreaterole &&
    !row.rolinherit &&
    !row.rolreplication &&
    !row.rolbypassrls
  );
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
    const limit = ROLE_SETTINGS[role].connectionLimit;
    const row = existing.get(role);
    if (!row) {
      statements.push(`CREATE ROLE ${role} ${ATTRIBUTES} CONNECTION LIMIT ${limit}`);
    } else if (!attributesMatch(row) || row.rolconnlimit !== limit) {
      statements.push(`ALTER ROLE ${role} ${ATTRIBUTES} CONNECTION LIMIT ${limit}`);
    }
    const config = new Set(row?.rolconfig ?? []);
    const wanted = wantedConfig(role);
    const [statement, idle] = wanted;
    if (!config.has(statement!)) {
      statements.push(
        `ALTER ROLE ${role} SET statement_timeout = '${ROLE_SETTINGS[role].statementTimeout}'`,
      );
    }
    if (!config.has(idle!)) {
      statements.push(
        `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${ROLE_SETTINGS[role].idleInTransactionTimeout}'`,
      );
    }
  }
  return statements;
}

async function scalar(client: SqlClient, sql: string, params?: unknown[]): Promise<boolean> {
  const { rows } = await client.query(sql, params);
  return rows[0]?.ok === true;
}

async function planCreatePrivileges(client: SqlClient): Promise<string[]> {
  const statements: string[] = [];
  const { rows } = await client.query('SELECT quote_ident(current_database()) AS db');
  const db = String(rows[0]!.db);

  if (await scalar(client, `SELECT has_schema_privilege('public', 'public', 'CREATE') AS ok`)) {
    statements.push('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  }
  for (const role of JOB_ROLE_NAMES) {
    const onPublic = CREATE_ON_PUBLIC.includes(role);
    const hasPublic = await scalar(
      client,
      `SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok`,
      [role],
    );
    if (onPublic && !hasPublic) statements.push(`GRANT CREATE ON SCHEMA public TO ${role}`);
    if (!onPublic && hasPublic) statements.push(`REVOKE CREATE ON SCHEMA public FROM ${role}`);

    const hasUsage = await scalar(
      client,
      `SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok`,
      [role],
    );
    if (!hasUsage) statements.push(`GRANT USAGE ON SCHEMA public TO ${role}`);

    const onDatabase = CREATE_ON_DATABASE.includes(role);
    const hasDatabase = await scalar(
      client,
      `SELECT has_database_privilege($1, current_database(), 'CREATE') AS ok`,
      [role],
    );
    if (onDatabase && !hasDatabase) statements.push(`GRANT CREATE ON DATABASE ${db} TO ${role}`);
    if (!onDatabase && hasDatabase) statements.push(`REVOKE CREATE ON DATABASE ${db} FROM ${role}`);
  }
  return statements;
}

/** Let the owner run ALTER TABLE ... OWNER TO and ALTER DEFAULT PRIVILEGES for job_weights. */
async function planMembership(client: SqlClient): Promise<string[]> {
  const canSet = await scalar(client, `SELECT pg_has_role(current_user, $1, 'SET') AS ok`, [
    WEIGHTS_ROLE,
  ]);
  return canSet ? [] : [`GRANT ${WEIGHTS_ROLE} TO CURRENT_USER WITH SET TRUE`];
}

async function planWeightOwnership(client: SqlClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT c.relname FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner
     WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND o.rolname <> $2
     ORDER BY c.relname`,
    [[...WEIGHT_TABLES], WEIGHTS_ROLE],
  );
  return rows.map((r) => `ALTER TABLE public.${String(r.relname)} OWNER TO ${WEIGHTS_ROLE}`);
}

function grantKeys(table: string, grant: Grant): string[] {
  return grant.columns
    ? grant.columns.map((c) => `${table}|${grant.privilege}|${c}`)
    : [`${table}|${grant.privilege}|`];
}

/** Privileges the role holds on public tables it does not own, as table|privilege|column keys. */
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

async function planApiGrants(client: SqlClient, apiRole: string): Promise<string[]> {
  const held = await heldPrivileges(client, apiRole);
  const missing = CORPUS_TABLES.map((t) => `${t}|SELECT|`).filter((k) => !held.has(k));
  const { rows } = await client.query(
    `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace
       AND relname = ANY($1) AND has_table_privilege($2, oid, 'SELECT')`,
    [[...CORPUS_TABLES], apiRole],
  );
  const readable = new Set(rows.map((r) => String(r.relname)));
  return statementFor(
    'GRANT',
    apiRole,
    missing.filter((k) => !readable.has(k.split('|')[0]!)),
  );
}

async function planDefaultPrivileges(
  client: SqlClient,
  creator: string,
  apiRole: string,
): Promise<string[]> {
  const granted = await scalar(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
       WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND d.defaclnamespace = 0 AND d.defaclobjtype = 'r'
         AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $2)
         AND a.privilege_type = 'SELECT') AS ok`,
    [creator, apiRole],
  );
  return granted
    ? []
    : [`ALTER DEFAULT PRIVILEGES FOR ROLE ${creator} GRANT SELECT ON TABLES TO ${apiRole}`];
}

async function quotedRole(client: SqlClient, name: string): Promise<string | undefined> {
  const { rows } = await client.query(
    'SELECT quote_ident(rolname) AS name FROM pg_roles WHERE rolname = $1',
    [name],
  );
  return rows[0] ? String(rows[0].name) : undefined;
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  if (statements.length === 0) return;
  await withTransaction(client, async (tx) => {
    for (const statement of statements) await tx.query(statement);
  });
}

/**
 * Bring the job roles, their grants, and the weight tables' ownership to the
 * state declared above. Run as the database owner. Reads the current state
 * first and issues nothing when it already matches. Creates no password; the
 * roles cannot log in until rotate-neon-role sets one.
 */
export async function applyJobRoles(
  client: SqlClient,
  options: JobRolesOptions = {},
): Promise<void> {
  await run(client, await planRoles(client));

  const apiRole = options.apiRole ? await quotedRole(client, options.apiRole) : undefined;
  if (options.apiRole && !apiRole) throw new Error(`API_ROLE ${options.apiRole} does not exist`);

  const owner = String(
    (await client.query('SELECT quote_ident(current_user) AS name')).rows[0]!.name,
  );
  await run(client, await planMembership(client));
  await run(client, await planCreatePrivileges(client));
  await run(client, await planWeightOwnership(client));
  for (const role of JOB_ROLE_NAMES) await run(client, await planTableGrants(client, role));

  if (!apiRole) {
    options.warn?.(
      'API_ROLE is not set: the API role keeps no SELECT on the weight tables job_weights rebuilds',
    );
    return;
  }
  await run(client, await planApiGrants(client, apiRole));
  await run(client, await planDefaultPrivileges(client, WEIGHTS_ROLE, apiRole));
  await run(client, await planDefaultPrivileges(client, owner, apiRole));
}
