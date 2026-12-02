#!/usr/bin/env bash
# Runs tests/integration against real Postgres + Redis from the root docker-compose.yml.
# Uses a separate database (cognify_test) and Redis DB 15; both are wiped by the tests.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(cd .. && pwd)"
PG_PORT="${POSTGRES_PORT:-5432}"
RD_PORT="${REDIS_PORT:-6379}"

export DATABASE_URL="${TEST_DATABASE_URL:-postgresql://postgres:password@localhost:${PG_PORT}/cognify_test}"
export DIRECT_URL="$DATABASE_URL"
export REDIS_URL="${TEST_REDIS_URL:-redis://localhost:${RD_PORT}/15}"
export LLM_PROVIDER=mock
export NODE_ENV=test
# HTTP node tests call servers on this machine, which the SSRF guard blocks by default.
export HTTP_NODE_ALLOWED_HOSTS=127.0.0.1

if [ -z "${TEST_DATABASE_URL:-}" ]; then
  docker compose -f "$ROOT/docker-compose.yml" up -d --wait postgres redis >/dev/null
  docker compose -f "$ROOT/docker-compose.yml" exec -T postgres \
    psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='cognify_test'" | grep -q 1 \
    || docker compose -f "$ROOT/docker-compose.yml" exec -T postgres psql -U postgres -c "CREATE DATABASE cognify_test" >/dev/null
fi

npx prisma migrate deploy >/dev/null
# Let the shell expand the default: Node 20 does not expand globs given to --test.
[ $# -gt 0 ] || set -- tests/integration/*.test.ts
npx tsx --test --test-concurrency=1 "$@"
