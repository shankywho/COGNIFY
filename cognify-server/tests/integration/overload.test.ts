import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { workflowExecQueue } from "../../src/queues/workflowQueue";
import { creditLedgerService } from "../../src/services/billing/creditLedger.service";
import { workflowLifecycleService } from "../../src/services/automation/workflowLifecycle.service";
import { sweepStuckRuns } from "../../src/services/automation/runSweeper";
import { ServiceUnavailableError, sendIfUnavailable } from "../../src/utils/unavailable";
import { resetState, createFixture, closeConnections, node, edge, createRun } from "./helpers";

const flow = { nodes: [node("t", "trigger"), node("a", "transform", { template: "A" })], edges: [edge("t", "a")] };
const balance = async (ws: string) => (await prisma.workspace.findUnique({ where: { id: ws } }))!.creditBalance;
const runsOf = (workspaceId: string) => prisma.workflowRun.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } });

/** Replaces `object[method]` for the duration of `fn`. */
async function failing(object: any, method: string, error: Error, fn: () => Promise<void>) {
  const original = object[method];
  object[method] = async () => {
    throw error;
  };
  try {
    await fn();
  } finally {
    object[method] = original;
  }
}

after(closeConnections);

describe("dispatch under failure", () => {
  beforeEach(resetState);

  const dispatch = (fx: Awaited<ReturnType<typeof createFixture>>) =>
    workflowLifecycleService.dispatch({ workflowId: fx.workflow.id, userId: fx.user.id, idempotencyKey: "k1" });

  test("a database pool timeout is a 503 and a retry with the same key starts a new run", async () => {
    const fx = await createFixture(flow);
    const busy = Object.assign(new Error("Unable to start a transaction in the given time."), { code: "P2028" });
    await failing(creditLedgerService, "reserveCredits", busy, async () => {
      await assert.rejects(dispatch(fx), (err) => {
        let status = 0;
        const res: any = { setHeader() {}, status: (s: number) => ((status = s), { json() {} }) };
        return sendIfUnavailable(res, err) && status === 503;
      });
    });
    assert.equal((await runsOf(fx.workspace.id))[0].status, "FAILED");
    assert.equal(await balance(fx.workspace.id), 1000);

    const retry = await dispatch(fx);
    assert.equal(retry.duplicate, undefined);
    assert.equal(retry.status, "PENDING");
  });

  test("a failed enqueue refunds the reservation and frees the idempotency key", async () => {
    const fx = await createFixture(flow);
    await failing(workflowExecQueue, "add", new Error("redis gone"), async () => {
      await assert.rejects(dispatch(fx), ServiceUnavailableError);
    });
    const [run] = await runsOf(fx.workspace.id);
    assert.equal(run.status, "FAILED");
    assert.equal(run.idempotencyKey, null);
    assert.equal(await balance(fx.workspace.id), 1000);
  });

  // Redis being down does not fail these calls, it leaves them pending.
  async function hanging(method: "add" | "getWaitingCount", fn: () => Promise<void>) {
    const queue: any = workflowExecQueue;
    const original = queue[method];
    queue[method] = () => new Promise(() => {});
    try {
      await fn();
    } finally {
      queue[method] = original;
    }
  }

  test("an enqueue that never answers is a 503 and a refund", async () => {
    const fx = await createFixture(flow);
    await hanging("add", async () => {
      await assert.rejects(dispatch(fx), ServiceUnavailableError);
    });
    assert.equal((await runsOf(fx.workspace.id))[0].status, "FAILED");
    assert.equal(await balance(fx.workspace.id), 1000);
  });

  test("a queue depth check that never answers creates no run", async () => {
    const fx = await createFixture(flow);
    await hanging("getWaitingCount", async () => {
      await assert.rejects(dispatch(fx), ServiceUnavailableError);
    });
    assert.equal((await runsOf(fx.workspace.id)).length, 0);
  });

  test("the job id is the run id", async () => {
    const fx = await createFixture(flow);
    const { runId } = await dispatch(fx);
    assert.ok(await workflowExecQueue.getJob(runId));
  });
});

describe("stuck-run sweeper", () => {
  beforeEach(resetState);

  test("requeues a paid PENDING run that has no job, once", async () => {
    const fx = await createFixture(flow);
    const run = await createRun(fx);
    assert.deepEqual(await sweepStuckRuns(0), { requeued: 1, failed: 0 });
    assert.deepEqual(await sweepStuckRuns(0), { requeued: 0, failed: 0 });
    const job = await workflowExecQueue.getJob(run.id);
    assert.equal(job?.data.reservedCredits, 100);
    assert.equal(await workflowExecQueue.getWaitingCount(), 1);
  });

  test("leaves young runs and runs still queued under another job id alone", async () => {
    const fx = await createFixture(flow);
    const run = await createRun(fx);
    assert.deepEqual(await sweepStuckRuns(60_000), { requeued: 0, failed: 0 });
    await workflowExecQueue.add("run-workflow", { workflowId: fx.workflow.id, runId: run.id, workspaceId: fx.workspace.id, userId: fx.user.id });
    assert.deepEqual(await sweepStuckRuns(0), { requeued: 0, failed: 0 });
    assert.equal(await workflowExecQueue.getWaitingCount(), 1);
  });

  test("fails a run that was never charged instead of running it for free", async () => {
    const fx = await createFixture(flow);
    const run = await prisma.workflowRun.create({
      data: { workflowId: fx.workflow.id, workspaceId: fx.workspace.id, status: "PENDING" },
    });
    assert.deepEqual(await sweepStuckRuns(0), { requeued: 0, failed: 1 });
    assert.equal((await prisma.workflowRun.findUnique({ where: { id: run.id } }))?.status, "FAILED");
    assert.equal(await workflowExecQueue.getWaitingCount(), 0);
  });
});
