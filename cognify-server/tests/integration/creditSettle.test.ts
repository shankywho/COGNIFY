import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { creditLedgerService } from "../../src/services/billing/creditLedger.service";
import { resetState, createFixture, closeConnections, node, createRun } from "./helpers";

// Regression: settleRunCredits wrote ledger rows idempotently but always moved
// credit_balance, so a second settle for the same run added the net delta again.
describe("creditLedgerService.settleRunCredits idempotency", () => {
  before(resetState);
  after(closeConnections);

  test("settling the same run twice moves the balance once", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const run = await createRun(fx);

    await creditLedgerService.settleRunCredits(fx.workspace.id, run.id, 100, 7);
    await creditLedgerService.settleRunCredits(fx.workspace.id, run.id, 100, 7);

    const ws = await prisma.workspace.findUnique({ where: { id: fx.workspace.id } });
    assert.equal(ws?.creditBalance, 993);
    assert.equal(await prisma.creditLedger.count({ where: { runId: run.id } }), 3, "reserve, release, commit");
  });
});
