# Cognify Technical Architecture

Cognify is a durable workflow engine for AI agents: workflows run on BullMQ workers, every step is saved in Postgres, and failed runs can resume from the failed step.

```mermaid
flowchart TD
    subgraph Client ["Frontend (cognify-client/)"]
        UI["React 19 + Tailwind v4"]
        Canvas["React Flow (@xyflow/react)"]
        ApiClient["Axios + Socket.io client"]
    end

    subgraph Gateway ["API Server (cognify-server/) - SERVICE_ROLE=api"]
        Express["Express 5 REST API"]
        SSE["SSE Token Stream"]
        WS["Socket.io with Redis Adapter"]
        Auth["JWT & Workspace RBAC Middleware"]
        Limiter["Atomic Lua Rate Limiting"]
    end

    subgraph ComputeEngine ["Worker Pool (cognify-server/) - SERVICE_ROLE=worker"]
        BullMQ["BullMQ Isolated Worker Pools"]
        Redis[("Redis Cluster / Broker")]
        Router["Autonomous Agent Router"]
        StepExec["Step Executor (Replay Aware)"]
    end

    subgraph StorageAI ["Data & Storage Layer"]
        Postgres[("PostgreSQL 16 + pgvector")]
        Providers["Multi-LLM Gateway with Circuit Breaker"]
        S3[("AWS S3 / Local File Storage")]
        Vault["AES-256-GCM Credential Vault"]
    end

    UI --> Express
    Canvas --> Express
    UI <--> WS
    UI <-- SSE

    Express --> Auth
    Auth --> Postgres
    Express --> Redis
    Redis --> BullMQ
    BullMQ --> StepExec
    StepExec --> Router
    Router --> Providers
    StepExec --> Postgres
    StepExec --> Vault
```

---

## Core Subsystems

### 1. Web Application (`cognify-client/`)
* **Framework**: React 19, TypeScript, Vite.
* **Canvas Engine**: `@xyflow/react` (React Flow) paired with `dagre` layout algorithms for deterministic directed graph rendering.
* **UI Layer**: Tailwind CSS v4, Motion, Lucide icons, and Radix UI primitives.
* **State and data**: React component state; an Axios client attaches the bearer token; run updates arrive over Socket.io.

### 2. Backend Server (`cognify-server/`)
* **Runtime**: Node.js, Express 5, TypeScript.
* **Process Roles (`SERVICE_ROLE`)**:
  * `all`: Runs API server, WebSockets, Redis subscribers, and BullMQ worker pools (default for local development).
  * `api`: Dedicated HTTP REST API, SSE endpoints, Socket.io server with Redis adapter fan-out, and Redis Pub/Sub run event subscriber.
  * `worker`: Headless BullMQ consumers with dedicated concurrency pools and a lightweight `/health` probe.
* **Rate Limiting**: Atomic Redis Lua sliding-window log (`rateLimiter.ts`) eliminating race conditions across horizontally scaled pods.
* **Observability**: Winston structured JSON logging and optional Sentry error tracking.

### 3. Database & Storage Layer (`cognify-server/prisma/`)
* **Relational Store**: PostgreSQL 16 managed via Prisma ORM (`cognify-server/prisma/schema.prisma`).
* **Vector & Lexical Search**: `pgvector` HNSW index (`embedding_hnsw_cosine_idx`) and PostgreSQL GIN full-text index (`embedding_content_gin_idx`) created by the Prisma migration `20261201000100_embedding_search_indexes`.
* **Credential Vault**: AES-256-GCM envelope encryption with 12-byte random IV and 16-byte authentication tag (`cognify-server/src/services/security/vault.service.ts`).

### 4. Background Queues & Workers (`cognify-server/src/queues/`)
* **Queue Engine**: BullMQ backed by Redis.
* **Isolated Queues**:
  * `workflow-exec` (concurrency: 5): Runs workflow graphs with per-step state and retries; the API rejects new runs when the queue is too deep.
  * `doc-ingest` (concurrency: 2): Asynchronous file parsing, chunking, and vector embedding generation.
  * `ai-processing`: placeholder queue fed by one chat route; its worker does no real work yet.
* **Dead-Letter Queue (DLQ)**: Retries failed jobs up to 3 times with exponential backoff before persisting to dead-letter storage.
