import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { resetState, createFixture, closeConnections, node, edge, startApi } from "./helpers";

// Regression: workflows were saved without any check, so a cycle or an edge
// to a deleted node only failed when the workflow ran.
describe("workflow definitions are validated on save", () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  before(async () => {
    await resetState();
    api = await startApi();
  });
  after(async () => {
    await api.close();
    await closeConnections();
  });

  test("invalid definitions are rejected on create and update; valid ones are saved", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const u = fx.user.id;
    const bad: [string, any][] = [
      ["cycle", { nodes: [node("a", "transform"), node("b", "transform")], edges: [edge("a", "b"), edge("b", "a")] }],
      ["unknown node", { nodes: [node("a", "transform")], edges: [edge("a", "ghost")] }],
      ["duplicate node id", { nodes: [node("a", "transform"), node("a", "ai")], edges: [] }],
      ["itself", { nodes: [node("a", "transform")], edges: [edge("a", "a")] }],
      ["arrays", { nodes: "a", edges: [] }],
      ["retry.maxAttempts must be between 1 and 10", { nodes: [node("h", "http", { retry: { maxAttempts: 1_000_000 } })], edges: [] }],
      ["timeoutMs must be between 100 and 300000", { nodes: [node("h", "http", { timeoutMs: 1 })], edges: [] }],
      ["retry.backoffMs must be between 0 and 60000", { nodes: [node("h", "http", { retry: { backoffMs: 1e9 } })], edges: [] }],
    ];
    for (const [expected, definition] of bad) {
      const created = await api.call(u, "POST", `/workflows/${fx.workspace.id}`, { name: "x", definition });
      assert.equal(created.status, 400, expected);
      assert.match(created.body.message, new RegExp(expected));
      const updated = await api.call(u, "PUT", `/workflows/${fx.workflow.id}`, { definition });
      assert.equal(updated.status, 400, expected);
    }
    const unchanged = await prisma.workflow.findUnique({ where: { id: fx.workflow.id } });
    assert.deepEqual((unchanged!.definition as any).nodes.map((n: any) => n.id), ["t"], "a rejected update changes nothing");

    assert.equal((await api.call(u, "POST", `/workflows/${fx.workspace.id}`, { name: "empty", definition: { nodes: [], edges: [] } })).status, 201);
    const ok = { nodes: [node("t", "trigger"), node("a", "transform")], edges: [edge("t", "a")] };
    assert.equal((await api.call(u, "PUT", `/workflows/${fx.workflow.id}`, { definition: ok })).status, 200);
    assert.equal((await api.call(u, "PUT", `/workflows/${fx.workflow.id}`, { isActive: false })).status, 200, "updates without a definition still work");
  });
});
