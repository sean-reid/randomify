import { DEFAULT_ALPHA, temperedWeight } from '@randomify/shared';
import type { SqlClient } from './export.js';
import { MAX_GENRES } from './backfill.js';

/**
 * Every statement reads this one copy, so all the weight tables describe the
 * same recordings even while the resolve job is writing.
 */
const STREAMABLE_SQL = `
CREATE TEMP TABLE wb_streamable ON COMMIT DROP AS
SELECT r.id AS recording_id, r.artist_id, r.release_group_id, r.genres,
       (floor(r.year / 10.0) * 10)::int AS decade, r.language, a.country
FROM public.recording r JOIN public.artist a ON a.id = r.artist_id`;

/** One (facet, value) row per facet value a recording carries. */
function facetRows(source: string, columns = ''): string {
  return `
  SELECT 'genre' AS facet, unnest(genres) AS value${columns} FROM ${source}
  UNION ALL
  SELECT 'decade', decade::text${columns} FROM ${source} WHERE decade IS NOT NULL
  UNION ALL
  SELECT 'country', country${columns} FROM ${source} WHERE country <> ''
  UNION ALL
  SELECT 'language', language${columns} FROM ${source} WHERE language <> ''`;
}

const COUNTS: readonly { table: string; sql: string }[] = [
  {
    table: 'wb_facet_artist',
    sql: `SELECT facet, value, artist_id, count(*)::int AS n
          FROM (${facetRows('wb_streamable', ', artist_id')}) f GROUP BY 1, 2, 3`,
  },
  {
    table: 'wb_facet',
    sql: `SELECT facet, value, sum(n)::int AS n FROM wb_facet_artist GROUP BY 1, 2`,
  },
  {
    table: 'wb_artist_rg',
    sql: `SELECT artist_id, release_group_id, count(*)::int AS n FROM wb_streamable GROUP BY 1, 2`,
  },
  {
    table: 'wb_artist',
    sql: `SELECT artist_id, sum(n)::int AS n FROM wb_artist_rg GROUP BY 1`,
  },
  {
    table: 'wb_rg',
    sql: `SELECT release_group_id, sum(n)::int AS n FROM wb_artist_rg GROUP BY 1`,
  },
];

/** Same rules as backfill(): the most common value wins, ties go to the lowest. */
const BACKFILL: readonly { table: string; sql: string }[] = [
  {
    table: 'wb_artist_genres',
    sql: `SELECT artist_id, array_agg(value ORDER BY rank) AS genres
          FROM (SELECT artist_id, value,
                       row_number() OVER (PARTITION BY artist_id
                                          ORDER BY n DESC, value COLLATE "C") AS rank
                FROM wb_facet_artist WHERE facet = 'genre') g
          WHERE rank <= ${MAX_GENRES} GROUP BY 1`,
  },
  {
    table: 'wb_artist_language',
    sql: `SELECT DISTINCT ON (artist_id) artist_id, value AS language
          FROM wb_facet_artist WHERE facet = 'language'
          ORDER BY artist_id, n DESC, value COLLATE "C"`,
  },
  {
    table: 'wb_rg_language',
    sql: `SELECT DISTINCT ON (release_group_id) release_group_id, language
          FROM (SELECT release_group_id, language, count(*) AS n
                FROM wb_streamable WHERE language <> '' GROUP BY 1, 2) l
          ORDER BY release_group_id, n DESC, language COLLATE "C"`,
  },
];

/** The normalizer sums whole release-group sizes, not the artist's share of each. */
const ARTIST_NORMALIZER_SQL = `
SELECT ar.artist_id, sum(t.weight ORDER BY ar.release_group_id COLLATE "C") AS total
FROM wb_artist_rg ar
JOIN wb_rg rg USING (release_group_id)
JOIN wb_tempered t ON t.n = rg.n
GROUP BY 1`;

