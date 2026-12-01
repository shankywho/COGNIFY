#!/usr/bin/env bash
# Chaos test: SIGKILL a worker while runs are in progress, restart it, and
# check that every run completes without re-executing finished steps.
#
#   bash benchmarks/chaos.sh
#
# Uses the benchmark stack (see run-matrix.sh). Writes
# benchmarks/results/chaos.{json,report.json,inflight.txt,sink.json,log}.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
OUT="$ROOT/benchmarks/results"
mkdir -p "$OUT"

export COMPOSE_PROJECT_NAME=cognifybench
export POSTGRES_PORT="${POSTGRES_PORT:-55434}" REDIS_PORT="${REDIS_PORT:-56380}"
export API_PORT="${API_PORT:-3310}" WEB_PORT="${WEB_PORT:-5274}" SINK_PORT="${SINK_PORT:-8099}"
export MOCK_LLM_LATENCY_MS="${MOCK_LLM_LATENCY_MS:-200}"
RATE="${RATE:-12}" DURATION="${DURATION:-40s}"
KILL_AFTER="${KILL_AFTER:-15}" RESTART_AFTER="${RESTART_AFTER:-10}"

DC=(docker compose -f docker-compose.yml -f benchmarks/docker-compose.bench.yml)
export DATABASE_URL="postgresql://postgres:password@localhost:${POSTGRES_PORT}/cognify"
export DIRECT_URL="$DATABASE_URL"
export REDIS_URL="redis://localhost:${REDIS_PORT}"
export JWT_SECRET=dev_only_jwt_secret_change_me
API="http://localhost:${API_PORT}"
LOG="$OUT/chaos.log"
: >"$LOG"
log() { echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$LOG"; }

tsx() { (cd "$ROOT/cognify-server" && npx tsx "$@"); }

"${DC[@]}" up -d --build postgres redis migrate server worker sink >/dev/null 2>&1
"${DC[@]}" up -d --scale worker=2 --no-recreate worker >/dev/null 2>&1
until curl -sf "$API/" >/dev/null; do sleep 1; done
sleep 5
SETUP="$(tsx ../benchmarks/setup.ts | tail -1)"
TOKEN="$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$SETUP")"
curl -s -XPOST "localhost:${SINK_PORT}/reset" >/dev/null

SINCE=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
log "load: $RATE runs/s for $DURATION on 2 workers"
k6 run -q -e BASE_URL="$API" -e TOKEN="$TOKEN" -e WORKFLOW_ID=bench-workflow \
  -e RATE="$RATE" -e DURATION="$DURATION" benchmarks/load.js >/dev/null &
K6=$!

sleep "$KILL_AFTER"
VICTIM=cognifybench-worker-1
docker kill -s KILL "$VICTIM" >/dev/null
log "SIGKILL $VICTIM"
# Steps that were executing at the moment of the kill (on either worker).
"${DC[@]}" exec -T postgres psql -U postgres -d cognify -tAc \
  "select s.run_id || ',' || s.node_id from run_steps s join workflow_runs r on r.id = s.run_id
   where r.workflow_id = 'bench-workflow' and r.created_at >= '$SINCE' and s.status = 'RUNNING'" >"$OUT/chaos.inflight.txt"
log "steps RUNNING at kill: $(grep -c . "$OUT/chaos.inflight.txt" || true)"

sleep "$RESTART_AFTER"
docker start "$VICTIM" >/dev/null
log "restarted $VICTIM"

wait "$K6"
log "load finished; waiting for all runs to drain"
tsx ../benchmarks/report.ts --since "$SINCE" --label chaos --timeout 600 --out "$OUT/chaos.report.json" >/dev/null
curl -s "localhost:${SINK_PORT}/stats" >"$OUT/chaos.sink.json"
log "drained"

set +e
tsx ../benchmarks/chaos-check.ts --since "$SINCE" --inflight "$OUT/chaos.inflight.txt" \
  --sink "$OUT/chaos.sink.json" --out "$OUT/chaos.json" | tee -a "$LOG"
status=${PIPESTATUS[0]}
set -e
[ "$status" = 0 ] && log "PASSED" || log "FAILED"
exit "$status"
