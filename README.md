<div align="center">

# Cognify

### Enterprise AI Operations & Multi-Agent Orchestration Platform

Cognify is an open-source, full-stack AI Operations platform designed for technical teams to build, simulate, and execute multi-agent pipelines visually. Featuring a custom drag-and-drop workspace canvas, autonomous agent registries, vector memory search, team collaboration threads, and integrated billing checkouts.

---

[![CI](https://github.com/shankywho/COGNIFY/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-20.x-339933?logo=node.js)](https://nodejs.org)
[![React](https://img.shields.io/badge/React-19.x-61DAFB?logo=react)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript)](https://www.typescriptlang.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql)](https://www.postgresql.org)
[![Prisma](https://img.shields.io/badge/Prisma-5.22-2D3748?logo=prisma)](https://www.prisma.io)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?logo=tailwindcss)](https://tailwindcss.com)
[![BullMQ](https://img.shields.io/badge/BullMQ-Redis-DC382D?logo=redis)](https://bullmq.io)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

[**Features**](#key-features) •
[**Architecture**](#architecture) •
[**Quickstart**](#quickstart) •
[**Documentation**](#documentation) •
[**Deployment**](#production-deployment) •
[**Contributing**](CONTRIBUTING.md)

</div>

---

## Architecture

Cognify employs an **Exposed Top-Level Architecture** separating presentation, server compute, database models, containers, and orchestration:

```mermaid
flowchart TD
    subgraph Frontend ["Web Application (cognify-client/)"]
        UI["React 19 + Tailwind v4"]
        Canvas["React Flow Canvas (@xyflow/react)"]
        State["Zustand Store + TanStack Query"]
    end

    subgraph BackendGateway ["API & Sockets (cognify-server/)"]
        Express["Express 5 REST API"]
        SSE["SSE Token Streaming"]
        WS["Socket.io Realtime Sockets"]
        RBAC["Workspace RBAC & Rate Limiting"]
    end

    subgraph Engine ["Execution Engine (cognify-server/src/queues/)"]
        Queue["BullMQ Worker Queues"]
        Redis[("Redis Event Broker")]
        StepExec["Workflow Step Executor"]
    end

    subgraph Intelligence ["Multi-Agent Mesh (cognify-server/src/services/ai/)"]
        Router["Autonomous Agent Classifier"]
        Specialized["Domain Agents (Code, Research, Business, Analytics)"]
        Memory["Vector Memory & Semantic Search"]
        LLMs["LLM Gateway (Mesh, fallback Groq; mock offline)"]
    end

    subgraph DataStore ["Data & Cloud (cognify-server/prisma/)"]
        Postgres[("PostgreSQL via Prisma ORM")]
        S3[("AWS S3 Presigned Uploads")]
        Gateways["Razorpay & Stripe SDKs"]
    end

    UI --> Express
    Canvas --> Express
    UI <--> WS
    UI <-- SSE

    Express --> RBAC
    RBAC --> Postgres
    Express --> Redis
    Redis --> Queue
    Queue --> StepExec
    StepExec --> Router
    Router --> Specialized
    Specialized --> Memory
    Specialized --> LLMs
    Memory --> Postgres
    Express --> S3
    Express --> Gateways
```

---

## Key Features

### 1. Visual Workflow Graph Builder & Live Telemetry
* **Interactive Canvas**: Drag-and-drop editor powered by `@xyflow/react` (React Flow) with custom nodes for Triggers, AI Agents, Conditions, Transforms, and Actions.
* **Auto-Layout Grid**: Automatically organizes complex cyclic and branching pipelines via Dagre layout algorithms.
* **Live Execution Telemetry**: Real-time node overlays via Socket.io streaming, per-node latencies ($ms$), execution status badges, and step-level input/output inspection.
* **Prebuilt Seeded Workflows**: Out-of-the-box "golden" workflows for Support Ticket Triage, Grounded RAG Research Pipeline, and Automated Code PR Reviewer with 10,000 seeded credits.

### 2. Durable Execution Engine
* **Crash recovery**: run and step state live in Postgres (`run_steps`, one row per run and node). If a worker dies mid-run, BullMQ's stalled-job check hands the run to another worker, which resumes after the last finished step. Finished steps never run again. `tests/integration/workerCrash.test.ts` SIGKILLs a real worker process mid-step to prove it.
* **Idempotency keys**: every step execution has a key (`runId:nodeId`) that survives retries. HTTP nodes send it as `Idempotency-Key`; Slack/Notion/Sheets actions are guarded at most once per step (`side_effects` table).
* **Retries, timeouts, cancellation**: per-node `retry` (max attempts, backoff) and `timeoutMs`; `POST .../runs/:runId/cancel`.
* **Replay from the failed step**: `POST .../runs/:runId/replay` re-runs the failed step and its descendants; other steps are copied as `CACHED` and are neither executed nor billed again.
* **Branching**: condition nodes route to their `true`/`false` edges (the other branch is `SKIPPED`); parallel branches run concurrently and joins wait for all parents.
* **Human approval**: an `approval` node pauses the run (`WAITING`) until someone approves or rejects it.
* **Queues & DLQ**: separate `workflow-exec` and `doc-ingest` queues; jobs that fail on infrastructure errors are retried 3 times with exponential backoff, then moved to a dead-letter queue.

### 3. Prompt Versions & Evals
* **Prompt versions**: named prompts with numbered versions; each version stores its template, model (`default`, `mock`, `groq:<model>`, `mesh:<model>`) and temperature. AI workflow nodes can pin a version.
* **Eval datasets**: per-workspace cases with an input plus an expected output and/or rubric criteria (JSON import in the UI).
* **Eval runs**: a version against a dataset, scored by exact match, LLM-as-judge (pass at ≥ 0.7) or rubric (pass = all criteria met). Each case records output, score, latency, tokens and cost; runs record mean score, pass rate, p50/p95 latency, tokens and cost. Runs execute on their own BullMQ queue and resume missing cases after a retry.
* **Comparison**: two runs on the same dataset side by side, with a word diff of outputs and a filter for cases whose pass/fail changed.
* **Honest numbers**: token counts come from the provider's usage data; costs use per-model list prices (`cognify-server/src/utils/cost.ts`) and are left out for unpriced models. On the offline mock, token counts are marked as estimates and the LLM judge does not score.
* **TODO**: no real-model eval results are published yet. They need a `GROQ_API_KEY` or `MESH_API_KEY` run.

### 4. Hybrid pgvector + tsvector RAG with SQL Tenant Isolation
* **Unified PostgreSQL Storage**: 1536-dimensional vector embeddings co-located in the primary database—eliminating dual-write synchronization drift and external vector DB costs.
* **Reciprocal Rank Fusion (RRF)**: Merges dense cosine similarity (`pgvector` `<=>`) with sparse lexical full-text search (`tsvector` + `plainto_tsquery`) using $k=60$.
* **SQL-Enforced Multi-Tenancy**: Strict `WHERE workspace_id = $workspaceId` boundary enforced at the SQL planner level, preventing cross-workspace leakage.
* **Prompt-Injection Boundary**: Sanitizes untrusted document chunks, strips spoofed XML tags, and enforces non-override system grounding directives.

### 5. AES-256-GCM Integration Vault
* **Authenticated Encryption**: Secures third-party API tokens and secrets (Slack, Notion, S3) using AES-256-GCM with unique 12-byte random IVs per call.
* **Tamper Detection**: Validates ciphertext integrity via 128-bit authentication tags, rejecting corrupted payloads before decryption.
* **Safe Client Masking**: Displays masked hints (`••••••••abcd`) in client UIs without leaking secrets.

### 6. Append-Only Credit Ledger & Webhook Idempotency
* **Atomic Balance Updates**: a balance check is one conditional row update (`UPDATE workspaces SET credit_balance = credit_balance - $amount WHERE id = $1 AND credit_balance >= $amount RETURNING credit_balance`) instead of summing the ledger, paired with an immutable append-only `CreditLedger` audit trail.
* **Mathematical Drift-Free Accounting**: Derives balances immutably while maintaining audit integrity across hold reservations, commits, and refunds.
* **P2002 Webhook Deduplication**: Ingests Stripe and Razorpay webhooks with PostgreSQL unique constraint deduplication, safely ignoring gateway retries (`deduplicated: true`).
* **Constant-Time Verification**: Verifies payment gateway signatures using `crypto.timingSafeEqual` to thwart timing attacks.

### 7. Production Operations & Redis Lua Rate Limiting
* **Atomic Redis Lua Rate Limiter**: High-throughput sliding-window log rate limiting executed atomically in Redis via Lua (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD`) to prevent cluster race conditions.
* **Horizontal Scaling & Process Role Splitting**: Decouples API instances from background workers via `SERVICE_ROLE=api|worker|all` and scales multi-pod Socket.io fan-out via `@socket.io/redis-adapter`.
* **Queue-Depth Backpressure & Load Shedding**: Sheds burst workflow requests with HTTP 503 and `Retry-After: 30` when BullMQ queue depth exceeds `MAX_QUEUE_DEPTH`.
* **LLM Circuit Breaker & Failover**: Deterministic state machine (`CLOSED` -> `OPEN` -> `HALF_OPEN`) in `LLMGateway` with timeouts, failing over from Mesh to Groq. Prompt versions and evals can pin one provider and model (`groq:<model>`, `mesh:<model>`), which never falls back. With no keys, an offline deterministic mock is used.
* **Tracing**: OpenTelemetry with one trace per workflow run: the API request, the queue hand-off, the worker run, each step and each LLM call (model and tokens as attributes). Jaeger runs in compose behind the `tracing` profile. Errors go to Sentry when `SENTRY_DSN` is set; logs are Winston.
* **Test suites**: 68 unit tests (`npm test`) and 60 integration tests on real Postgres and Redis (`npm run test:integration`), including the worker-crash test.

---

## Repository Structure

Cognify brings core modules directly to the top level for immediate accessibility on GitHub:

```text
cognify/
├── .github/                   # GitHub Actions CI/CD workflows and PR templates
│   └── workflows/ci.yml       # Automated install, lint, and build validation
│
├── cognify-client/                       # Frontend SPA (React 19, TypeScript, Vite, Tailwind v4)
│   ├── src/
│   │   ├── components/        # UI primitives, marketing sections, and visual widgets
│   │   ├── constants/         # Pricing tiers, feature definitions, FAQs
│   │   ├── context/           # Theme and global state providers
│   │   ├── hooks/             # Custom lifecycle and typewriter hooks
│   │   ├── icons/             # Bento, illustration, and card SVG collections
│   │   ├── lib/               # Utility functions (cn, SEO helpers, blog metadata)
│   │   ├── pages/             # Dashboard cockpit and public marketing pages
│   │   ├── config.ts          # Cognify site metadata
│   │   ├── App.tsx            # Main router
│   │   └── main.tsx           # Client entrypoint
│   ├── vite.config.ts         # Vite bundler with @/ path alias
│   └── package.json           # @cognify/web
│
├── cognify-server/                    # Backend API & Realtime Worker Engine (Express 5, Node.js)
│   ├── src/
│   │   ├── config/            # DB client, Redis, logger, env validation
│   │   ├── middleware/        # JWT auth, workspace RBAC, rate limiting, Sentry
│   │   ├── queues/            # BullMQ task queues & execution workers
│   │   ├── routes/            # 15+ REST API modules
│   │   ├── services/          # Multi-agent orchestrator, vector memory, storage, integrations
│   │   ├── sockets/           # Real-time Socket.io chat handlers
│   │   ├── app.ts             # Express middleware stack
│   │   └── server.ts          # Server listener & socket registration
│   ├── tests/                 # unit tests; tests/integration runs on real Postgres + Redis
│   └── package.json           # @cognify/server
│
├── cognify-server/prisma/                  # PostgreSQL Models & Prisma ORM
│   ├── schema.prisma          # PostgreSQL models (Users, Workspaces, Files, Embeddings, Workflows)
│   ├── migrations/            # Version-controlled migration history
│   └── seed.ts                # Database seeding script for development
│
├── docker/                    # Container Orchestration
│   ├── Dockerfile.server      # API/worker image (build + runtime stages)
│   ├── Dockerfile.web         # Vite build served by nginx
│   └── nginx.conf             # SPA fallback for client-side routes
│
├── docs/                      # Technical Documentation & Diagrams
│   ├── adr/                   # Architecture Decision Records (ADRs 001-003)
│   ├── ARCHITECTURE.md        # System architecture, data flow, microservices
│   ├── AGENTS.md              # Autonomous agent engine, specialized personas, vector memory
│   ├── WORKFLOWS.md           # Graph canvas model, step executor, and BullMQ worker
│   └── API.md                 # REST endpoints, SSE streams, and WebSocket events
│
├── benchmarks/                # k6 load, worker-scaling matrix, chaos test, raw results
├── scripts/                   # Developer Automation Scripts
│   └── dev.sh                 # Environment initialization and dev launcher
│
├── .editorconfig              # Uniform code formatting rules
├── .env.example               # Full-stack environment variable reference
├── CONTRIBUTING.md            # Contributor guidelines and PR standards
├── docker-compose.yml         # Full local stack: pgvector, Redis, migrate+seed, API, worker, web
├── package.json               # Root monorepo workspace configuration
└── render.yaml                # Render cloud deployment blueprint
```

---

## Tech Stack

| Domain | Technology | Purpose |
| :--- | :--- | :--- |
| **Frontend Framework** | **React 19** + **TypeScript** | Core component runtime |
| **Build Tool** | **Vite 8** | Fast HMR and bundle compilation |
| **Canvas & Graph** | **`@xyflow/react`** + **`dagre`** | Visual node graph and auto-layout |
| **Styling & UI** | **Tailwind CSS v4** + **Motion** | Fluid styling and physics-based animations |
| **Backend Framework** | **Express 5** + **TypeScript** | Core REST & streaming server |
| **Database & ORM** | **PostgreSQL** + **Prisma ORM** | Schema migrations and relation queries |
| **Asynchronous Queue** | **BullMQ** + **Redis 7** | Reliable background workflow task queues |
| **Realtime** | **Socket.io** + **SSE** | Bi-directional events and LLM token streaming |
| **AI Providers** | **Mesh API** (primary), **Groq** (fallback), offline mock; **OpenAI** embeddings only | Inference and embeddings |
| **Payments** | **Stripe** + **Razorpay** | Global and Indian subscription billing |
| **Observability** | **Sentry** + **Winston** | Exception tracking and structured logging |

---

## Quickstart

### Option A: Full stack in Docker (recommended)

Requires Docker with Compose v2. From a clean clone:

```bash
git clone https://github.com/shankywho/COGNIFY.git
cd COGNIFY
docker compose up --build
```

Compose starts Postgres (`pgvector/pgvector:pg16`) and Redis, then a one-shot `migrate` service runs `prisma migrate deploy` (which creates the `vector` extension and the HNSW/GIN indexes) and seeds a demo workspace. The API and worker start only after `migrate` exits successfully.

| Service | URL |
| :--- | :--- |
| Web | `http://localhost:5173` |
| API | `http://localhost:3000/api` |

Log in with the seeded demo account: `demo@cognify.ai` / `Demo1234!`. The workspace "Primary Operations" contains three sample workflows and one completed sample run.

Or click **Try the live demo** on the landing page or sign-in page. It creates a throwaway guest account (24h token, 300 credits, 5 per IP per hour) with one demo workflow.

With no LLM key set, LLM steps use a deterministic offline mock provider, so runs complete end to end. Responses are tagged `[mock-llm ...]`. Set `LLM_PROVIDER=mock` to force the mock even when keys are set. To use a real model:

```bash
GROQ_API_KEY=gsk_... docker compose up --build
```

If ports 5432, 6379, 3000 or 5173 are taken, override them: `POSTGRES_PORT`, `REDIS_PORT`, `API_PORT`, `WEB_PORT` (for example `API_PORT=3300 WEB_PORT=5273 docker compose up --build`). If you change `WEB_PORT`, also set `CLIENT_URL` in `docker-compose.yml` so CORS allows the new origin.

Stop with `docker compose down` (keeps data) or `docker compose down -v` (deletes the database volume).

### Option B: Run the app on the host, backing services in Docker

Requires Node.js 20 and npm 10.

```bash
npm install
cp .env.example cognify-server/.env      # leave GROQ_API_KEY empty to use the mock LLM
docker compose up -d postgres redis
npm run db:generate && npm run db:migrate && npm run db:seed
npm run dev                               # web on :5173, API + worker on :3000
```

Use `npm run db:migrate` (`prisma migrate deploy`), not `db:push`: the pgvector indexes live in a SQL migration that `db push` does not apply.

---

## Documentation

Detailed architectural and developer guides are located in the [docs/](docs/) directory:

| Document | Description |
| :--- | :--- |
| [**Architecture Overview**](docs/ARCHITECTURE.md) | High-level system design, data flow diagrams, and core services. |
| [**Multi-Agent Engine**](docs/AGENTS.md) | Persona specifications, memory context injection, and tool routing. |
| [**Visual Workflows**](docs/WORKFLOWS.md) | Node canvas graph structure, step execution loop, and worker telemetry. |
| [**API & WebSocket Reference**](docs/API.md) | Endpoints for authentication, chat, streaming, memory, and billing. |
| [**Benchmarks**](docs/BENCHMARKS.md) | Measured throughput and latency by worker count, chaos test, bottlenecks and what breaks at 10×. |
| [**Contributing Guide**](CONTRIBUTING.md) | Branching strategy, coding conventions, and pull request checklist. |

### Architecture Decision Records (ADRs)

Staff-level design justifications and trade-off analyses are preserved in [docs/adr/](docs/adr/):

| Record | Title & Decision Summary |
| :--- | :--- |
| [**ADR 001**](docs/adr/001-bullmq-isolated-queues-and-replay.md) | **Isolated BullMQ Queues and Step-Level Replay**: Dedicated `workflow-exec` & `doc-ingest` queues with DLQ, and replay that reuses finished steps instead of re-running them. |
| [**ADR 002**](docs/adr/002-pgvector-hybrid-rag-tenant-isolation.md) | **PostgreSQL pgvector + tsvector Hybrid RAG**: Unified relational vector search with Reciprocal Rank Fusion (RRF) and SQL-enforced `workspace_id` tenant isolation. |
| [**ADR 003**](docs/adr/003-atomic-credit-ledger-and-idempotency.md) | **Append-Only Credit Ledger & Webhook Idempotency**: atomic conditional balance updates (`credit_balance`) paired with append-only ledger audit trail and `P2002` webhook deduplication. |

---

## Production Deployment

The API and worker are the same image (`docker/Dockerfile.server`, target `runtime`), started with `SERVICE_ROLE=api` or `SERVICE_ROLE=worker`. Before starting a new release, run `npx prisma migrate deploy` against the production database.

`render.yaml` is a Render blueprint for the API (free plan, runs migrations on start), worker (starter plan), Redis and Postgres. `vercel.json` builds the web client; set `VITE_API_URL` to the API's `/api` URL in Vercel and `CLIENT_URL` to the web origin on Render.

New accounts get 1,000 starter credits (`SIGNUP_CREDITS`); a run reserves 100. Guest accounts get 300 (`GUEST_CREDITS`).

### Database Vector & Full-Text Indexes

The pgvector extension, the HNSW cosine index (`m=16, ef_construction=64`) and the GIN full-text index on `Embedding.content` are created by Prisma migrations (`cognify-server/prisma/migrations/20261201000100_embedding_search_indexes`). `npx prisma migrate deploy` applies them; there is no separate SQL file to run. The database must be pgvector-capable (for example the `pgvector/pgvector:pg16` image).

---

## Verification & Benchmarks

### Automated Test Suite
Run the verification test suite using Node's native test runner (`tsx --test`):
```bash
npm test
```
Validates:
* **Topological DAG Ordering**: Confirms DAG resolution order and disconnected node handling.
* **AES-256-GCM Vault**: Encrypt/decrypt round-trip, distinct IVs per call, and tamper detection.
* **Prompt Injection Defense**: Sanitizes escaped boundary tags in retrieved document chunks.
* **Webhook Deduplication**: Enforces idempotency via `P2002` handling and constant-time HMAC comparison.
* **LLM Circuit Breaker**: State transitions (`CLOSED` -> `OPEN` -> `HALF_OPEN`), fast failure, and fallback routing.
* **Distributed Sequence Numbers**: Monotonic counter increments under simulated multi-worker fan-out.

Integration tests (durable execution, branching, retries, cancellation, idempotency, replay, approval, worker crash) need Docker. The script starts the compose Postgres and Redis, uses a separate `cognify_test` database and Redis DB 15, and wipes both:
```bash
cd cognify-server && npm run test:integration
```

### Benchmarks

Measured on an Apple M4 (10 cores, 16 GB) with Docker, the mock LLM at 200 ms per call, and a 5-step workflow (2 LLM calls, 1 HTTP call). Each worker runs 5 workflows at a time. Full setup, raw results and the bottleneck analysis: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Workers | Max throughput (runs/s) | End-to-end p50 / p95 / p99 at 8 runs/s |
|---|---|---|
| 1 | 9.75 | 434 / 442 / 482 ms |
| 2 | 21.73 | 433 / 441 / 448 ms |
| 3 | 32.6 | 434 / 442 / 448 ms |

![Throughput by worker count](benchmarks/results/scaling.svg)

* 4,773 runs across the matrix: all completed, no step executed twice.
* **Chaos**: `SIGKILL` of one of two workers under load: 481/481 runs completed, only the 2 steps that were mid-call re-ran, no finished step re-ran, each run charged once.
* **At 10×**: the single API process, worker CPU and Postgres connections (86 of 100 at 3 workers × 50 slots) are the next limits; fixes are in the doc.

```bash
bash benchmarks/run-matrix.sh     # 1/2/3 workers, ~10 min
bash benchmarks/chaos.sh          # kill a worker mid-load; exits non-zero on failure
```

### Tracing

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile tracing up --build
```

Open http://localhost:16686 and pick `cognify-api` or `cognify-worker`. A run appears as one trace; [benchmarks/results/trace-example.json](benchmarks/results/trace-example.json) is a real one.

---

## Contributing

We welcome contributions from the community! Please read our [Contributing Guide](CONTRIBUTING.md) for details on code style, commit standards, and the pull request submission process.

---

## License

This project is licensed under the [Apache-2.0 License](https://opensource.org/licenses/Apache-2.0).