const INSERTS: readonly string[] = [
  `INSERT INTO facet_value (facet_type, facet_id, weight, cum_weight)
   SELECT facet, value, weight,
          sum(weight) OVER (PARTITION BY facet ORDER BY value COLLATE "C")
   FROM wb_facet JOIN wb_tempered USING (n)`,
  `INSERT INTO facet_artist (facet_type, facet_id, artist_id, weight, cum_weight)
   SELECT facet, value, artist_id, weight,
          sum(weight) OVER (PARTITION BY facet, value ORDER BY artist_id COLLATE "C")
   FROM wb_facet_artist JOIN wb_tempered USING (n)`,
  `INSERT INTO artist_release_group (artist_id, release_group_id, weight, cum_weight)
   SELECT artist_id, release_group_id, weight,
          sum(weight) OVER (PARTITION BY artist_id ORDER BY release_group_id COLLATE "C")
   FROM wb_artist_rg JOIN wb_tempered USING (n)`,
  `INSERT INTO release_group_recording (release_group_id, recording_id, cum_index)
   SELECT release_group_id, recording_id,
          row_number() OVER (PARTITION BY release_group_id ORDER BY recording_id COLLATE "C")
   FROM wb_streamable`,
  `INSERT INTO sample_recording (recording_id, artist_id, weight, decade, country, language, genres)
   SELECT s.recording_id, s.artist_id, (ta.weight * tr.weight) / (norm.total * rg.n),
          s.decade, s.country, coalesce(s.language, rl.language, al.language),
          CASE WHEN cardinality(s.genres) > 0 THEN s.genres ELSE coalesce(ag.genres, '{}') END
   FROM wb_streamable s
   JOIN wb_artist a ON a.artist_id = s.artist_id
   JOIN wb_tempered ta ON ta.n = a.n
   JOIN wb_rg rg ON rg.release_group_id = s.release_group_id
   JOIN wb_tempered tr ON tr.n = rg.n
   JOIN wb_artist_normalizer norm ON norm.artist_id = s.artist_id
   LEFT JOIN wb_artist_genres ag ON ag.artist_id = s.artist_id
   LEFT JOIN wb_rg_language rl ON rl.release_group_id = s.release_group_id
   LEFT JOIN wb_artist_language al ON al.artist_id = s.artist_id`,
  `INSERT INTO facet_catalog (dimension, value, count)
   SELECT facet, value, count(*) FROM (${facetRows('sample_recording')}) f GROUP BY 1, 2`,
];

/**
 * Fill the empty weight tables on the search_path from the public corpus
 * without moving recordings out of Postgres. Equivalent to buildWeights plus
 * buildDerivedTables. Must run inside a transaction: the working tables are
 * dropped at commit. Returns the number of recordings indexed.
 */
export async function fillWeightTables(tx: SqlClient): Promise<number> {
  await tx.query(STREAMABLE_SQL);
  await tx.query('ANALYZE wb_streamable');
  for (const { table, sql } of [...COUNTS, ...BACKFILL]) await createWorkTable(tx, table, sql);
  await createTemperedTable(tx);
  await createWorkTable(tx, 'wb_artist_normalizer', ARTIST_NORMALIZER_SQL);
  for (const sql of INSERTS) await tx.query(sql);

  const { rows } = await tx.query('SELECT count(*)::int AS n FROM wb_streamable');
  return Number(rows[0]!.n);
}

async function createWorkTable(tx: SqlClient, table: string, sql: string): Promise<void> {
  await tx.query(`CREATE TEMP TABLE ${table} ON COMMIT DROP AS ${sql}`);
  await tx.query(`ANALYZE ${table}`);
}

/**
 * Postgres power() and Math.pow disagree in the last bit for some counts, so
 * the weight of each distinct count comes from temperedWeight.
 */
async function createTemperedTable(tx: SqlClient): Promise<void> {
  const { rows } = await tx.query(
    COUNTS.map(({ table }) => `SELECT n FROM ${table}`).join(' UNION '),
  );
  const counts = rows.map((row) => Number(row.n));
  await tx.query(
    `CREATE TEMP TABLE wb_tempered (n int PRIMARY KEY, weight double precision NOT NULL)
     ON COMMIT DROP`,
  );
  await tx.query(
    'INSERT INTO wb_tempered SELECT * FROM unnest($1::int[], $2::double precision[])',
    [counts, counts.map((n) => temperedWeight(n, DEFAULT_ALPHA))],
  );
  await tx.query('ANALYZE wb_tempered');
}
