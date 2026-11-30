/**
 * Waits for every run of the benchmark workflow created since --since to
 * finish, then computes throughput and latency from the run timestamps in
 * Postgres and writes them as JSON.
 *
 *   DATABASE_URL=... npx tsx benchmarks/report.ts --since 2026-12-01T10:00:00Z \
 *     --label w1-saturation --out benchmarks/results/w1-saturation.json
 *
 * Definitions (all from workflow_runs):
 *   end-to-end  = completed_at - created_at   (API accepted -> run finished)
 *   queue wait  = started_at   - created_at   (waiting for a worker)
 *   execution   = completed_at - started_at
 *   throughput  = completed runs / (last completed_at - first created_at)
 */
import fs from "node:fs";
import { prisma } from "../cognify-server/src/config/db";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const since = new Date(arg("since") || Date.now() - 3600_000);
const workflowId = arg("workflow", "bench-workflow")!;
const label = arg("label", "run")!;
const out = arg("out");
const timeoutMs = Number(arg("timeout", "600")) * 1000;

function pct(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
const dist = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return { p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s.length ? s[s.length - 1] : null };
};

async function main() {
  const deadline = Date.now() + timeoutMs;
  let pending = Infinity;
  while (Date.now() < deadline) {
    pending = await prisma.workflowRun.count({
      where: { workflowId, createdAt: { gte: since }, status: { in: ["PENDING", "RUNNING", "WAITING"] } },
    });
    if (pending === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const runs = await prisma.workflowRun.findMany({
    where: { workflowId, createdAt: { gte: since } },
    select: { status: true, createdAt: true, startedAt: true, completedAt: true },
  });
  const done = runs.filter((r) => r.status === "COMPLETED" && r.startedAt && r.completedAt);
  const firstCreated = Math.min(...runs.map((r) => r.createdAt.getTime()));
  const lastCompleted = Math.max(...done.map((r) => r.completedAt!.getTime()));
  const windowS = (lastCompleted - firstCreated) / 1000;

  const steps = await prisma.runStep.groupBy({
    by: ["status"],
    where: { run: { workflowId, createdAt: { gte: since } } },
    _count: true,
  });
  const reRun = await prisma.runStep.count({ where: { run: { workflowId, createdAt: { gte: since } }, attempt: { gt: 1 } } });

  const report = {
    label,
    since: since.toISOString(),
    runs: runs.length,
    completed: done.length,
    failed: runs.filter((r) => r.status === "FAILED").length,
    unfinished: pending === Infinity ? null : pending,
    windowSeconds: Number(windowS.toFixed(2)),
    throughputRunsPerSec: done.length && windowS > 0 ? Number((done.length / windowS).toFixed(2)) : null,
    endToEndMs: dist(done.map((r) => r.completedAt!.getTime() - r.createdAt.getTime())),
    queueWaitMs: dist(done.map((r) => r.startedAt!.getTime() - r.createdAt.getTime())),
    executionMs: dist(done.map((r) => r.completedAt!.getTime() - r.startedAt!.getTime())),
    stepsByStatus: Object.fromEntries(steps.map((s) => [s.status, s._count])),
    stepsReRun: reRun,
  };

  const json = JSON.stringify(report, null, 2);
  if (out) fs.writeFileSync(out, json + "\n");
  console.log(json);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
