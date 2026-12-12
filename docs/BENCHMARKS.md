# Benchmarks

Every number here comes from a script in [`benchmarks/`](../benchmarks) and a raw result file in [`benchmarks/results/`](../benchmarks/results). Nothing is estimated.

## Setup

- **Machine:** Apple M4, 10 cores, 16 GB. Docker Desktop VM: 10 CPUs, 7.7 GB. Other projects' containers were running on the same machine, so absolute numbers are a lower bound for a dedicated host.
- **Stack:** the normal `docker-compose.yml` plus [`benchmarks/docker-compose.bench.yml`](../benchmarks/docker-compose.bench.yml): 1 API process, N worker processes, Postgres 16 (pgvector), Redis 7.
- **LLM:** the offline mock provider with a fixed 200 ms delay per call, so results are repeatable and cost nothing. Real providers add their own latency on top of the engine overhead measured here.
- **Workflow:** `trigger -> ai -> condition -> http -> ai`: 5 steps, 2 LLM calls, 1 HTTP call to a local sink that counts deliveries per `Idempotency-Key`.
- **Load:** k6 at a constant arrival rate ([`load.js`](../benchmarks/load.js)). Latency is not taken from k6: [`report.ts`](../benchmarks/report.ts) reads each run's `created_at`, `started_at` and `completed_at` from Postgres after the queue drains.
  - *end-to-end* = completed − created (API accepted the run → run finished)
  - *queue wait* = started − created
  - *throughput* = completed runs ÷ (last completion − first creation)
