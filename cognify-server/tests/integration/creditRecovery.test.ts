import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { creditLedgerService } from "../../src/services/billing/creditLedger.service";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun } from "./helpers";

// Regression: finishCompleted/finishFailed move the run to its final status
// before writing the ledger. If that write failed, the BullMQ retry saw a
// finished run and returned, so the 100-credit reservation was never released.
describe("credits are reconciled when a finished run is executed again", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());
  after(closeConnections);

  const flow = {
    nodes: [node("t", "trigger"), node("a", "transform", { template: "A" })],
    edges: [edge("t", "a")],
  };
  const balance = async (ws: string) => (await prisma.workspace.findUnique({ where: { id: ws } }))!.creditBalance;

  for (const outcome of ["COMPLETED", "FAILED"] as const) {
    test(`${outcome}: a ledger write that failed after the status change is redone on retry`, async () => {
      const fx = await createFixture(flow);
      const run = await createRun(fx);
      if (outcome === "FAILED") probe.failWhen("a", () => new Error("boom"));
      const method = outcome === "COMPLETED" ? "settleRunCredits" : "refundReservation";
      const original = (creditLedgerService as any)[method];
      (creditLedgerService as any)[method] = async () => {
        throw new Error("db connection lost");
      };
      try {
        await assert.rejects(runExecutor.execute({ runId: run.id }), /db connection lost/);
      } finally {
        (creditLedgerService as any)[method] = original;
      }
      assert.equal((await prisma.workflowRun.findUnique({ where: { id: run.id } }))?.status, outcome);
      assert.equal(await balance(fx.workspace.id), 900, "reservation still held");

      assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: outcome });
      assert.equal(await balance(fx.workspace.id), outcome === "COMPLETED" ? 999 : 1000);
      await runExecutor.execute({ runId: run.id });
      assert.equal(await balance(fx.workspace.id), outcome === "COMPLETED" ? 999 : 1000, "idempotent");
    });
  }
});
