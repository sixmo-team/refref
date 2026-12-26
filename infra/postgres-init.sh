#!/bin/sh
set -eu

secret() {
    value=$(cat "/run/secrets/$1") || return 1
    case "$value" in *[!0-9a-f]*) return 1 ;; esac
    [ "${#value}" -eq 64 ] || return 1
    printf '%s' "$value"
}
case "$POSTGRES_DB:$POSTGRES_USER" in
    refref:refref_admin) marker=${REFREF_INSTALLATION_ID:?}; durability=on; roles='refref_migrator refref_app' ;;
    refref_test:refref_test_admin) marker=${REFREF_TEST_MARKER:?}; durability=off; roles=refref_test ;;
    *) exit 64 ;;
esac
export marker

if [ "${1:-}" = --health ]; then
    [ "$(cat "$PGDATA/.refref-ready")" = "$marker" ] || exit 1
    export durability
    for role in $roles; do
        PGPASSWORD=$(secret "$role") || exit 1
        export PGPASSWORD
        result=$(psql -XAtq -h 127.0.0.1 -v ON_ERROR_STOP=1 -U "$role" -d "$POSTGRES_DB" <<'SQL'
\getenv expected marker
\getenv durability durability
SELECT current_user FROM pg_roles WHERE rolname = current_user
  AND NOT (rolsuper OR rolcreaterole OR rolreplication OR rolbypassrls)
  AND rolcreatedb = (current_user = 'refref_test')
  AND current_setting('fsync') = :'durability'
  AND current_setting('full_page_writes') = :'durability'
  AND (SELECT marker FROM refref_guard.installation) = :'expected'::uuid;
SQL
        ) || exit 1
        [ "$result" = "$role" ] || exit 1
    done
    exit 0
fi

admin=$(secret "$POSTGRES_USER") || exit 64
for role in $roles; do
    password=$(secret "$role") || exit 64
    [ "$password" != "$admin" ] || exit 64
    export "$role=$password"
done
if [ "$POSTGRES_DB" = refref ]; then
    [ "$refref_migrator" != "$refref_app" ] || exit 64
fi
# The image runs this script against its temporary Unix socket. \getenv
# avoids passing secrets in argv; no statement/error logging during setup.
PGPASSWORD=$admin psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=terse -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
\getenv marker marker
BEGIN;
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL password_encryption = 'scram-sha-256';
REVOKE ALL ON DATABASE postgres, template1 FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA refref_guard;
REVOKE ALL ON SCHEMA refref_guard FROM PUBLIC;
CREATE TABLE refref_guard.installation (marker uuid PRIMARY KEY);
SELECT current_database() = 'refref_test' AS testing \gset
\if :testing
  \getenv owner_password refref_test
  CREATE ROLE refref_test LOGIN CREATEDB NOSUPERUSER NOCREATEROLE PASSWORD :'owner_password';
  REVOKE ALL ON DATABASE refref_test FROM PUBLIC;
  GRANT CONNECT ON DATABASE refref_test TO refref_test;
  GRANT USAGE ON SCHEMA refref_guard TO refref_test;
  GRANT SELECT ON refref_guard.installation TO refref_test;
\else
  \getenv migrator_password refref_migrator
  \getenv app_password refref_app
  CREATE ROLE refref_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'migrator_password';
  CREATE ROLE refref_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 12 PASSWORD :'app_password';
  ALTER DATABASE refref OWNER TO refref_migrator;
  REVOKE ALL ON DATABASE refref FROM PUBLIC;
  GRANT CONNECT ON DATABASE refref TO refref_app;
  ALTER SCHEMA public OWNER TO refref_migrator;
  GRANT USAGE ON SCHEMA public TO refref_app;
  GRANT USAGE ON SCHEMA refref_guard TO refref_migrator, refref_app;
  GRANT SELECT ON refref_guard.installation TO refref_migrator, refref_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO refref_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO refref_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE refref_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO refref_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE refref_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO refref_app;
  ALTER ROLE refref_app SET statement_timeout = '5s';
  ALTER ROLE refref_app SET lock_timeout = '2s';
  ALTER ROLE refref_app SET idle_in_transaction_session_timeout = '10s';
\endif
INSERT INTO refref_guard.installation VALUES (:'marker'::uuid);
COMMIT;
SQL
printf '%s\n' "$marker" > "$PGDATA/.refref-ready.tmp"
mv "$PGDATA/.refref-ready.tmp" "$PGDATA/.refref-ready"