- **Code:** the 1/2/3-worker matrix ran at commit `480a981` (plus a fix to the sink's file path). The concurrency probe ran at `680270b` plus the OpenTelemetry code, which was present but switched off (no `OTEL_EXPORTER_OTLP_ENDPOINT`). Commit messages were later rewritten without code changes: `480a981`, as recorded in `results/`, is now `dde581f`, and `680270b` is now `81430e4`.

Reproduce:

```bash
bash benchmarks/run-matrix.sh            # ~10 min; writes benchmarks/results/
cd cognify-server && npx tsx ../benchmarks/summarize.ts
```

## Results: scaling workers (5 concurrent runs per worker)

Throughput: 45 runs/s offered for 30 s, which is more than 3 workers can process. Latency: 8 runs/s for 30 s, below what 1 worker can process.

| Workers | Max throughput (runs/s) | Saturation runs completed | e2e p50 (ms) | e2e p95 (ms) | e2e p99 (ms) | queue wait p95 (ms) | Steps re-run |
|---|---|---|---|---|---|---|---|
| 1 | 9.75 | 1350/1350 | 434 | 442 | 482 | 7 | 0 |
| 2 | 21.73 | 1350/1350 | 433 | 441 | 448 | 7 | 0 |
| 3 | 32.6 | 1351/1351 | 434 | 442 | 448 | 7 | 0 |

![Throughput by worker count](../benchmarks/results/scaling.svg)

- Below saturation, a run takes about 434 ms end to end, of which 400 ms is the two mock LLM calls. The engine itself (queueing, 5 step writes, events, ledger) adds about 34 ms at p50.
- Across the 4,773 runs of the matrix (saturation and steady), all completed, no step executed twice, and the sink saw no duplicate HTTP delivery.
- Throughput grows close to linearly with workers (×2.2 at 2 workers, ×3.3 at 3). The single-worker run was the first test after the stack started and came out lower per worker than the others (9.75 vs about 10.9 runs/s).

### What limits throughput here

Not the hardware. During the 3-worker saturation test (median of 2 s samples): each worker used 37–46% of one core, Postgres 19%, Redis 9%, the API 42%, and no sample showed more than 2 active Postgres queries.

The limit is the worker's slot count. Each worker runs 5 workflows at a time (`WORKFLOW_WORKER_CONCURRENCY`), and each run spends ~440 ms mostly waiting on the LLM, so one worker tops out near 5 ÷ 0.44 s ≈ 11 runs/s. With real LLM calls of several seconds, the same 5 slots give far lower throughput, so slot count, not CPU, is the first thing to tune.

## Worker slots

One worker, 60 runs/s offered for 20 s, same workflow and mock LLM, one run per value (`PREFIX=slots-c<N>-` in [`results/`](../benchmarks/results/)). Measured after the matrix above, on the same laptop with unrelated idle containers running.

| `WORKFLOW_WORKER_CONCURRENCY` | Throughput (runs/s) | Execution p50 / p95 (ms) | Runs completed |
|---|---|---|---|
| 5 | 10.07 | 479 / 514 | 1201/1201 |
| 10 | 19.84 | 469 / 576 | 1201/1201 |
| 20 | 28.43 | 540 / 966 | 1129/1129 |
| 40 | 35.33 | 910 / 1465 | 1187/1187 |

The default is now 20: 2.8 times the throughput of 5, before execution time starts to double. With a real model that takes seconds, a slot waits longer and costs no more CPU. The matrix above was run with 5.

### On a small instance

The same test with the worker capped at 0.5 CPU and 512 MB, about the size of a Render `starter` instance, 20 runs/s offered, two rounds (`PREFIX=render1-…` and `render2-…`):

```bash
COMPOSE_OVERRIDE=benchmarks/docker-compose.render.yml bash benchmarks/run-matrix.sh
```

| `WORKFLOW_WORKER_CONCURRENCY` | Throughput (runs/s) | Execution p50 / p95 (ms) | Peak worker memory (MiB) |
|---|---|---|---|
| 5 | 10.5, 10.02 | 441 / 559, 450 / 596 | 72, 75 |
| 20 | 17.63, 17.29 | 993 / 1399, 988 / 1321 | 77, 77 |

At 20 the CPU cap is reached: throughput is about 1.7 times higher and each run takes about twice as long to execute. No worker was killed for memory. This is a local approximation, not a measurement on Render.

## Probe: 50 concurrent runs per worker

To find what breaks once slots are not the limit, [`run-matrix.sh`](../benchmarks/run-matrix.sh) was run with `WORKFLOW_WORKER_CONCURRENCY=50` and 150 runs/s offered for 20 s (`PREFIX=probe-c50-`).

| Workers | Throughput (runs/s) | Runs completed | Execution p50 / p95 (ms) | API p95 (ms) | Postgres connections (max) |
|---|---|---|---|---|---|
| 1 | 42.88 | 2702/2702 | 953 / 1101 | 2,642 | 44 |
| 3 | 67.64 | 1801/1802 | 604 / 810 | 6,212 | 86 |

What the samples show:

1. **1 worker × 50 slots is CPU-bound.** The worker container used a median 5.5 cores (Node plus Prisma's query engine). Execution time per run doubled from ~440 ms to 953 ms: the engine's own work, not the LLM, now dominates.
2. **With 3 workers the single API process becomes the bottleneck.** It ran at about one full core (Node's event loop), POST /run p95 rose to 6.2 s, and k6 could only deliver 1,802 of the 3,000 requests it intended in 20 s. Throughput (67.64 runs/s) is the rate the API could accept, not what the workers could process.
3. **Postgres connections approach the limit.** Each Node process opens up to 21 pooled connections (Prisma default: 2 × CPUs + 1). 4 processes reached 86 of Postgres's `max_connections = 100`. Postgres itself used a median 1.5 cores, with up to 59 active queries in a sample.
4. **One request failed under pool pressure.** One `POST /run` timed out waiting more than 2 s for a pooled connection to start the credit-reservation transaction (`Unable to start a transaction in the given time`). The API marked that run FAILED before any step ran and returned an error, so no partial run happened and no credits were taken. It went through the route's generic 500 path. Since this run, the API answers 503 with `Retry-After`, so clients back off.

## Chaos: killing a worker under load

[`benchmarks/chaos.sh`](../benchmarks/chaos.sh): 2 workers, 12 runs/s for 40 s. After 15 s worker-1 gets `SIGKILL` (no graceful shutdown); 10 s later it is started again. Right after the kill the script records which steps were `RUNNING`; [`chaos-check.ts`](../benchmarks/chaos-check.ts) then checks the outcome. Full output: [`results/chaos.json`](../benchmarks/results/chaos.json), [`results/chaos.log`](../benchmarks/results/chaos.log).

| Check | Result |
|---|---|
| Runs completed | 481 / 481 |
| Steps `RUNNING` at the kill (both workers) | 7 |
| Steps executed again (attempt 2) | 2, both in the in-flight set |
| Finished steps executed again | 0 |
| HTTP deliveries per key | 481 requests, 481 distinct keys, 0 repeated |
| Runs charged more than once | 0 |

- The 2 re-executed steps were LLM steps that were mid-call on the killed worker. A step interrupted mid-flight runs again (at-least-once); everything that had finished stayed finished.
- No HTTP step happened to be in flight at the kill, so this run did not exercise a repeated HTTP delivery. That case is covered by `cognify-server/tests/integration/workerCrash.test.ts`, which kills a worker during an HTTP step and asserts both deliveries carry the same `Idempotency-Key`.
- Recovery is not instant: runs held by the killed worker waited for BullMQ's lock to expire before another worker took them (slowest run 40.6 s; p95 1.2 s). The delay is set by `WORKFLOW_LOCK_MS` and `WORKFLOW_STALLED_INTERVAL_MS` (30 s each by default); lowering them speeds up recovery at the cost of more Redis lock renewals.

Reproduce: `bash benchmarks/chaos.sh` (exits non-zero if any check fails).

## What breaks at 10× and how to fix it

The 3-worker setup completes 32.6 runs/s; 10× is roughly 300 runs/s. In the order the probe hit them:

1. **API event loop (~1 core).** Run more API replicas behind a load balancer. The API is stateless (sessions are JWTs, socket fan-out already goes through the Redis adapter), so this is a deployment change.
2. **Postgres connections.** 10 workers plus the API with default pools would open ~231 connections (11 × 21) and fail at 100. Put PgBouncer (transaction mode) in front of Postgres and set an explicit, small `connection_limit` per process. Both are tried below.
3. **Writes per run.** Reading the code path, one 5-step run issues 18 database writes (run row and status updates, a create and an update per step, reservation and settlement ledger rows). At 300 runs/s that is about 5,400 writes per second on one primary. Options: batch step-status writes, move telemetry-only fields out of the hot path, and partition `run_steps` by time.
4. **Redis.** About 125 Redis operations per run (median 8,482 ops/s sampled during the 3-worker probe ÷ 67.64 runs/s; BullMQ plus run events). 10× (≈ 40k ops/s) is still within a single Redis instance, but the per-run event `INCR` and pub/sub fan-out should be watched; Redis is not the first limit.
5. **Worker CPU.** At high slot counts a worker becomes CPU-bound. Scale workers horizontally (shown linear above) rather than raising slots per process.

### API replicas and PgBouncer

`docker-compose.scale.yml` runs several API containers behind nginx, with PgBouncer (transaction mode, 40 Postgres connections) in front of Postgres:

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up --build --scale worker=3
```

3 workers with 50 slots each, 150 runs/s offered for 20 s, two rounds per setup (`PREFIX=q1-…` and `q2-…` in [`results/`](../benchmarks/results/)). "Connections" is the Prisma `connection_limit` per API process.

| Setup | Completed / accepted | Throughput (runs/s) | `POST /run` p95 (ms) |
|---|---|---|---|
| 1 API, no PgBouncer | 1846/1846, 1607/1622 | 72.84, 62.57 | 5627, 6157 |
| 2 APIs, 25 connections | 2905/2905, 2741/2741 | 36.77, 47.39 | 1211, 3402 |
| 3 APIs, 25 connections | 2679/2679, 1716/1828 | 47.42, 27.02 | 3099, 7243 |
| 3 APIs, 10 connections | 1831/1840, 1944/1944 | 47.92, 50.65 | 6301, 5325 |

More API replicas did **not** raise throughput here: every scaled run completed fewer runs per second than a single API. Two replicas accepted more runs, sooner. The likely reason is that the load generator and every container share one 10-core laptop, so extra processes take CPU from the workers; that has not been confirmed on separate hosts. Results also vary widely between rounds. The runs that did not complete failed because no database transaction could start in time.

Use the overlay for availability or to stay under the Postgres connection limit, not as a proven throughput gain.

Not measured: real-provider rate limits, which in practice cap LLM throughput long before any of the above. The gateway's circuit breakers fail over rather than queue, so a provider 429 storm shows up as step retries and slower runs.
