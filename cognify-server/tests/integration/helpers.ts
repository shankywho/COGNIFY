import { prisma } from "../../src/config/db";
import { redis } from "../../src/config/redis";
import { creditLedgerService } from "../../src/services/billing/creditLedger.service";

if (!/cognify_test|_test\b/.test(process.env.DATABASE_URL || "")) {
  throw new Error("Integration tests wipe the database; DATABASE_URL must point at a *_test database.");
}

/** Empties every application table and the test Redis DB. */
export async function resetState() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length > 0) {
    const list = tables.map((t) => `"public"."${t.tablename}"`).join(", ");
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
  await redis.flushdb();
}

export type Definition = { nodes: any[]; edges: any[] };

/** Creates a user, workspace with credits, and a workflow with the given definition. */
export async function createFixture(definition: Definition, credits = 1000) {
  const user = await prisma.user.create({
    data: { email: `it-${Date.now()}-${Math.random()}@test.local`, password_hash: "x", name: "IT" },
  });
  const workspace = await prisma.workspace.create({ data: { name: "IT", user_id: user.id } });
  await creditLedgerService.addCredit(workspace.id, credits, `it-credits-${workspace.id}`);
  const workflow = await prisma.workflow.create({
    data: { name: "IT workflow", isActive: true, definition, workspace_id: workspace.id, user_id: user.id },
  });
  return { user, workspace, workflow };
}

export async function closeConnections() {
  await prisma.$disconnect();
  redis.disconnect();
}

export const node = (id: string, type: string, config: Record<string, any> = {}) => ({
  id,
  type,
  name: id,
  position: { x: 0, y: 0 },
  config,
});

export const edge = (source: string, target: string, extra: Record<string, any> = {}) => ({
  id: `${source}->${target}`,
  source,
  target,
  ...extra,
});

/**
 * Wraps stepExecutor.executeStep to count executions per node and inject
 * failures. Call restore() in afterEach.
 */
export function instrumentSteps() {
  const { stepExecutor } = require("../../src/services/automation/stepExecutor.service");
  const original = stepExecutor.executeStep;
  const calls: Record<string, number> = {};
  const failures: Record<string, (attempt: number) => Error | null> = {};
  const delays: Record<string, number> = {};
  stepExecutor.executeStep = async (node: any, input: string, ...rest: any[]) => {
    calls[node.id] = (calls[node.id] || 0) + 1;
    if (delays[node.id]) await new Promise((r) => setTimeout(r, delays[node.id]));
    const fail = failures[node.id]?.(calls[node.id]);
    if (fail) throw fail;
    return original.call(stepExecutor, node, input, ...rest);
  };
  return {
    calls,
    failWhen(nodeId: string, fn: (attempt: number) => Error | null) {
      failures[nodeId] = fn;
    },
    delay(nodeId: string, ms: number) {
      delays[nodeId] = ms;
    },
    restore() {
      stepExecutor.executeStep = original;
    },
  };
}

/** Creates a PENDING run the way workflowLifecycle.dispatch does, with credits reserved. */
export async function createRun(fx: Awaited<ReturnType<typeof createFixture>>, input: any = { message: "hello" }) {
  const run = await prisma.workflowRun.create({
    data: {
      workflowId: fx.workflow.id,
      workspaceId: fx.workspace.id,
      triggeredById: fx.user.id,
      status: "PENDING",
      trigger: "MANUAL",
      input,
    },
  });
  await creditLedgerService.reserveCredits(fx.workspace.id, run.id, 100, `reserve-${run.id}`);
  return run;
}

export async function stepsOf(runId: string) {
  const rows = await prisma.runStep.findMany({ where: { runId } });
  return Object.fromEntries(rows.map((s) => [s.nodeId, s]));
}

/** Starts the Express app on a random port for HTTP-level tests. */
export async function startApi() {
  const http = await import("node:http");
  const jwt = (await import("jsonwebtoken")).default;
  const { env } = await import("../../src/config/env");
  const app = (await import("../../src/app")).default;
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  const call = async (userId: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${jwt.sign({ userId }, env.JWT_SECRET)}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { call, close: () => new Promise<void>((r) => server.close(() => r())) };
}
