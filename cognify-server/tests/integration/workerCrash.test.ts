import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { spawn, ChildProcess } from "node:child_process";
import { AddressInfo } from "node:net";
import { prisma } from "../../src/config/db";
import { workflowExecQueue } from "../../src/queues/workflowQueue";
import { resetState, createFixture, closeConnections, node, edge, createRun, stepsOf } from "./helpers";

/**
 * Kills a real worker process with SIGKILL while a step is in flight, starts
 * a fresh worker, and checks the run finishes with every completed step
 * executed exactly once.
 */

const SERVER_ROOT = path.resolve(__dirname, "../..");

function startWorker(): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      SERVICE_ROLE: "worker",
      PORT: "0",
      // Detect the dead worker's job quickly instead of the 30s default.
      WORKFLOW_LOCK_MS: "2000",
      WORKFLOW_STALLED_INTERVAL_MS: "1000",
    },
    stdio: "ignore",
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe("worker crash mid-run", () => {
  const workers: ChildProcess[] = [];
  after(async () => {
    workers.forEach((w) => w.exitCode === null && w.kill("SIGKILL"));
    await workflowExecQueue.close();
    await closeConnections();
  });

  test("a run resumes on another worker after SIGKILL without re-running finished steps", { timeout: 60000 }, async () => {
    await resetState();

    const hits: { path: string; key: string }[] = [];
    const server = http.createServer((req, res) => {
      hits.push({ path: req.url!, key: String(req.headers["idempotency-key"]) });
      const delay = req.url === "/slow" ? 1500 : 0;
      setTimeout(() => res.end(JSON.stringify({ path: req.url })), delay);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const fx = await createFixture({
        nodes: [
          node("t", "trigger"),
          node("fetch", "http", { url: `${base}/fast`, method: "POST" }),
          node("enrich", "http", { url: `${base}/slow`, method: "POST" }),
          node("store", "http", { url: `${base}/store`, method: "POST" }),
        ],
        edges: [edge("t", "fetch"), edge("fetch", "enrich"), edge("enrich", "store")],
      });
      const run = await createRun(fx);
      await workflowExecQueue.add("run-workflow", {
        workflowId: fx.workflow.id,
        runId: run.id,
        workspaceId: fx.workspace.id,
        userId: fx.user.id,
        reservedCredits: 100,
      });

      const first = startWorker();
      workers.push(first);
      await waitFor(async () => hits.some((h) => h.path === "/slow"), 30000, "the slow step to start");
      first.kill("SIGKILL");
      await new Promise((r) => first.once("exit", r));

      const midway = await stepsOf(run.id);
      assert.equal(midway.fetch.status, "COMPLETED");
      assert.equal(midway.enrich.status, "RUNNING", "worker died mid-step");

      workers.push(startWorker());
      const final = await waitFor(
        async () => {
          const r = await prisma.workflowRun.findUnique({ where: { id: run.id } });
          return r && ["COMPLETED", "FAILED"].includes(r.status) ? r : undefined;
        },
        45000,
        "the run to finish on the second worker"
      );

      assert.equal(final.status, "COMPLETED");
      const steps = await stepsOf(run.id);
      const count = (p: string) => hits.filter((h) => h.path === p).length;
      assert.equal(count("/fast"), 1, "finished step not re-run");
      assert.equal(count("/store"), 1);
      assert.equal(count("/slow"), 2, "the in-flight step ran again after the crash");
      assert.deepEqual(
        [...new Set(hits.filter((h) => h.path === "/slow").map((h) => h.key))],
        [`${run.id}:enrich`],
        "both deliveries carry the same idempotency key"
      );
      assert.equal(steps.fetch.attempt, 1);
      assert.equal(steps.enrich.attempt, 2);
      assert.equal(
        await prisma.creditLedger.count({ where: { runId: run.id, type: "COMMIT" } }),
        1,
        "credits settled once"
      );
    } finally {
      server.close();
    }
  });
});
