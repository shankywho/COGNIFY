# Visual Workflows & Execution Engine

Cognify provides a visual canvas graph builder and an asynchronous execution engine for running multi-step automation pipelines.

---

## Workflow Graph Model

Workflows are modeled as directed acyclic graphs (DAGs) defined by **Nodes** and **Edges**:

* **Trigger Nodes**:
  * Manual execution
  * Webhook listener
  * Chat event

* **Deterministic Nodes**:
  * **Condition Node**: Evaluates `contains`, `equals`, `not_equals`, `exists`, `gt`, `lt` against its input. Outgoing edges carry a branch (`sourceHandle`, `data.branch` or `label`: `true`/`false`; unlabeled = `true`). Only the matching branch runs; the other is `SKIPPED`. The input is passed through unchanged.
  * **Approval Node** (`approval`): pauses the run until a user approves (input passed through) or rejects (run fails).
  * **Transform Node**: Variable interpolation, template substitution, JSON parsing, and string case transformation.
  * **HTTP Node**: Arbitrary external HTTP requests with timeout enforcement and JSON body interpolation.

* **Agentic Nodes**:
  * LLM generation with specialized agents (Code, Research, Business, Analytics).
  * Structured JSON schema validation with automatic repair retry loops.

* **Action Nodes**:
  * Slack message delivery via bot token.
  * Notion page creation.
  * Google Sheets row appending.

---

## Asynchronous Execution Engine

When a workflow run is triggered:

```mermaid
flowchart LR
    Trigger["Trigger Event (API / User)"]
    Queue["BullMQ Queue (workflow-exec)"]
    Worker["Workflow Worker (workflow.worker.ts)"]
    Graph["Run Executor (runExecutor.service.ts)"]
    StepExecutor["Step Executor (stepExecutor.service.ts)"]
    DB[("PostgreSQL (WorkflowRun & RunStep)")]

    Trigger --> Queue
    Queue --> Worker
    Worker --> Graph
    Graph --> StepExecutor
    StepExecutor --> DB
```

1. **Graph execution** (`runExecutor.service.ts`): the definition is validated (unknown edge endpoints and cycles fail the run). Nodes run when all parents are finished; independent branches run in parallel. A node with several active parents gets a JSON object keyed by parent id.
2. **Durable state**: each step is one `run_steps` row (unique per run and node). The worker holds no run state, so a BullMQ retry or a stalled job picked up after a crash calls the executor again and it continues after the last finished step. A step that was in flight when a worker died runs again as the next attempt.
3. **Step statuses**: `RUNNING -> COMPLETED | FAILED`, plus `SKIPPED` (branch not taken), `CACHED` (output reused by replay), `WAITING_APPROVAL` and `CANCELLED`. Run statuses: `PENDING`, `RUNNING`, `WAITING`, `COMPLETED`, `FAILED`, `CANCELLED`.
4. **Retries and timeouts**: node `config.retry = { maxAttempts, backoffMs, backoff: "exponential" | "fixed" }` and `config.timeoutMs`. Limits: 1–10 attempts, timeout 100 ms–5 min, backoff at most 60 s between attempts; out-of-range values are rejected when the workflow is saved. Defaults: 3 attempts for `ai`/`http`/`action`, 1 otherwise; timeouts 60s (`ai`), 30s (`http`/`action`), 10s otherwise. A step error after the last attempt fails the run and refunds the credit reservation. Infrastructure errors (database, Redis) instead fail the job so BullMQ retries it (3 attempts), then the dead-letter queue.
5. **Side effects**: the step key `runId:nodeId` is sent as `Idempotency-Key` on HTTP nodes (at-least-once, receiver deduplicates). Slack/Notion/Sheets actions record a `side_effects` row before sending and the result after: a retry reuses the result, and if a worker died mid-send the step fails instead of sending twice.
6. **Replay**: `POST /api/workflows/:id/runs/:runId/replay` (`fromNodeId` optional, default: the failed step) creates a new run. The start node and its descendants run; other steps are copied as `CACHED`.
7. **Realtime telemetry**: `run:started`, `step:started`, `step:completed`, `step:failed` (status `RETRYING` between attempts), `step:waiting`, `run:waiting`, `run:completed`, `run:failed`, `run:cancelled` go through Redis Pub/Sub to the `run:<runId>` Socket.io room with monotonic sequence numbers.
