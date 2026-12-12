# Cognify

**A durable workflow engine for AI agents: failed runs resume from the failed step.**

[![CI](https://github.com/shankywho/COGNIFY/actions/workflows/ci.yml/badge.svg)](https://github.com/shankywho/COGNIFY/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

> **TODO:** live demo link and demo GIF. See [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/DEMO_GIF.md](docs/DEMO_GIF.md).

Workflows are graphs of AI, condition, transform, HTTP, integration and human-approval steps, drawn on a canvas and run by BullMQ workers. Every step is saved in Postgres.

## What is proven

| Claim | Evidence |
|---|---|
| A killed worker does not lose runs or repeat finished steps | [Chaos test](docs/BENCHMARKS.md#chaos-killing-a-worker-under-load): `SIGKILL` of 1 of 2 workers under load, 481/481 runs completed, only the 2 steps mid-call ran again, each run charged once |
| Throughput grows with workers | 9.75, 21.73 and 32.6 runs/s with 1, 2 and 3 workers (mock LLM, see [Benchmarks](#benchmarks)) |
| A failed run resumes from the failed step | `tests/integration/replay.test.ts`: earlier steps are reused as `CACHED`, not run or billed again |
| Each run is traceable | One OpenTelemetry trace from API request through queue, worker, steps and LLM calls ([example](benchmarks/results/trace-example.json)) |

## Architecture

```mermaid
flowchart LR
    Web["Web: React 19 + React Flow"] -->|REST| API["API: Express 5"]
    API -->|"create run, reserve credits"| PG[("Postgres + pgvector")]
    API -->|enqueue| Redis[("Redis: BullMQ + pub/sub")]
    Redis --> Worker["Workers: run executor"]
    Worker -->|"one row per step"| PG
    Worker --> LLM["LLM gateway: Mesh, Groq fallback, offline mock"]
    Worker --> HTTP["HTTP and Slack / Notion / Sheets steps"]
    Worker -->|step events| Redis
    Redis -->|pub/sub| API
    API -->|Socket.io| Web
```

## Quickstart

Requires Docker with Compose v2.

```bash
git clone https://github.com/shankywho/COGNIFY.git
cd COGNIFY
docker compose up --build
```

Open http://localhost:5173 and click **Try the live demo**. The guest account (24 h token, 300 credits, 5 per IP per hour) has three sample workflows: conditional branching, human approval, and a failing webhook that you can retry from the failed step.

The seeded account `demo@cognify.ai` / `Demo1234!` also works. With no LLM key, AI steps use a deterministic offline mock (output tagged `[mock-llm ...]`). For a real model:

```bash
GROQ_API_KEY=gsk_... docker compose up --build
```

If ports are taken, set `POSTGRES_PORT`, `REDIS_PORT`, `API_PORT`, `WEB_PORT`. If you change `WEB_PORT`, also set `CLIENT_URL` in `docker-compose.yml`.

<details>
<summary>Run the app on the host, with only Postgres and Redis in Docker (Node 20)</summary>

```bash
npm install
cp .env.example cognify-server/.env
docker compose up -d postgres redis
npm run db:generate && npm run db:migrate && npm run db:seed
npm run dev
```

Use `db:migrate`, not `db:push`: the pgvector indexes live in a SQL migration.
</details>

## How durability works

- **State lives in Postgres.** `run_steps` has one row per run and node. Workers hold no run state, so a retried or stalled BullMQ job continues after the last finished step.
- **At-least-once steps.** A step that was mid-flight when its worker died runs again. HTTP steps send `Idempotency-Key: runId:nodeId` so the receiver can deduplicate. Slack, Notion and Sheets actions are recorded in `side_effects`; if a worker dies mid-send, the step fails instead of sending twice.
- **Retries and timeouts** per node: 1–10 attempts, fixed or exponential backoff, timeout 100 ms–5 min. Runs can be cancelled.
- **Replay** creates a new run: the failed step and its descendants execute, other steps are copied.
- **Branching and joins:** a condition routes to its `true` or `false` edge; parallel branches run concurrently.
- **Human approval** parks the run as `WAITING` until someone approves or rejects it.
- **Infrastructure errors** (database, Redis) retry the whole job up to 3 times, then move it to a dead-letter queue.

Details: [docs/WORKFLOWS.md](docs/WORKFLOWS.md).

## Evals

Named prompts have numbered versions (template, model, temperature) that AI nodes can pin. Eval datasets run against a version and are scored by exact match, LLM judge or rubric, recording pass rate, latency, tokens and cost. Two runs can be compared side by side.

> **TODO:** no real-model eval results are published. They need a run with `GROQ_API_KEY` or `MESH_API_KEY`. On the mock, token counts are estimates and the LLM judge does not score.

## Benchmarks

Apple M4 (10 cores, 16 GB), Docker, mock LLM at 200 ms per call, 5-step workflow with 2 LLM calls and 1 HTTP call, 5 concurrent runs per worker.

| Workers | Max throughput (runs/s) | End-to-end p50 / p95 / p99 at 8 runs/s |
|---|---|---|
| 1 | 9.75 | 434 / 442 / 482 ms |
| 2 | 21.73 | 433 / 441 / 448 ms |
| 3 | 32.6 | 434 / 442 / 448 ms |

![Throughput by worker count](benchmarks/results/scaling.svg)

These measure engine overhead, not model speed. Real LLM latency and provider rate limits will lower throughput. Method, raw results and bottleneck analysis: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

```bash
bash benchmarks/run-matrix.sh
bash benchmarks/chaos.sh
```

## Design decisions

| Decision | Short reason |
|---|---|
| [BullMQ, not Kafka](docs/adr/004-bullmq-over-kafka.md) | The queue only has to hand a run id to a free worker, with retries and stall recovery. Postgres holds the history. |
| [pgvector, not a separate vector database](docs/adr/002-pgvector-hybrid-rag-tenant-isolation.md) | One store, one backup, tenant filtering in the same SQL query, no dual writes. |
| [Separate queues and step-level replay](docs/adr/001-bullmq-isolated-queues-and-replay.md) | Document ingestion cannot starve workflow runs; retries do not repeat finished steps. |
| [Append-only credit ledger](docs/adr/003-atomic-credit-ledger-and-idempotency.md) | Conditional balance update plus an audit trail; duplicate webhooks are rejected by a unique key. |

### At 10× load

From the [probe at 50 runs per worker](docs/BENCHMARKS.md#what-breaks-at-10-and-how-to-fix-it), in the order the limits appear:

1. The single API process saturates one core: add API replicas.
2. Postgres connections (86 of 100 with 3 workers): add PgBouncer and cap each pool.
3. About 18 database writes per 5-step run: batch step updates and partition `run_steps`.
4. Workers become CPU-bound at high concurrency: add workers rather than slots.

`docker-compose.scale.yml` does steps 1 and 2. On one laptop it [did not raise throughput](docs/BENCHMARKS.md#api-replicas-and-pgbouncer).

## Tests

```bash
npm test
npm run test:integration --workspace=cognify-server
```

The first command runs unit tests. The second needs Docker: it runs against real Postgres and Redis, including a test that kills a worker process mid-step. CI runs both, plus both builds.

## Also in the repository

Workspaces with role-based access, document upload with hybrid (vector + full-text) retrieval, chat with streaming, an AES-256-GCM vault for integration secrets, Redis rate limiting, Stripe and Razorpay billing code, optional Sentry.

## Tracing

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile tracing up --build
```

Open http://localhost:16686 and pick `cognify-api` or `cognify-worker`.

## Limitations

- HTTP steps refuse non-public addresses, including after redirects (`HTTP_NODE_ALLOWED_HOSTS` lists exceptions), but have no response size limit.
- Login still accepts a plaintext value in `password_hash` for rows that are not bcrypt hashes.
- IP rate limits trust the `X-Forwarded-For` header, so a client that reaches the API directly can evade them.
- Guest accounts are never deleted.
- The sweeper re-enqueues `PENDING` runs only. A run that was `RUNNING` when Redis lost its data stays stuck.
- While Redis is unreachable, `POST /run` returns 503 after about 5 s. Document upload, chat jobs and approvals still wait for Redis to return.
- Chat and agent routes estimate token counts.
- Billing integrations are not verified against live gateways.

## Next

Fix the security items above, clean up guest data, publish real-model eval results.

## Documentation

[Architecture](docs/ARCHITECTURE.md) · [Workflows](docs/WORKFLOWS.md) · [API](docs/API.md) · [Agents and retrieval](docs/AGENTS.md) · [Benchmarks](docs/BENCHMARKS.md) · [Deploy](docs/DEPLOY.md) · [Contributing](CONTRIBUTING.md)

## License

[Apache 2.0](LICENSE)
