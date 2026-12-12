import { WEIGHT_TABLES } from '../corpus/schema.js';

export const SCRATCH_SCHEMA = 'weights_next';
export const SWAP_FUNCTION = 'public.swap_weight_tables()';

const TABLE_LIST = WEIGHT_TABLES.map((t) => `'${t}'`).join(', ');

/**
 * The body of swap_weight_tables(). It runs as the database owner with a
 * search_path of pg_catalog and refuses a scratch table that carries anything
 * the owner's later maintenance would execute on behalf of the table: triggers,
 * rules, policies, expression or partial indexes, extended statistics, or a
 * column or index operator class from outside pg_catalog.
 */
export const SWAP_BODY = `
DECLARE
  tables text[] := ARRAY[${TABLE_LIST}];
  t text;
  oid_ pg_catalog.oid;
BEGIN
  FOREACH t IN ARRAY tables LOOP
    oid_ := pg_catalog.to_regclass(pg_catalog.format('${SCRATCH_SCHEMA}.%I', t));
    IF oid_ IS NULL THEN
      RAISE EXCEPTION '${SCRATCH_SCHEMA}.% is missing', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = oid_
                 AND (c.relkind <> 'r' OR c.relhastriggers OR c.relhasrules OR c.relrowsecurity
                      OR c.relispartition OR c.relhassubclass))
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
                  WHERE i.indrelid = oid_ AND (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL))
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
                  CROSS JOIN LATERAL pg_catalog.unnest(i.indclass::pg_catalog.oid[]) AS k(opc)
                  JOIN pg_catalog.pg_opclass o ON o.oid = k.opc
                  WHERE i.indrelid = oid_ AND o.opcnamespace <> 'pg_catalog'::pg_catalog.regnamespace)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                  JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
                  WHERE a.attrelid = oid_ AND a.attnum > 0 AND NOT a.attisdropped
                    AND ty.typnamespace <> 'pg_catalog'::pg_catalog.regnamespace)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_statistic_ext e WHERE e.stxrelid = oid_)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = oid_)
    THEN
      RAISE EXCEPTION '${SCRATCH_SCHEMA}.% holds objects the swap does not accept', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE pg_catalog.format('DROP TABLE IF EXISTS public.%I', t);
  END LOOP;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ${SCRATCH_SCHEMA}.%I SET SCHEMA public', t);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I OWNER TO %I', t, current_user);
  END LOOP;
END;
`;

export const SWAP_DDL = `CREATE OR REPLACE FUNCTION ${SWAP_FUNCTION} RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $swap$${SWAP_BODY}$swap$`;
