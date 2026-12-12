#!/usr/bin/env bash
# Throughput and latency of the workflow engine with 1, 2 and 3 worker processes.
#
#   bash benchmarks/run-matrix.sh            # all of 1 2 3 workers
#   WORKERS="1" bash benchmarks/run-matrix.sh
#
# Per worker count it runs two k6 tests against the benchmark workflow
# (trigger -> LLM -> condition -> HTTP -> LLM, mock LLM at MOCK_LLM_LATENCY_MS):
#   saturation: SAT_RATE runs/s for SAT_DURATION, above what the workers can
#               process, so completed runs / time = maximum throughput.
#   steady:     STEADY_RATE runs/s for STEADY_DURATION, to measure latency
#               below saturation.
# report.ts reads run timestamps from Postgres after each test drains.
# Raw results go to benchmarks/results/.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
OUT="$ROOT/benchmarks/results"
mkdir -p "$OUT"

export COMPOSE_PROJECT_NAME=cognifybench
export POSTGRES_PORT="${POSTGRES_PORT:-55434}" REDIS_PORT="${REDIS_PORT:-56380}"
export API_PORT="${API_PORT:-3310}" WEB_PORT="${WEB_PORT:-5274}" SINK_PORT="${SINK_PORT:-8099}"
export MOCK_LLM_LATENCY_MS="${MOCK_LLM_LATENCY_MS:-200}"
export WORKFLOW_WORKER_CONCURRENCY="${WORKFLOW_WORKER_CONCURRENCY:-5}"
WORKERS="${WORKERS:-1 2 3}"
SAT_RATE="${SAT_RATE:-45}" SAT_DURATION="${SAT_DURATION:-30s}"
STEADY_RATE="${STEADY_RATE:-8}" STEADY_DURATION="${STEADY_DURATION:-30s}"
# PREFIX keeps extra experiments (e.g. PREFIX=probe-c50-) from overwriting the main matrix.
PREFIX="${PREFIX:-}"

DC=(docker compose -f docker-compose.yml -f benchmarks/docker-compose.bench.yml)
SERVICES=(postgres redis migrate server worker sink)
# COMPOSE_OVERRIDE: one extra compose file, e.g. resource limits.
[ -z "${COMPOSE_OVERRIDE:-}" ] || DC+=(-f "$COMPOSE_OVERRIDE")
# SCALE=1: API_REPLICAS API containers behind a load balancer, plus PgBouncer.
if [ "${SCALE:-}" = 1 ]; then
  export API_REPLICAS="${API_REPLICAS:-2}"
  DC+=(-f docker-compose.scale.yml)
  SERVICES+=(pgbouncer lb)
fi
export DATABASE_URL="postgresql://postgres:password@localhost:${POSTGRES_PORT}/cognify"
export DIRECT_URL="$DATABASE_URL"
export REDIS_URL="redis://localhost:${REDIS_PORT}"
export JWT_SECRET=dev_only_jwt_secret_change_me
API="http://localhost:${API_PORT}"

tsx() { (cd "$ROOT/cognify-server" && npx tsx "$@"); }

echo "Starting stack..."
"${DC[@]}" up -d --build --remove-orphans "${SERVICES[@]}" >/dev/null
until curl -sf "$API/" >/dev/null; do sleep 1; done
SETUP="$(tsx ../benchmarks/setup.ts | tail -1)"
TOKEN="$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$SETUP")"

# Environment the numbers were measured on.
cat >"$OUT/${PREFIX}environment.json" <<EOF
{
  "git": "$(git rev-parse --short HEAD)$(git diff --quiet || echo '-dirty')",
  "date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "host": "$(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -m), $(sysctl -n hw.ncpu 2>/dev/null) cores, $(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 )) GB",
  "docker": "$(docker info --format '{{.NCPU}} CPUs, {{.MemTotal}} bytes')",
  "mockLlmLatencyMs": $MOCK_LLM_LATENCY_MS,
  "workerConcurrency": $WORKFLOW_WORKER_CONCURRENCY,
  "apiReplicas": $([ "${SCALE:-}" = 1 ] && echo "$API_REPLICAS" || echo 1),
  "pgbouncer": $([ "${SCALE:-}" = 1 ] && echo true || echo false),
  "workflow": "trigger -> ai -> condition -> http (local sink) -> ai: 5 steps, 2 mock LLM calls",
  "saturation": { "rate": $SAT_RATE, "duration": "$SAT_DURATION" },
  "steady": { "rate": $STEADY_RATE, "duration": "$STEADY_DURATION" }
}
EOF

# Samples container CPU/memory, Postgres connections and Redis ops every 2s.
sample() {
  local file="$1"
  : >"$file"
  while true; do
    local t; t=$(date -u +%H:%M:%S)
    docker stats --no-stream --format "{{.Name}},{{.CPUPerc}},{{.MemUsage}}" \
      | grep '^cognifybench-' | sed "s/^/stats,$t,/" >>"$file" || true
    local pg; pg=$("${DC[@]}" exec -T postgres psql -U postgres -d cognify -tAc \
      "select count(*) filter (where state='active'), count(*) from pg_stat_activity where datname='cognify'" 2>/dev/null | tr '|' ',')
    echo "pg,$t,$pg" >>"$file"
    local ops; ops=$("${DC[@]}" exec -T redis redis-cli info stats 2>/dev/null | grep instantaneous_ops_per_sec | cut -d: -f2 | tr -d '\r')
    echo "redis,$t,$ops" >>"$file"
    sleep 2
  done
}

run_test() {
  local name="$1" rate="$2" duration="$3"
  echo "  $name: $rate runs/s for $duration"
  curl -s -XPOST "localhost:${SINK_PORT}/reset" >/dev/null
  local since; since=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  sample "$OUT/$name.samples.csv" &
  local sampler=$!
  k6 run -q --summary-export "$OUT/$name.k6.json" \
    -e BASE_URL="$API" -e TOKEN="$TOKEN" -e WORKFLOW_ID=bench-workflow \
    -e RATE="$rate" -e DURATION="$duration" benchmarks/load.js >/dev/null
  tsx ../benchmarks/report.ts --since "$since" --label "$name" --timeout 900 --out "$OUT/$name.json" >/dev/null
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
  curl -s "localhost:${SINK_PORT}/stats" >"$OUT/$name.sink.json"
  node -e '
    const r = require(process.argv[1]);
    console.log(`    ${r.completed}/${r.runs} completed, ${r.throughputRunsPerSec} runs/s, e2e p50/p95/p99 ${r.endToEndMs.p50}/${r.endToEndMs.p95}/${r.endToEndMs.p99} ms, steps re-run ${r.stepsReRun}`);
  ' "$OUT/$name.json"
}

for w in $WORKERS; do
  echo "Workers: $w"
  "${DC[@]}" up -d --scale worker="$w" --no-recreate worker >/dev/null
  # Let new workers connect before load starts.
  sleep 5
  run_test "${PREFIX}w${w}-saturation" "$SAT_RATE" "$SAT_DURATION"
  [ "${SKIP_STEADY:-}" = 1 ] || run_test "${PREFIX}w${w}-steady" "$STEADY_RATE" "$STEADY_DURATION"
done

echo "Results in benchmarks/results/"
