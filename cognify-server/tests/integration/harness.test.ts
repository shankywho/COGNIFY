import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { resetState, createFixture, closeConnections, node } from "./helpers";

describe("integration harness", () => {
  before(resetState);
  after(closeConnections);

  test("creates a funded workspace and workflow on the test database", async () => {
    const { workspace, workflow } = await createFixture({
      nodes: [node("t", "trigger")],
      edges: [],
    });
    const ws = await prisma.workspace.findUnique({ where: { id: workspace.id } });
    assert.equal(ws?.creditBalance, 1000);
    assert.equal((await prisma.workflow.count({ where: { id: workflow.id } })), 1);
  });
});
