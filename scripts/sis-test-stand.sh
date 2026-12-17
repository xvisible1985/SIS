#!/usr/bin/env bash
set -euo pipefail
umask 077

bundle=${1:?Test bundle required}
[[ $bundle =~ ^/root/sis-integration-[a-f0-9]{32}\.tar\.gz$ && -f $bundle ]]
stand=/root/sis-integration
db=sis-test-timescale
redis=sis-test-redis
mkdir -p "$stand"
work=$(mktemp -d "$stand/run.XXXXXXXX")
created=0

db_exec() {
    docker exec -e PGPASSWORD=sis_secret "$db" psql -X -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p 6432 -U sis -d postgres "$@"
}

cleanup() {
    if ((created)); then
        db_exec -c 'DROP DATABASE IF EXISTS sis WITH (FORCE)' >/dev/null || true
        docker exec "$redis" redis-cli FLUSHDB >/dev/null || true
    fi
    rm -f -- "$bundle"
    if [[ $work == "$stand"/run.* ]]; then rm -rf -- "$work"; fi
}
trap cleanup EXIT

exec 9>"$stand/run.lock"
flock -w 180 9
tar -xzf "$bundle" -C "$work"
test -s "$work/api-gateway.test"
pattern=$(cat "$work/test-pattern.txt")
minimum=$(cat "$work/minimum-passes.txt")
[[ -n $pattern && $minimum =~ ^[1-9][0-9]*$ ]]
chmod 700 "$work/api-gateway.test"
mkdir -p "$work/services/api-gateway"

if ! docker container inspect "$db" >/dev/null 2>&1; then
    docker run -d --name "$db" --label sis.scope=integration --network none --restart unless-stopped \
        --memory 640m -v sis-test-pgdata:/var/lib/postgresql/data \
        -e POSTGRES_USER=sis -e POSTGRES_PASSWORD=sis_secret -e POSTGRES_DB=postgres \
        timescale/timescaledb:2.26.3-pg16 postgres -p 6432 -c shared_buffers=64MB -c max_connections=30 >/dev/null
fi
[[ $(docker inspect -f '{{index .Config.Labels "sis.scope"}}:{{.HostConfig.NetworkMode}}' "$db") == integration:none ]]
if [[ $(docker inspect -f '{{.State.Running}}' "$db") != true ]]; then docker start "$db" >/dev/null; fi
for i in $(seq 1 40); do
    if db_exec -c 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
done
db_exec -c 'SELECT 1' >/dev/null

if ! docker container inspect "$redis" >/dev/null 2>&1; then
    docker run -d --name "$redis" --label sis.scope=integration --network "container:$db" \
        --memory 128m redis:7-alpine redis-server --save "" --appendonly no >/dev/null
fi
db_id=$(docker inspect -f '{{.Id}}' "$db")
redis_isolation=$(docker inspect -f '{{index .Config.Labels "sis.scope"}}:{{.HostConfig.NetworkMode}}' "$redis")
[[ $redis_isolation == "integration:container:$db_id" || $redis_isolation == "integration:container:$db" ]]
network_namespace() {
    local pid
    pid=$(docker inspect -f '{{.State.Pid}}' "$1")
    readlink "/proc/$pid/ns/net"
}
if [[ $(docker inspect -f '{{.State.Running}}' "$redis") != true ]]; then
    docker start "$redis" >/dev/null
elif [[ $(network_namespace "$redis") != "$(network_namespace "$db")" ]]; then
    docker restart "$redis" >/dev/null
fi
[[ $(network_namespace "$redis") == "$(network_namespace "$db")" ]]
for i in $(seq 1 15); do
    if [[ $(docker exec "$redis" redis-cli ping 2>/dev/null || true) == PONG ]]; then break; fi
    sleep 1
done
[[ $(docker exec "$redis" redis-cli ping) == PONG ]]

db_exec -c 'DROP DATABASE IF EXISTS sis WITH (FORCE)' -c 'CREATE DATABASE sis OWNER sis' >/dev/null
created=1
docker exec "$redis" redis-cli FLUSHDB >/dev/null
printf 'Stand containers: PostgreSQL %.12s, Redis %.12s\n' "$db_id" "$(docker inspect -f '{{.Id}}' "$redis")"

docker run --rm --network "container:$db" --memory 384m \
    -v "$work:/work:ro" -w /work/services/api-gateway \
    --entrypoint /work/api-gateway.test redis:7-alpine \
    -test.v -test.count=1 -test.timeout=90s -test.run "$pattern" | tee "$stand/latest.log"
passes=$(grep -c '^--- PASS:' "$stand/latest.log" || true)
if grep -q '^[[:space:]]*--- SKIP:' "$stand/latest.log" || ((passes < minimum)); then
    printf 'Expected at least %s passing tests and no skips; found %s passes.\n' "$minimum" "$passes" >&2
    exit 1
fi
printf 'Verified %s passing tests, zero skipped.\n' "$passes"
