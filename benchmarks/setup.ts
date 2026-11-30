/**
 * Creates (or reuses) the benchmark user, workspace and workflow, tops up
 * credits, and prints { token, workflowId } as JSON.
 * Run from the repo root:  DATABASE_URL=... JWT_SECRET=... npx tsx benchmarks/setup.ts
 */
import jwt from "jsonwebtoken";
import { prisma } from "../cognify-server/src/config/db";

const USER_ID = "bench-user";
const WORKSPACE_ID = "bench-workspace";
const WORKFLOW_ID = "bench-workflow";
const SINK_URL = process.env.SINK_URL || "http://sink:8099/hook";

// trigger -> classify (LLM) -> condition -> notify (HTTP side effect) -> draft (LLM)
const definition = {
  nodes: [
    { id: "trigger", type: "triggerNode", name: "Ticket", position: { x: 0, y: 0 }, data: { triggerType: "MANUAL" } },
    { id: "classify", type: "aiNode", name: "Classify", position: { x: 0, y: 120 }, data: { agentType: "general", prompt: "Classify this ticket: {{input}}" } },
    { id: "route", type: "conditionNode", name: "Has text?", position: { x: 0, y: 240 }, data: { operator: "exists" } },
    { id: "notify", type: "http", name: "Notify", position: { x: 0, y: 360 }, data: { url: SINK_URL, method: "POST", body: "{\"ticket\":\"{{input}}\"}" } },
    { id: "draft", type: "aiNode", name: "Draft reply", position: { x: 0, y: 480 }, data: { agentType: "general", prompt: "Draft a short reply to: {{input}}" } },
  ],
  edges: [
    { id: "e1", source: "trigger", target: "classify" },
    { id: "e2", source: "classify", target: "route" },
    { id: "e3", source: "route", target: "notify", sourceHandle: "true" },
    { id: "e4", source: "notify", target: "draft" },
  ],
};

async function main() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is required");

  await prisma.user.upsert({
    where: { id: USER_ID },
    create: { id: USER_ID, email: "bench@cognify.local", password_hash: "!", name: "Benchmark" },
    update: {},
  });
  await prisma.workspace.upsert({
    where: { id: WORKSPACE_ID },
    create: { id: WORKSPACE_ID, name: "Benchmark", user_id: USER_ID, creditBalance: 100_000_000 },
    // Plenty of credits so the ledger never rejects a run during a benchmark.
    update: { creditBalance: 100_000_000 },
  });
  await prisma.workflow.upsert({
    where: { id: WORKFLOW_ID },
    create: { id: WORKFLOW_ID, name: "Benchmark: classify, notify, draft", isActive: true, definition, workspace_id: WORKSPACE_ID, user_id: USER_ID },
    update: { definition },
  });

  const token = jwt.sign({ userId: USER_ID }, secret, { expiresIn: "12h" });
  console.log(JSON.stringify({ token, workflowId: WORKFLOW_ID }));
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
