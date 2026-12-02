import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { authService, SIGNUP_CREDITS, GUEST_CREDITS, GUEST_EMAIL_DOMAIN } from "../src/services/auth/auth.service";
import { creditLedgerService } from "../src/services/billing/creditLedger.service";
import { prisma } from "../src/config/db";
import { redis } from "../src/config/redis";
import { env } from "../src/config/env";

// Regression: register() created a workspace with credit_balance 0 and no CREDIT
// ledger row, so every new user's first workflow run failed with 402.
describe("account provisioning grants starter credits", () => {
  const saved: Record<string, any> = {};
  let credits: { workspaceId: string; amount: number; ref: string }[];
  let workflows: any[];

  beforeEach(() => {
    credits = [];
    workflows = [];
    saved.userFind = (prisma.user as any).findUnique;
    saved.userCreate = (prisma.user as any).create;
    saved.wsCreate = (prisma.workspace as any).create;
    saved.subCreate = (prisma.subscription as any).create;
    saved.wfCreate = (prisma.workflow as any).create;
    saved.addCredit = creditLedgerService.addCredit;

    (prisma.user as any).findUnique = async () => null;
    (prisma.user as any).create = async ({ data }: any) => ({ id: "user-1", ...data });
    (prisma.workspace as any).create = async () => ({ id: "ws-1" });
    (prisma.subscription as any).create = async () => ({});
    (prisma.workflow as any).create = async ({ data }: any) => {
      workflows.push(data);
      return { id: `wf-${workflows.length}` };
    };
    (creditLedgerService as any).addCredit = async (workspaceId: string, amount: number, ref: string) => {
      credits.push({ workspaceId, amount, ref });
      return {};
    };
  });

  afterEach(() => {
    (prisma.user as any).findUnique = saved.userFind;
    (prisma.user as any).create = saved.userCreate;
    (prisma.workspace as any).create = saved.wsCreate;
    (prisma.subscription as any).create = saved.subCreate;
    (prisma.workflow as any).create = saved.wfCreate;
    (creditLedgerService as any).addCredit = saved.addCredit;
  });

  after(async () => {
    await prisma.$disconnect();
    redis.disconnect();
  });

  test("register credits the new workspace with an idempotent reference", async () => {
    await authService.register({ email: "a@b.co", password: "secret1" });
    assert.deepEqual(credits, [{ workspaceId: "ws-1", amount: SIGNUP_CREDITS, ref: "signup-credits-ws-1" }]);
    assert.ok(SIGNUP_CREDITS >= 100, "must cover at least one run reservation");
  });

  test("createGuest makes a capped account with three sample workflows and a 24h token", async () => {
    const result = await authService.createGuest();
    assert.ok(result.user.email.endsWith(`@${GUEST_EMAIL_DOMAIN}`));
    assert.deepEqual(credits, [{ workspaceId: "ws-1", amount: GUEST_CREDITS, ref: "signup-credits-ws-1" }]);
    assert.equal(workflows.length, 3);
    assert.ok(workflows.every((w) => w.workspace_id === "ws-1"));
    assert.match(workflows[2].name, /^1\. /, "first sample is created last, so it lists first");
    assert.equal(result.workflowId, "wf-3");

    const payload = jwt.verify(result.token, env.JWT_SECRET) as any;
    assert.equal(payload.userId, "user-1");
    assert.equal(payload.exp - payload.iat, 24 * 60 * 60);
  });
});
