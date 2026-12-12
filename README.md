# Cognify

**A durable workflow engine for AI agents: failed runs resume from the failed step.**

[![CI](https://github.com/shankywho/COGNIFY/actions/workflows/ci.yml/badge.svg)](https://github.com/shankywho/COGNIFY/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

[Live demo](https://cognify-one-ivory.vercel.app) · [Quick start](#quick-start) · [Architecture](#architecture) · [Performance](#performance) · [Documentation](#documentation)

Cognify runs workflows made of AI, condition, transform, HTTP, integration and human-approval steps. You draw them on a canvas, BullMQ workers execute them, and every step is saved in Postgres. When a step fails or a worker dies, the run continues from where it stopped.

The live demo runs on free hosting, so the first request can take about 30 seconds while the API wakes.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [How durability works](#how-durability-works)
- [Performance](#performance)
- [Design decisions](#design-decisions)
- [Development](#development)
- [Deployment](#deployment)
- [Limitations and roadmap](#limitations-and-roadmap)
- [Documentation](#documentation)

## Features

- **Durable execution:** step-level state, per-node retries and timeouts, cancellation, and replay from a failed step.
- **Workflow graphs:** branching, parallel joins and human approval, edited on a React Flow canvas.
- **Live run view:** step status streamed over Socket.io.
- **Tracing:** one OpenTelemetry trace from the API request through the queue, worker, steps and LLM calls.
- **Prompt evals:** versioned prompts scored against datasets by exact match, LLM judge or rubric, with latency, tokens and cost.
- **Cost control:** an append-only credit ledger that reserves before a run and commits or refunds after it.
- **Runs without API keys:** a deterministic offline mock LLM covers AI steps.
- **Also included:** workspaces with role-based access, document retrieval (vector and full-text), streaming chat, an AES-256-GCM vault for integration secrets, Redis rate limiting, Stripe and Razorpay billing code, and optional Sentry.

### Verified behaviour

| Claim | Evidence |
|---|---|
| A killed worker does not lose runs or repeat finished steps | [Chaos test](docs/BENCHMARKS.md#chaos-killing-a-worker-under-load): `SIGKILL` of 1 of 2 workers under load, 481/481 runs completed, only the 2 steps mid-call ran again, each run charged once |
| A failed run resumes from the failed step | [`replay.test.ts`](cognify-server/tests/integration/replay.test.ts): earlier steps are reused as `CACHED`, not run or billed again |
| Throughput grows with workers | [Performance](#performance): 9.75, 21.73 and 32.6 runs/s with 1, 2 and 3 workers |
| Each run is traceable | [Example trace](benchmarks/results/trace-example.json) |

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

| Layer | Technology |
|---|---|
| Web | React 19, Vite, Tailwind CSS, React Flow |
| API | Node.js, Express 5, Socket.io |
| Workers | BullMQ |
| Data | PostgreSQL with pgvector, Prisma, Redis |
| Observability | OpenTelemetry, Sentry (optional) |

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

Requires Docker with Compose v2.

```bash
git clone https://github.com/shankywho/COGNIFY.git
cd COGNIFY
docker compose up --build
```

Open http://localhost:5173 and click **Try the live demo**. The guest account (24 h token, 300 credits, 5 per IP per hour) has three sample workflows: conditional branching, human approval, and a failing webhook that you can retry from the failed step.

The seeded account `demo@cognify.ai` / `Demo1234!` also works. With no LLM key, AI steps use the offline mock (output tagged `[mock-llm ...]`). For a real model:

```bash
GROQ_API_KEY=gsk_... docker compose up --build
```

If ports are taken, set `POSTGRES_PORT`, `REDIS_PORT`, `API_PORT` or `WEB_PORT`. If you change `WEB_PORT`, also set `CLIENT_URL` in `docker-compose.yml`.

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

## Configuration

The server reads `cognify-server/.env`. [.env.example](.env.example) lists the settings. The ones that matter most:

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL`, `DIRECT_URL` | none | Postgres connection; `DIRECT_URL` is used for migrations |
| `REDIS_URL` or `REDIS_HOST` | `127.0.0.1` | Queue, rate limits, pub/sub and cache |
| `JWT_SECRET` | none | Signs sessions |
| `VAULT_MASTER_KEY` | none | 64 hex characters; encrypts integration secrets |
| `SERVICE_ROLE` | `all` | `api`, `worker` or `all` |
| `GROQ_API_KEY`, `MESH_API_KEY` | empty | Real LLM providers; empty uses the mock |
| `WORKFLOW_WORKER_CONCURRENCY` | `20` | Runs processed at once per worker |
| `MAX_QUEUE_DEPTH` | `1000` | Queue length at which new runs are refused with 503 |
| `STUCK_RUN_MS` | `300000` | Age at which a `PENDING` run with no job is recovered |
| `HTTP_NODE_ALLOWED_HOSTS` | empty | Private hosts the HTTP step may call; keep empty in public deployments |

## How durability works

- **State lives in Postgres.** `run_steps` has one row per run and node. Workers hold no run state, so a retried or stalled BullMQ job continues after the last finished step.
- **At-least-once steps.** A step that was mid-flight when its worker died runs again. HTTP steps send `Idempotency-Key: runId:nodeId` so the receiver can deduplicate. Slack, Notion and Sheets actions are recorded in `side_effects`; if a worker dies mid-send, the step fails instead of sending twice.
- **Retries and timeouts** per node: 1–10 attempts, fixed or exponential backoff, timeout 100 ms–5 min. Runs can be cancelled.
- **Replay** creates a new run: the failed step and its descendants execute, other steps are copied.
- **Branching and joins:** a condition routes to its `true` or `false` edge; parallel branches run concurrently.
- **Human approval** parks the run as `WAITING` until someone approves or rejects it.
- **Infrastructure errors** (database, Redis) retry the whole job up to 3 times, then move it to a dead-letter queue.
- **Failing safely:** if the database or Redis cannot take a new run, the API answers 503 with `Retry-After` and no credits are kept.

Details: [docs/WORKFLOWS.md](docs/WORKFLOWS.md).

## Performance

Apple M4 (10 cores, 16 GB), Docker, mock LLM at 200 ms per call, 5-step workflow with 2 LLM calls and 1 HTTP call, 5 concurrent runs per worker.

| Workers | Max throughput (runs/s) | End-to-end p50 / p95 / p99 at 8 runs/s |
|---|---|---|
| 1 | 9.75 | 434 / 442 / 482 ms |
| 2 | 21.73 | 433 / 441 / 448 ms |
| 3 | 32.6 | 434 / 442 / 448 ms |

![Throughput by worker count](benchmarks/results/scaling.svg)

The default is now 20 runs per worker. On one worker, a later test measured [10.07 runs/s at 5 and 28.43 runs/s at 20](docs/BENCHMARKS.md#worker-slots).

These numbers measure engine overhead, not model speed. Real LLM latency and provider rate limits will lower throughput. Method, raw results and bottleneck analysis are in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

```bash
bash benchmarks/run-matrix.sh   # throughput and latency
bash benchmarks/chaos.sh        # kill a worker under load
```

### Scaling out

In a [probe at 50 runs per worker](docs/BENCHMARKS.md#what-breaks-at-10-and-how-to-fix-it), the limits appeared in this order: one API process saturating a core, Postgres connections, database writes per run, then worker CPU.

An opt-in Compose file runs several API replicas behind nginx with PgBouncer:

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up --build --scale worker=3
```

On one laptop this [did not raise throughput](docs/BENCHMARKS.md#api-replicas-and-pgbouncer). It has not been measured across separate hosts.

## Design decisions

| Decision | Reason |
|---|---|
| [BullMQ, not Kafka](docs/adr/004-bullmq-over-kafka.md) | The queue only has to hand a run id to a free worker, with retries and stall recovery. Postgres holds the history. |
| [pgvector, not a separate vector database](docs/adr/002-pgvector-hybrid-rag-tenant-isolation.md) | One store, one backup, tenant filtering in the same SQL query, no dual writes. |
| [Separate queues and step-level replay](docs/adr/001-bullmq-isolated-queues-and-replay.md) | Document ingestion cannot starve workflow runs; retries do not repeat finished steps. |
| [Append-only credit ledger](docs/adr/003-atomic-credit-ledger-and-idempotency.md) | Conditional balance update plus an audit trail; duplicate webhooks are rejected by a unique key. |

## Development

```text
cognify-client/   React web app
cognify-server/   Express API, BullMQ workers, Prisma schema and tests
benchmarks/       Load, scaling and chaos scripts, with raw results
docker/           Dockerfiles and nginx configuration
docs/             Architecture, API, workflow and decision records
```

| Command | What it does |
|---|---|
| `npm run dev` | Starts the web app and server in watch mode |
| `npm run build` | Builds both packages |
| `npm test` | Unit tests |
| `npm run test:integration --workspace=cognify-server` | Integration tests against real Postgres and Redis in Docker, including killing a worker mid-step |

CI runs both test suites and both builds. To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md).

### Tracing

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile tracing up --build
```

Open http://localhost:16686 and pick `cognify-api` or `cognify-worker`.

## Deployment

[render.yaml](render.yaml) describes the API, worker, Redis and Postgres for Render; the web app deploys to Vercel. Follow [docs/DEPLOY.md](docs/DEPLOY.md).

## Limitations and roadmap

Known limitations:

- **Security:** login still accepts a plaintext value in `password_hash` for rows that are not bcrypt hashes. IP rate limits trust the `X-Forwarded-For` header, so a client that reaches the API directly can evade them. HTTP steps refuse non-public addresses, including after redirects, but have no response size limit.
- **Recovery:** the sweeper re-enqueues `PENDING` runs only. A run that was `RUNNING` when Redis lost its data stays stuck.
- **Redis outages:** `POST /run` returns 503 after about 5 s. Document upload, chat jobs and approvals wait for Redis to return.
- **Data:** guest accounts are never deleted. Chat and agent routes estimate token counts.
- **Evals:** no real-model results are published. On the mock, token counts are estimates and the LLM judge does not score.
- **Billing:** the integrations are not verified against live gateways.

Next: fix the security items, clean up guest data, and publish real-model eval results.

## Documentation

| Document | Contents |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | System design |
| [Workflows](docs/WORKFLOWS.md) | Nodes, execution and replay |
| [API](docs/API.md) | REST and socket reference |
| [Agents and retrieval](docs/AGENTS.md) | Chat, agents and document search |
| [Benchmarks](docs/BENCHMARKS.md) | Method, results and bottlenecks |
| [Deploy](docs/DEPLOY.md) | Render and Vercel checklist |

## License

[Apache 2.0](LICENSE)
