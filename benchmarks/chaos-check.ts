/**
 * Verifies a chaos run (see chaos.sh). Inputs:
 *   --since     ISO time the load started
 *   --inflight  file with "runId,nodeId" lines: steps RUNNING right after the kill
 *   --sink      JSON from the HTTP sink's /stats
 *   --out       where to write the JSON verdict
 *
 * Checks:
 *   1. every run reached COMPLETED
 *   2. every re-executed step (attempt > 1) was in flight when the worker died;
 *      a re-executed step that had already finished would be a duplicate execution
 *   3. HTTP side effects delivered more than once are at most the in-flight HTTP steps
 *   4. each completed run was charged exactly once (one COMMIT ledger row)
 */
import fs from "node:fs";
import { prisma } from "../cognify-server/src/config/db";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) throw new Error(`--${name} is required`);
  return process.argv[i + 1];
};

async function main() {
  const since = new Date(arg("since"));
  const inflight = new Set(
    fs.readFileSync(arg("inflight"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.replace("|", ","))
  );
  const sink = JSON.parse(fs.readFileSync(arg("sink"), "utf8"));
  const where = { workflowId: "bench-workflow", createdAt: { gte: since } };

  const runs = await prisma.workflowRun.groupBy({ by: ["status"], where, _count: true });
  const byStatus = Object.fromEntries(runs.map((r) => [r.status, r._count]));
  const total = runs.reduce((a, r) => a + r._count, 0);

  const reExecuted = await prisma.runStep.findMany({
    where: { run: where, attempt: { gt: 1 } },
    select: { runId: true, nodeId: true, nodeType: true, attempt: true, status: true },
  });
  const notInFlight = reExecuted.filter((s) => !inflight.has(`${s.runId},${s.nodeId}`));
  const inflightHttp = [...inflight].filter((k) => k.endsWith(",notify")).length;

  const commits = await prisma.creditLedger.groupBy({
    by: ["runId"],
    where: { type: "COMMIT", run: where },
    _count: true,
  });
  const chargedMoreThanOnce = commits.filter((c) => c._count > 1).length;

  const checks = {
    allRunsCompleted: byStatus.COMPLETED === total,
    noFinishedStepReExecuted: notInFlight.length === 0,
    duplicateHttpDeliveriesOnlyForInFlightSteps: sink.keysDeliveredMoreThanOnce <= inflightHttp,
    eachRunChargedOnce: chargedMoreThanOnce === 0 && commits.length === (byStatus.COMPLETED ?? 0),
  };

  const verdict = {
    since: since.toISOString(),
    runs: total,
    runsByStatus: byStatus,
    stepsInFlightAtKill: inflight.size,
    stepsReExecuted: reExecuted.length,
    reExecutedStepsThatWereNotInFlight: notInFlight,
    httpStepsInFlightAtKill: inflightHttp,
    sink,
    runsChargedMoreThanOnce: chargedMoreThanOnce,
    checks,
    passed: Object.values(checks).every(Boolean),
  };
  const json = JSON.stringify(verdict, null, 2);
  fs.writeFileSync(arg("out"), json + "\n");
  console.log(json);
  await prisma.$disconnect();
  if (!verdict.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(2);
});
