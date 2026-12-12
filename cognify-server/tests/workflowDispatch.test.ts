import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { workflowLifecycleService } from "../src/services/automation/workflowLifecycle.service";
import { creditLedgerService, InsufficientCreditsError } from "../src/services/billing/creditLedger.service";
import { workflowExecQueue } from "../src/queues/workflowQueue";
import { prisma } from "../src/config/db";
import { redis } from "../src/config/redis";

// Regression: dispatch() used to reserve credits with runId "pending" before the
// WorkflowRun row existed, which violates credit_ledgers_run_id_fkey on a real DB.
describe("workflowLifecycleService.dispatch - run row exists before credits are reserved", () => {
  const saved: Record<string, any> = {};
  let calls: string[];
  let runUpdates: any[];

  beforeEach(() => {
    calls = [];
    runUpdates = [];
    saved.wfFind = (prisma.workflow as any).findUnique;
    saved.runCreate = (prisma.workflowRun as any).create;
    saved.runUpdate = (prisma.workflowRun as any).updateMany;
    saved.reserve = creditLedgerService.reserveCredits;
    saved.waiting = workflowExecQueue.getWaitingCount;
    saved.add = workflowExecQueue.add;

    (prisma.workflow as any).findUnique = async () => ({ id: "wf-1", workspace_id: "ws-1" });
    (prisma.workflowRun as any).create = async () => {
      calls.push("run.create");
      return { id: "run-1", status: "PENDING" };
    };
    (prisma.workflowRun as any).updateMany = async (args: any) => {
      runUpdates.push(args);
      return {};
    };
    (workflowExecQueue as any).getWaitingCount = async () => 0;
    (workflowExecQueue as any).add = async () => {
      calls.push("queue.add");
      return {};
    };
  });

  afterEach(() => {
    (prisma.workflow as any).findUnique = saved.wfFind;
    (prisma.workflowRun as any).create = saved.runCreate;
    (prisma.workflowRun as any).updateMany = saved.runUpdate;
    creditLedgerService.reserveCredits = saved.reserve;
    (workflowExecQueue as any).getWaitingCount = saved.waiting;
    (workflowExecQueue as any).add = saved.add;
  });

  after(async () => {
    await workflowExecQueue.close();
    redis.disconnect();
  });

  test("reserves credits against the created run id, then enqueues", async () => {
    let reservedRunId: string | undefined;
    (creditLedgerService as any).reserveCredits = async (_ws: string, runId: string) => {
      calls.push("reserve");
      reservedRunId = runId;
    };

    const result = await workflowLifecycleService.dispatch({ workflowId: "wf-1", userId: "u-1" });

    assert.equal(result.runId, "run-1");
    assert.equal(reservedRunId, "run-1");
    assert.deepEqual(calls, ["run.create", "reserve", "queue.add"]);
  });

  test("marks the run FAILED and does not enqueue when reservation fails", async () => {
    (creditLedgerService as any).reserveCredits = async () => {
      calls.push("reserve");
      throw new InsufficientCreditsError("ws-1", 100, 0);
    };

    await assert.rejects(
      workflowLifecycleService.dispatch({ workflowId: "wf-1", userId: "u-1" }),
      InsufficientCreditsError
    );
    assert.deepEqual(calls, ["run.create", "reserve"]);
    assert.equal(runUpdates.length, 1);
    assert.equal(runUpdates[0].where.id, "run-1");
    assert.equal(runUpdates[0].data.status, "FAILED");
  });
});
