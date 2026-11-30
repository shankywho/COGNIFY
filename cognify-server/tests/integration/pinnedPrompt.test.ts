import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { resetState, createFixture, closeConnections, node, edge, createRun, stepsOf } from "./helpers";

describe("AI nodes pinned to a prompt version", () => {
  before(resetState);
  after(closeConnections);

  async function versionIn(fx: Awaited<ReturnType<typeof createFixture>>, content: string) {
    const prompt = await prisma.prompt.create({ data: { workspace_id: fx.workspace.id, name: `p-${Math.random()}` } });
    return prisma.promptVersion.create({
      data: { prompt_id: prompt.id, version: 1, title: "v1", content, model: "mock", temperature: 0, workspace_id: fx.workspace.id, user_id: fx.user.id },
    });
  }

  test("the step runs the version's template and model, and records which version ran", async () => {
    const fx = await createFixture({ nodes: [], edges: [] });
    const v = await versionIn(fx, "PINNED TEMPLATE: {{input}}");
    await prisma.workflow.update({
      where: { id: fx.workflow.id },
      data: {
        definition: {
          nodes: [node("t", "trigger"), node("ai", "ai", { prompt: "inline prompt is ignored {{input}}", promptVersionId: v.id })],
          edges: [edge("t", "ai")],
        },
      },
    });
    const run = await createRun(fx, { message: "ticket 9" });
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });

    const step = (await stepsOf(run.id)).ai;
    assert.match(step.outputText!, /PINNED TEMPLATE: ticket 9/);
    assert.doesNotMatch(step.outputText!, /inline prompt/);
    assert.equal(step.model, "mock");
    assert.deepEqual((step.outputJson as any).promptVersion, { id: v.id, version: 1 });
  });

  test("a version from another workspace fails the step", async () => {
    const fx = await createFixture({ nodes: [], edges: [] });
    const other = await createFixture({ nodes: [], edges: [] });
    const foreign = await versionIn(other, "secret {{input}}");
    await prisma.workflow.update({
      where: { id: fx.workflow.id },
      data: { definition: { nodes: [node("t", "trigger"), node("ai", "ai", { promptVersionId: foreign.id, retry: { maxAttempts: 1 } })], edges: [edge("t", "ai")] } },
    });
    const run = await createRun(fx);
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    assert.match((await stepsOf(run.id)).ai.error!, /not found in this workspace/);
  });
});
