import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { evalRunner } from "../../src/services/evals/evalRunner.service";
import { mockCompletion } from "../../src/services/ai/providers/mock.provider";
import { evalQueue } from "../../src/queues/evalQueue";
import { resetState, createFixture, closeConnections, node, startApi } from "./helpers";

describe("evals API", () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  before(async () => {
    await resetState();
    api = await startApi();
  });
  after(async () => {
    await api.close();
    await evalQueue.obliterate({ force: true });
    await evalQueue.close();
    await closeConnections();
  });

  test("dataset import, two version runs and a side-by-side comparison", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const ws = fx.workspace.id;
    const u = fx.user.id;

    // v2's template makes the mock produce the expected text for "refund"; v1's does not.
    const prompt = (await api.call(u, "POST", `/prompts/${ws}/prompts`, { name: "Triage" })).body;
    const v1 = (await api.call(u, "POST", `/prompts/${ws}`, { promptId: prompt.id, title: "v1", content: "Old: {{input}}", model: "mock" })).body;
    const v2 = (await api.call(u, "POST", `/prompts/${ws}`, { promptId: prompt.id, title: "v2", content: "New: {{input}}", model: "mock" })).body;

    const created = await api.call(u, "POST", `/evals/${ws}/datasets`, {
      name: "Tickets",
      cases: [
        { input: "refund", expected: mockCompletion("New: refund") },
        { input: "login", expected: mockCompletion("Old: login") },
        { input: "export", expected: "never matches" },
      ],
    });
    assert.equal(created.status, 201);
    const datasetId = created.body.id;
    assert.equal((await api.call(u, "POST", `/evals/${ws}/datasets/${datasetId}/cases`, { cases: [{ input: "" }] })).status, 400);

    const runs: any[] = [];
    for (const v of [v1, v2]) {
      const r = await api.call(u, "POST", `/evals/${ws}/runs`, { datasetId, promptVersionId: v.id, scorer: "exact_match" });
      assert.equal(r.status, 202);
      await evalRunner.execute(r.body.id); // what the eval worker does
      runs.push(r.body);
    }

    const cmp = await api.call(u, "GET", `/evals/${ws}/compare?a=${runs[0].id}&b=${runs[1].id}`);
    assert.equal(cmp.status, 200);
    assert.equal(cmp.body.a.prompt_version.version, 1);
    assert.equal(cmp.body.b.prompt_version.version, 2);
    assert.equal(cmp.body.a.pass_rate, 1 / 3);
    assert.equal(cmp.body.b.pass_rate, 1 / 3);
    const byInput = Object.fromEntries(cmp.body.cases.map((c: any) => [c.case.input, c]));
    assert.deepEqual([byInput.refund.a.passed, byInput.refund.b.passed, byInput.refund.changed], [false, true, true]);
    assert.deepEqual([byInput.login.a.passed, byInput.login.b.passed, byInput.login.changed], [true, false, true]);
    assert.equal(byInput.export.changed, false);

    const detail = await api.call(u, "GET", `/evals/${ws}/runs/${runs[1].id}`);
    assert.equal(detail.body.results.length, 3);
    assert.equal(detail.body.results[0].case.input !== undefined, true);
  });

  test("runs on different datasets cannot be compared; other workspaces are refused", async () => {
    const a = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const b = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const v = (await api.call(a.user.id, "POST", `/prompts/${a.workspace.id}`, { title: "v", content: "{{input}}", model: "mock" })).body;
    const d1 = (await api.call(a.user.id, "POST", `/evals/${a.workspace.id}/datasets`, { name: "1", cases: [{ input: "x", expected: "y" }] })).body;
    const d2 = (await api.call(a.user.id, "POST", `/evals/${a.workspace.id}/datasets`, { name: "2", cases: [{ input: "x", expected: "y" }] })).body;
    const r1 = (await api.call(a.user.id, "POST", `/evals/${a.workspace.id}/runs`, { datasetId: d1.id, promptVersionId: v.id, scorer: "exact_match" })).body;
    const r2 = (await api.call(a.user.id, "POST", `/evals/${a.workspace.id}/runs`, { datasetId: d2.id, promptVersionId: v.id, scorer: "exact_match" })).body;
    assert.equal((await api.call(a.user.id, "GET", `/evals/${a.workspace.id}/compare?a=${r1.id}&b=${r2.id}`)).status, 400);

    assert.equal((await api.call(b.user.id, "GET", `/evals/${a.workspace.id}/datasets`)).status, 403);
    const crossRun = await api.call(b.user.id, "POST", `/evals/${b.workspace.id}/runs`, { datasetId: d1.id, promptVersionId: v.id, scorer: "exact_match" });
    assert.equal(crossRun.status, 400, "dataset from another workspace is not found");
    assert.equal(await prisma.evalRun.count({ where: { workspace_id: b.workspace.id } }), 0);
  });
});
