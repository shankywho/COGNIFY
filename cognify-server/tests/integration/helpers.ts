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
