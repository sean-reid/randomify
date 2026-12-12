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
 * the weights_next schema and owns nothing in public.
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
