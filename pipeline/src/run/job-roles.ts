import { CORPUS_TABLES } from '../corpus/schema.js';
import type { JobName } from './job-lock.js';

export type JobRole = `job_${Exclude<JobName, 'migrate'>}`;

/** Where job_weights keeps the live weight tables and builds their replacements, once migrate has handed them over. */
export const WEIGHTS_SCHEMA = 'weights';
export const SCRATCH_SCHEMA = 'weights_next';

export const JOB_ROLE_NAMES: readonly JobRole[] = [
  'job_refresh',
  'job_resolve',
  'job_thumbs',
  'job_weights',
];

/** The role the web API connects as, through Hyperdrive. */
export const API_ROLE = 'api_reader';
export type ApiRole = typeof API_ROLE;

/** Every role migrate creates and holds to its grant table. */
export type ManagedRole = JobRole | ApiRole;
export const MANAGED_ROLE_NAMES: readonly ManagedRole[] = [...JOB_ROLE_NAMES, API_ROLE];

interface RoleSettings {
  /** Jobs: lock connection plus the pool the job opens (default 4, used one query at a time except resolve), plus one spare while the server reaps a dropped session. The API: Hyperdrive's per-config cap of about 20 origin connections, with half again for a second pool it may open elsewhere. */
  connectionLimit: number;
  /** Jobs: longest statement, held under the client's 20 minute query timeout. The API: the slowest read is a live facet aggregate, and Hyperdrive ends any statement at 60 seconds. */
  statementTimeout: string;
  /** Longest gap between statements inside one transaction. The API opens none. */
  idleInTransactionTimeout: string;
}

/** Per-role defaults, applied with ALTER ROLE. A session can still SET its own values. */
export const ROLE_SETTINGS: Record<ManagedRole, RoleSettings> = {
  api_reader: { connectionLimit: 30, statementTimeout: '15s', idleInTransactionTimeout: '10s' },
  job_refresh: { connectionLimit: 3, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_resolve: { connectionLimit: 6, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_thumbs: { connectionLimit: 3, statementTimeout: '5min', idleInTransactionTimeout: '30s' },
  job_weights: { connectionLimit: 3, statementTimeout: '18min', idleInTransactionTimeout: '1min' },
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
 * anything else it holds on a public table is revoked. job_weights builds in
 * the weights_next schema and owns nothing in public. api_reader reads the
 * tables the API queries; the weight tables carry it into `weights` with them.
 */
export const TABLE_GRANTS: Record<ManagedRole, Readonly<Record<string, readonly Grant[]>>> = {
  api_reader: Object.fromEntries(CORPUS_TABLES.map((table) => [table, [{ privilege: 'SELECT' }]])),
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
