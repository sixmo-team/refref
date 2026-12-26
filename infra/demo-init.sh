#!/bin/sh
# Only the isolated demo cluster runs this transaction, on first startup.
set -eu
[ "$POSTGRES_USER:$POSTGRES_DB" = refref_demo_admin:refref_demo ] || exit 64
for secret in "$POSTGRES_PASSWORD" "$REFREF_DEMO_MIGRATOR" "$REFREF_DEMO_DB"; do
  case "$secret" in *[!0-9a-f]*) exit 64 ;; esac
  [ "${#secret}" -eq 64 ] || exit 64
done
[ "$POSTGRES_PASSWORD" != "$REFREF_DEMO_DB" ] && [ "$POSTGRES_PASSWORD" != "$REFREF_DEMO_MIGRATOR" ] &&
  [ "$REFREF_DEMO_MIGRATOR" != "$REFREF_DEMO_DB" ] || exit 64
PGPASSWORD=$POSTGRES_PASSWORD psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=terse -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
\getenv marker REFREF_DEMO_ID
\getenv migrator REFREF_DEMO_MIGRATOR
\getenv app REFREF_DEMO_DB
BEGIN;
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL password_encryption = 'scram-sha-256';
CREATE ROLE refref_demo_migrator LOGIN PASSWORD :'migrator';
CREATE ROLE refref_demo LOGIN PASSWORD :'app';
REVOKE ALL ON DATABASE postgres, template1, refref_demo FROM PUBLIC;
ALTER DATABASE refref_demo OWNER TO refref_demo_migrator;
ALTER SCHEMA public OWNER TO refref_demo_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE refref_demo TO refref_demo;
GRANT USAGE ON SCHEMA public TO refref_demo;
ALTER DEFAULT PRIVILEGES FOR ROLE refref_demo_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO refref_demo;
ALTER DEFAULT PRIVILEGES FOR ROLE refref_demo_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO refref_demo;
CREATE SCHEMA refref_guard;
REVOKE ALL ON SCHEMA refref_guard FROM PUBLIC;
CREATE TABLE refref_guard.installation (marker uuid PRIMARY KEY);
INSERT INTO refref_guard.installation VALUES (:'marker'::uuid);
CREATE TABLE refref_guard.demo_owner (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), user_id text NOT NULL, workspace_id text NOT NULL
);
GRANT USAGE ON SCHEMA refref_guard TO refref_demo, refref_demo_migrator;
GRANT SELECT ON refref_guard.installation TO refref_demo, refref_demo_migrator;
GRANT SELECT, INSERT ON refref_guard.demo_owner TO refref_demo;
COMMIT;
SQL
