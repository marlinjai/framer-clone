-- Rollback of 20261128120000_catalog_operation_audits. NOT run by `prisma migrate deploy` (Prisma reads migration.sql
-- only); run by hand, in ONE transaction:
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -1 -f prisma/migrations/20261128120000_catalog_operation_audits/rollback.sql
--
-- Leaving the table in place after a code rollback is the default and harmless; running this script is a destructive
-- step that needs its own explicit authorization: it destroys the record of what agents changed in the catalogues. Do
-- NOT run `prisma migrate resolve --rolled-back` for it: that works only for a migration that FAILED. This script
-- forgets the migration itself, so a later deploy of the same commit applies it again. It drops only this migration's
-- table (its indexes go with it) and deletes only this migration's row of Prisma's history.
--
-- It sets its own search path and names every object with its schema, like every file the operator applies as a
-- superuser.
SET search_path = pg_catalog, pg_temp;
DROP TABLE IF EXISTS "public"."catalog_operation_audits";
DO $$
BEGIN
    IF pg_catalog.to_regclass('public._prisma_migrations') IS NOT NULL THEN
        DELETE FROM "public"."_prisma_migrations" WHERE "migration_name" = '20261128120000_catalog_operation_audits';
    END IF;
END $$;
