# REST API & WebSocket Reference

The Cognify server exposes a REST API, Server-Sent Events (SSE) streaming, and real-time Socket.io connections.

---

## Base URLs
* **Local API Server**: `http://localhost:3000/api`
* **Realtime Sockets**: `ws://localhost:3000`

---

## API Endpoints

### Authentication (`/api/auth`)
* `POST /api/auth/register` — Create a new user account.
* `POST /api/auth/login` — Authenticate and receive a JWT token.
* `GET /api/auth/me` — Retrieve the authenticated user profile.

### Workspaces (`/api/workspaces`)
* `GET /api/workspaces` — List workspaces accessible to the user.
* `POST /api/workspaces` — Create a new workspace.
* `GET /api/workspaces/:workspaceId` — Retrieve workspace details and member list.
* `DELETE /api/workspaces/:workspaceId` — Delete workspace and cascade-delete associated resources.

### AI Agents (`/api/agents`)
* `POST /api/agents/run` — Execute an autonomous or specialized agent task.
  * Request Body: `{ message: string, workspace_id?: string, agent_type?: string }`

### Realtime Streaming (`/api/stream`)
* `GET /api/stream?message=...&workspace_id=...` — Server-Sent Events (SSE) endpoint providing streaming LLM tokens.

### Prompts (`/api/prompts`)
* `GET /api/prompts/:workspaceId/prompts` — Named prompts with their latest version.
* `POST /api/prompts/:workspaceId/prompts` — Create a prompt. Body: `{ name, description? }`.
* `GET /api/prompts/:workspaceId?promptId=` — Versions of a prompt (default: the workspace's "Default prompt").
* `POST /api/prompts/:workspaceId` — New version. Body: `{ title, content, model?, temperature?, promptId? }`; `model` is `default`, `mock`, `groq:<model>` or `mesh:<model>`.
* `GET /api/prompts/:workspaceId/diff/:versionA/:versionB?promptId=` — Unified diff between two versions.
* `POST /api/prompts/:workspaceId/rollback/:version?promptId=` — Copy an old version as a new one.

### Evals (`/api/evals`)
* `GET|POST /api/evals/:workspaceId/datasets` — List or create datasets. Create body: `{ name, description?, cases?: [{ input, expected?, criteria? }] }`.
* `GET /api/evals/:workspaceId/datasets/:datasetId` — Dataset with cases.
* `POST /api/evals/:workspaceId/datasets/:datasetId/cases` — Append cases. `DELETE .../cases/:caseId` removes one.
* `POST /api/evals/:workspaceId/runs` — Start a run. Body: `{ datasetId, promptVersionId, scorer: "exact_match" | "llm_judge" | "rubric", judgeModel? }`. Charges 1 credit per case (2 with a judge); `402` when out of credits.
* `GET /api/evals/:workspaceId/runs?datasetId=` — Runs with summary metrics. `GET .../runs/:runId` adds per-case results.
* `GET /api/evals/:workspaceId/compare?a=<runId>&b=<runId>` — Two runs on the same dataset, per case side by side.

### Runs (`/api/runs`)
* `GET /api/runs/workspace/:workspaceId` — Runs across the workspace, newest first. Query: `status` (comma list), `workflowId`, `from`/`to` (ISO, on created time), `limit` (1–100, default 25), `cursor` (the previous page's `nextCursor`). Each run includes per-status step counts and duration.
* `GET /api/runs/:runId` — One run with every workflow node in graph order (`NOT_STARTED` for steps not reached yet): status, attempt, latency, model, tokens, cost, input, output, error.

### Workflows (`/api/workflows`)
* `GET /api/workflows` — List workflows for a workspace.
* `POST /api/workflows/:workspaceId` / `PUT /api/workflows/:id` — Create or update a workflow. The definition is validated: a cycle, an edge to a missing node, a duplicate node id or a self-loop returns 400.
* `POST /api/workflows/:id/run` — Enqueue a workflow run.
  * Headers: `Idempotency-Key: <unique-key>` (optional, returns cached run on duplicates)
  * Backpressure: Returns `503 Service Unavailable` with `Retry-After: 30` when queue depth exceeds `MAX_QUEUE_DEPTH`.
  * Credits: Atomically reserves 100 credits from workspace balance before enqueuing.
* `GET /api/workflows/:id/runs` — Fetch execution run history with steps.
* `GET /api/workflows/:id/runs/:runId` — One run with its steps.
* `POST /api/workflows/:id/runs/:runId/replay` — New run from `fromNodeId` (optional; default: the failed step). Other steps are reused as `CACHED`.
* `POST /api/workflows/:id/runs/:runId/cancel` — Cancel a pending, running or waiting run; refunds the reservation.
* `POST /api/workflows/:id/runs/:runId/steps/:nodeId/approve` / `.../reject` — Decide a waiting approval step. Body: `{ comment?: string }`.

### Integrations & Vault (`/api/integrations`)
* `GET /api/integrations/credentials/:workspaceId` — List masked credentials (never exposes plain secrets).
* `POST /api/integrations/credentials/:workspaceId` — Upsert an AES-256-GCM encrypted credential into the vault.
* `DELETE /api/integrations/credentials/:workspaceId/:id` — Delete a credential.
* `POST /api/integrations/slack/send` — Send a message to a Slack channel.
* `POST /api/integrations/notion/pages` — Create a page in a Notion database.
* `POST /api/integrations/sheets/append` — Append rows to a Google Sheet.

### Vector Memory (`/api/memory`)
* `POST /api/memory/search` — Execute hybrid vector and full-text keyword search over document embeddings.
* `GET /api/memory/status` — Inspect workspace document ingestion status.

### Billing & Subscriptions (`/api/billing`)
* `POST /api/billing/create-checkout-session` — Create a Stripe checkout session.
* `POST /api/billing/customer-portal` — Create a Stripe customer portal session for subscription management.
* `POST /api/billing/razorpay-order` — Create a Razorpay Order for Indian UPI/Netbanking.
* `POST /api/billing/razorpay-verify` — Verify HMAC-SHA256 signature for Razorpay client-side checkouts.
* `POST /api/billing/webhook` — Stripe webhook handler with signature verification and atomic `P2002` deduplication.
* `POST /api/billing/webhook/razorpay` — Razorpay webhook handler with constant-time signature comparison and deduplication.
