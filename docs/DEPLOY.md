# Deploy checklist

Manual steps. Nothing here has been run against a live account yet.

## 1. API, worker, Redis, Postgres (Render)

- [ ] Push the repository to GitHub.
- [ ] Render dashboard: New, Blueprint, select the repository. It reads `render.yaml`.
- [ ] The worker uses the paid `starter` plan. To stay on free plans, delete the `cognify-worker` service from `render.yaml` and set `SERVICE_ROLE=all` on `cognify-api`.
- [ ] Check Render's current free-plan limits (idle sleep, database expiry) before sharing a link.
- [ ] Environment variables to fill in:

| Variable | Service | Value |
|---|---|---|
| `CLIENT_URL` | api | Web origin from step 2, no trailing slash |
| `LLM_PROVIDER` | api, worker | `mock` for a keyless demo; otherwise leave empty |
| `GROQ_API_KEY` / `MESH_API_KEY` | api, worker | Optional real LLM keys |

`DATABASE_URL`, `DIRECT_URL`, `REDIS_URL`, `JWT_SECRET` and `VAULT_MASTER_KEY` are set by the blueprint. Migrations run when the API starts.

- [ ] Open `https://<api-host>/` and confirm it responds.

## 2. Web (Vercel)

- [ ] Vercel: Add New Project, select the repository, set **Root Directory** to `cognify-client` (its `vercel.json` holds the single-page-app rewrite).
- [ ] Set `VITE_API_URL=https://<api-host>/api`. It is baked in at build time, so redeploy after changing it.
- [ ] Set `CLIENT_URL` on the Render API to the Vercel URL and redeploy the API.

## 3. Smoke test

- [ ] "Try the live demo" creates a guest with three sample workflows.
- [ ] Sample 1 completes with one branch skipped.
- [ ] Sample 2 pauses; approving it from the run view completes it.
- [ ] Sample 3 fails after three attempts; Retry reuses the earlier steps.
- [ ] Live step updates appear without reloading (socket connection works).

## 4. After it works

- [ ] Record the GIF ([DEMO_GIF.md](DEMO_GIF.md)).
- [ ] Add the live URL to the README (marked TODO there).

## Before sharing the link publicly

Read "Limitations" in the README. In particular, the HTTP node has no SSRF protection, so any visitor with a guest account can make the server send requests to addresses it can reach.
