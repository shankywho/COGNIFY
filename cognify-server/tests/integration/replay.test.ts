import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { workflowLifecycleService } from "../../src/services/automation/workflowLifecycle.service";
import { workflowExecQueue } from "../../src/queues/workflowQueue";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun, stepsOf } from "./helpers";

after(closeConnections);

describe("replay from the failed step", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());

  const flow = {
    nodes: [
      node("t", "trigger"),
      node("summarize", "ai", { prompt: "Summarize: {{input}}" }),
      node("format", "transform", { template: "FORMATTED:{{input}}" }),
      node("draft", "ai", { prompt: "Draft a reply to: {{input}}" }),
    ],
    edges: [edge("t", "summarize"), edge("summarize", "format"), edge("format", "draft")],
  };

  test("reuses upstream outputs, re-runs only the failed step and its descendants", async () => {
    const fx = await createFixture(flow);
    const first = await createRun(fx, { message: "double charged" });
    probe.failWhen("format", () => new Error("formatter crashed"));
    assert.deepEqual(await runExecutor.execute({ runId: first.id }), { status: "FAILED" });
    const firstSteps = await stepsOf(first.id);
    const firstRun = await prisma.workflowRun.findUnique({ where: { id: first.id } });

    probe.failWhen("format", () => null); // "fix" the step
    const replay = await workflowLifecycleService.replay({ workflowId: fx.workflow.id, runId: first.id, userId: fx.user.id });
    assert.equal(replay.replayedFrom, "format", "defaults to the failed step");
    assert.equal(replay.cachedStepsCount, 2);

    assert.deepEqual(await runExecutor.execute({ runId: replay.runId, reservedCredits: 50 }), { status: "COMPLETED" });
    const s = await stepsOf(replay.runId);
    assert.equal(s.t.status, "CACHED");
    assert.equal(s.summarize.status, "CACHED");
    assert.equal(s.summarize.outputText, firstSteps.summarize.outputText);
    assert.equal(s.format.status, "COMPLETED");
    assert.equal(s.draft.status, "COMPLETED");
    assert.equal(s.draft.model, "mock", "AI steps record the model that answered");
    assert.equal(s.draft.costUsd, 0);
    assert.equal(probe.calls.summarize, 1, "the LLM step ran only in the original run");

    const replayRun = await prisma.workflowRun.findUnique({ where: { id: replay.runId } });
    assert.ok(firstRun!.totalTokens! > 0);
    assert.equal(
      replayRun!.totalTokens,
      (s.draft.promptTokens ?? 0) + (s.draft.completionTokens ?? 0),
      "replay is billed only for steps it executed"
    );
    await workflowExecQueue.obliterate({ force: true });
  });

  // Regression: when the replay's credit reservation failed (402), the new
  // run stayed PENDING forever with no job enqueued.
  test("a replay that cannot reserve credits is marked FAILED, not left PENDING", async () => {
    const fx = await createFixture(flow, 140);
    const first = await createRun(fx);
    probe.failWhen("format", () => new Error("formatter crashed"));
    await runExecutor.execute({ runId: first.id }); // refund brings the balance back to 140
    await prisma.workspace.update({ where: { id: fx.workspace.id }, data: { creditBalance: 10 } });

    await assert.rejects(
      workflowLifecycleService.replay({ workflowId: fx.workflow.id, runId: first.id, userId: fx.user.id }),
      (err: any) => err.statusCode === 402 || err.name === "InsufficientCreditsError"
    );
    const replays = await prisma.workflowRun.findMany({ where: { workflowId: fx.workflow.id, trigger: "REPLAY" } });
    assert.equal(replays.length, 1);
    assert.equal(replays[0].status, "FAILED");
  });
});
