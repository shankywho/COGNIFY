import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { runEventsService } from "../../src/services/realtime/runEvents.service";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun, stepsOf } from "./helpers";

const linear = {
  nodes: [
    node("t", "trigger"),
    node("a", "transform", { template: "A({{input}})" }),
    node("b", "transform", { template: "B({{input}})" }),
  ],
  edges: [edge("t", "a"), edge("a", "b")],
};

describe("runExecutor: durable execution", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());
  after(closeConnections);

  test("runs every step once, passes outputs downstream and settles credits", async () => {
    const fx = await createFixture(linear);
    const run = await createRun(fx);

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });

    const steps = await stepsOf(run.id);
    assert.equal(steps.b.outputText, "B(A(hello))");
    assert.deepEqual(probe.calls, { t: 1, a: 1, b: 1 });
    assert.equal((await prisma.workflowRun.findUnique({ where: { id: run.id } }))?.status, "COMPLETED");
    const ws = await prisma.workspace.findUnique({ where: { id: fx.workspace.id } });
    assert.equal(ws?.creditBalance, 999, "reservation released, 1 credit committed");
  });

  test("re-executing a run never re-runs finished steps", async () => {
    const fx = await createFixture(linear);
    const run = await createRun(fx);
    await runExecutor.execute({ runId: run.id });
    await prisma.workflowRun.update({ where: { id: run.id }, data: { status: "RUNNING" } });

    await runExecutor.execute({ runId: run.id });
    assert.deepEqual(probe.calls, { t: 1, a: 1, b: 1 });
  });

  test("an infrastructure error propagates, and the retry resumes after the last finished step", async () => {
    const fx = await createFixture(linear);
    const run = await createRun(fx);
    const publish = runEventsService.publish;
    (runEventsService as any).publish = async (e: any) => {
      if (e.type === "step:started" && e.nodeId === "b") throw new Error("redis down");
      return publish.call(runEventsService, e);
    };
    try {
      await assert.rejects(runExecutor.execute({ runId: run.id }), /redis down/);
    } finally {
      (runEventsService as any).publish = publish;
    }
    assert.equal((await prisma.workflowRun.findUnique({ where: { id: run.id } }))?.status, "RUNNING");

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });
    assert.deepEqual(probe.calls, { t: 1, a: 1, b: 1 });
    const steps = await stepsOf(run.id);
    assert.equal(steps.b.attempt, 2, "the interrupted step is re-run as attempt 2");
    assert.equal(steps.a.attempt, 1);
  });

  test("a failing step fails the run, keeps finished steps and refunds the reservation", async () => {
    const fx = await createFixture(linear);
    const run = await createRun(fx);
    probe.failWhen("b", () => new Error("boom"));

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    const steps = await stepsOf(run.id);
    assert.equal(steps.a.status, "COMPLETED");
    assert.equal(steps.b.status, "FAILED");
    assert.match(steps.b.error!, /boom/);
    const final = await prisma.workflowRun.findUnique({ where: { id: run.id } });
    assert.equal(final?.status, "FAILED");
    const ws = await prisma.workspace.findUnique({ where: { id: fx.workspace.id } });
    assert.equal(ws?.creditBalance, 1000, "full refund");
  });

  test("a cyclic graph fails the run without executing anything", async () => {
    const fx = await createFixture({
      nodes: [node("a", "transform"), node("b", "transform")],
      edges: [edge("a", "b"), edge("b", "a")],
    });
    const run = await createRun(fx);
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    assert.match((await prisma.workflowRun.findUnique({ where: { id: run.id } }))!.error!, /cycle/);
    assert.deepEqual(probe.calls, {});
  });
});
