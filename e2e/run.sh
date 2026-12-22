#!/bin/sh
# End-to-end test with throwaway data. Needs only Docker. KEEP=1 leaves the containers running afterwards.
cd "$(dirname "$0")/.." || exit 1
export POSTGRES_PASSWORD=e2e S3_ACCESS_KEY=e2eaccess S3_SECRET_KEY=e2esecret123 APP_SECRET=e2e-secret-e2e-secret
dc() { docker compose -p skywatch-e2e -f docker-compose.yml -f docker-compose.e2e.yml --profile tests "$@"; }
dc down -v --remove-orphans >/dev/null 2>&1
[ -n "$NO_BUILD" ] || dc build api web || exit 1
dc run --rm tests
result=$?
[ $result -eq 0 ] || dc logs --tail 60 api worker stub
[ -n "$KEEP" ] || dc down -v --remove-orphans >/dev/null 2>&1
exit $result
