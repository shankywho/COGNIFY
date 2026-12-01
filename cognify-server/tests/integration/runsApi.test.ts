import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { resetState, createFixture, closeConnections, node, edge, startApi, createRun } from "./helpers";

describe("runs API: workspace history and run detail", () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  let fx: Awaited<ReturnType<typeof createFixture>>;
  let other: Awaited<ReturnType<typeof createFixture>>;
  const runIds: string[] = [];

  before(async () => {
    await resetState();
    api = await startApi();
    fx = await createFixture({
      nodes: [node("t", "trigger"), node("a", "transform", { template: "A" }), node("b", "transform", { template: "B" })],
      edges: [edge("t", "a"), edge("a", "b")],
    });
    // 5 runs: 3 completed, 1 failed, 1 still pending, created a second apart.
    for (let i = 0; i < 5; i++) {
      const run = await createRun(fx);
      await prisma.workflowRun.update({ where: { id: run.id }, data: { createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) } });
      runIds.push(run.id);
    }
    for (const id of runIds.slice(0, 3)) await runExecutor.execute({ runId: id });
    await prisma.workflowRun.update({ where: { id: runIds[3] }, data: { status: "FAILED", error: "boom" } });
    other = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    await createRun(other);
  });
  after(async () => {
    await api.close();
    await closeConnections();
  });

  const list = (q = "") => api.call(fx.user.id, "GET", `/runs/workspace/${fx.workspace.id}${q}`);

  test("lists the workspace's runs newest first with step counts", async () => {
    const res = await list();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.runs.map((r: any) => r.id), [...runIds].reverse());
    const completed = res.body.runs.find((r: any) => r.id === runIds[0]);
    assert.deepEqual(completed.steps, { COMPLETED: 3 });
    // Regression: the total was the number of steps that started, so a run
    // that stopped early showed e.g. 2/3 for a 5-step workflow.
    const pending = res.body.runs.find((r: any) => r.id === runIds[4]);
    assert.deepEqual([pending.steps, pending.stepTotal], [{}, 3], "steps not started still count in the total");
    assert.equal(completed.workflow.definition, undefined, "definition is not sent in the list");
    assert.equal(completed.workflow.name, "IT workflow");
    assert.ok(completed.durationMs >= 0);
    assert.equal(res.body.nextCursor, null);
  });

  test("filters by status, workflow and date range", async () => {
    assert.deepEqual((await list("?status=FAILED")).body.runs.map((r: any) => r.id), [runIds[3]]);
    assert.equal((await list("?status=completed,failed")).body.runs.length, 4, "case-insensitive, comma list");
    assert.equal((await list(`?workflowId=${other.workflow.id}`)).body.runs.length, 0, "other workspace's workflow is not visible");
    const range = await list("?from=2026-01-01T00:00:01Z&to=2026-01-01T00:00:03Z");
    assert.deepEqual(range.body.runs.map((r: any) => r.id), [runIds[3], runIds[2], runIds[1]]);
    assert.equal((await list("?status=DONE")).status, 400);
    assert.equal((await list("?from=yesterday")).status, 400);
  });

  test("paginates with a cursor", async () => {
    const p1 = await list("?limit=2");
    const p2 = await list(`?limit=2&cursor=${p1.body.nextCursor}`);
    const p3 = await list(`?limit=2&cursor=${p2.body.nextCursor}`);
    assert.deepEqual([...p1.body.runs, ...p2.body.runs, ...p3.body.runs].map((r: any) => r.id), [...runIds].reverse());
    assert.equal(p3.body.nextCursor, null);
    assert.equal((await list("?cursor=missing")).status, 400);
  });

  test("run detail lists every step in graph order, including ones not started", async () => {
    const done = await api.call(fx.user.id, "GET", `/runs/${runIds[0]}`);
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.timeline.map((s: any) => [s.nodeId, s.status]), [["t", "COMPLETED"], ["a", "COMPLETED"], ["b", "COMPLETED"]]);
    assert.equal(done.body.timeline[2].output.transformed, "B");
    assert.equal(done.body.traceContext, undefined, "internal fields are not exposed");

    const pending = await api.call(fx.user.id, "GET", `/runs/${runIds[4]}`);
    assert.deepEqual(pending.body.timeline.map((s: any) => s.status), ["NOT_STARTED", "NOT_STARTED", "NOT_STARTED"]);
  });

  test("other workspaces are refused", async () => {
    assert.equal((await api.call(other.user.id, "GET", `/runs/workspace/${fx.workspace.id}`)).status, 403);
    assert.equal((await api.call(other.user.id, "GET", `/runs/${runIds[0]}`)).status, 403);
    assert.equal((await api.call(fx.user.id, "GET", `/runs/nope`)).status, 404);
  });
});
