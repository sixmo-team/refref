#!/bin/sh
set -efu

: "${PGDATA:=/var/lib/postgresql/data}"
: "${REFREF_DATA_MAX_KIB=1048576}"
: "${REFREF_MIN_FREE_KIB=8388608}"

unsigned() {
    case "$1" in ''|*[!0-9]*|0[0-9]*) return 1 ;; esac
    [ "$1" -ge 0 ] 2>/dev/null
}
for limit in "$REFREF_DATA_MAX_KIB" "$REFREF_MIN_FREE_KIB"; do
    unsigned "$limit" && [ "$limit" -gt 0 ] || exit 64
done

disk_ok() {
    metadata=$(stat -f -c '%a %S' "$PGDATA") || return 1
    set -- $metadata
    [ "$#" -eq 2 ] && unsigned "$1" && unsigned "$2" && [ "$2" -gt 0 ] || return 1
    [ "$1" -le $((9223372036854775807 / $2)) ] || return 1
    free=$(($1 * $2 / 1024))
    metadata=$(du -sk "$PGDATA") || return 1
    set -- $metadata
    [ "$#" -ge 2 ] && unsigned "$1" || return 1
    [ "$free" -ge "$REFREF_MIN_FREE_KIB" ] && [ "$1" -le "$REFREF_DATA_MAX_KIB" ]
}

disk_ok || { echo 'PostgreSQL disk guard refused startup' >&2; exit 78; }
[ "${1:-}" != --check ] || exit 0
[ "${1:-}" = postgres ] || exit 64
# The image entrypoint skips all init scripts once PG_VERSION exists. Never
# let a partial cluster (including an interrupted initdb) take that branch.
contents=$(ls -A "$PGDATA") || exit 78
if [ -n "$contents" ]; then
    [ -s "$PGDATA/PG_VERSION" ] && [ -s "$PGDATA/.refref-ready" ] || exit 78
    [ "$(cat "$PGDATA/.refref-ready")" = "${REFREF_INSTALLATION_ID:?}" ] || exit 78
fi

child=
shutdown() {
    trap '' TERM INT
    if [ -s "$PGDATA/postmaster.pid" ]; then
        pg_ctl -D "$PGDATA" -m fast -t 10 stop || true
    fi
    if [ -n "$child" ] && kill -TERM "$child" 2>/dev/null; then
        for attempt in 1 2 3 4 5 6 7 8 9 10; do
            kill -0 "$child" 2>/dev/null || break
            sleep 1
        done
        kill -KILL "$child" 2>/dev/null || true
    fi
    # Container exit also terminates initdb/psql in this PID namespace.
    exit "$1"
}
trap 'shutdown 0' TERM INT
/usr/local/bin/docker-entrypoint.sh "$@" &
child=$!
while kill -0 "$child" 2>/dev/null; do
    sleep 15 &
    wait $! || true
    kill -0 "$child" 2>/dev/null || break
    if ! disk_ok; then
        echo 'PostgreSQL disk guard stopping this instance' >&2
        shutdown 78
    fi
done
wait "$child"
