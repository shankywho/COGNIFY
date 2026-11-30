import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { workflowExecQueue } from "../../src/queues/workflowQueue";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun, stepsOf } from "./helpers";

after(closeConnections);

describe("human-approval node", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());

  const flow = {
    nodes: [
      node("t", "trigger"),
      node("refund", "transform", { template: "REFUND 40 USD for {{input}}" }),
      node("review", "approval"),
      node("send", "transform", { template: "SENT:{{input}}" }),
    ],
    edges: [edge("t", "refund"), edge("refund", "review"), edge("review", "send")],
  };

  test("pauses the run until approved, then continues with the approved payload", async () => {
    const fx = await createFixture(flow);
    const run = await createRun(fx, { message: "order 7" });

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "WAITING" });
    assert.equal((await stepsOf(run.id)).review.status, "WAITING_APPROVAL");
    assert.equal(probe.calls.send, undefined);
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "WAITING" }, "a stray job does nothing");

    assert.equal(await runExecutor.decideApproval({ runId: run.id, nodeId: "review", approved: true, userId: fx.user.id, comment: "ok" }), true);
    const jobs = await workflowExecQueue.getJobs(["waiting"]);
    assert.equal(jobs.filter((j) => j.data.runId === run.id).length, 1, "approval re-enqueues the run");

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });
    const s = await stepsOf(run.id);
    assert.equal(s.send.outputText, "SENT:REFUND 40 USD for order 7");
    assert.equal((s.review.outputJson as any).decidedBy, fx.user.id);
    assert.deepEqual(probe.calls, { t: 1, refund: 1, send: 1 }, "steps before the approval did not re-run");
    assert.equal(
      await runExecutor.decideApproval({ runId: run.id, nodeId: "review", approved: false, userId: fx.user.id }),
      false,
      "a decision can only be made once"
    );
    await workflowExecQueue.obliterate({ force: true });
  });

  test("rejecting fails the run and refunds the reservation", async () => {
    const fx = await createFixture(flow);
    const run = await createRun(fx);
    await runExecutor.execute({ runId: run.id });

    assert.equal(await runExecutor.decideApproval({ runId: run.id, nodeId: "review", approved: false, userId: fx.user.id, comment: "too high" }), true);
    const final = await prisma.workflowRun.findUnique({ where: { id: run.id } });
    assert.equal(final?.status, "FAILED");
    assert.equal((await stepsOf(run.id)).review.error, "Rejected: too high");
    assert.equal((await prisma.workspace.findUnique({ where: { id: fx.workspace.id } }))?.creditBalance, 1000);
  });

  test("a waiting run can be cancelled", async () => {
    const fx = await createFixture(flow);
    const run = await createRun(fx);
    await runExecutor.execute({ runId: run.id });
    assert.equal(await runExecutor.cancel(run.id), true);
    assert.equal((await stepsOf(run.id)).review.status, "CANCELLED");
  });
});
