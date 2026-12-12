import { prisma } from "../../config/db";
import { logger } from "../../config/logger";
import { workflowExecQueue } from "../../queues/workflowQueue";
import { positiveIntFromEnv } from "../../config/env";
import { abandonRun, enqueueRun } from "./runQueueing";
import { runExecutor } from "./runExecutor.service";

/**
 * Recovers runs that are PENDING but have no live job (Redis lost it, or the
 * process died between creating the run and enqueueing it). Runs that are only
 * waiting in a long queue still have their job and are left alone.
 */
export async function sweepStuckRuns(olderThanMs = positiveIntFromEnv("STUCK_RUN_MS", 5 * 60_000)) {
  const stale = await prisma.workflowRun.findMany({
    where: { status: "PENDING", createdAt: { lt: new Date(Date.now() - olderThanMs) } },
    orderBy: { createdAt: "asc" },
    take: 100,
    include: { ledgers: { where: { type: "RESERVE" } } },
  });
  const result = { requeued: 0, failed: 0 };
  if (stale.length === 0) return result;

  // Matched on job data, not job id: jobs queued by older releases have other ids.
  const jobs = await workflowExecQueue.getJobs(["waiting", "prioritized", "delayed", "active", "failed"]);
  const jobByRun = new Map(jobs.filter(Boolean).map((job) => [job.data.runId, job]));

  for (const run of stale) {
    const reservedCredits = run.ledgers[0]?.amount;
    const job = jobByRun.get(run.id);
    if (job) {
      if (!(await job.isFailed())) continue;
      await runExecutor.finishFailed(
        { runId: run.id, workflowId: run.workflowId, workspaceId: run.workspaceId },
        reservedCredits ?? 0,
        job.failedReason || "Execution failed permanently"
      );
      result.failed++;
    } else if (reservedCredits === undefined) {
      // Never paid for, so never run it.
      await abandonRun(run.id, "The run was never queued", true);
      result.failed++;
    } else {
      await enqueueRun({
        workflowId: run.workflowId,
        runId: run.id,
        workspaceId: run.workspaceId,
        userId: run.triggeredById || "",
        trigger: run.trigger || "MANUAL",
        inputVariables: (run.input ?? {}) as any,
        reservedCredits,
        traceCarrier: (run.traceContext ?? undefined) as any,
      });
      result.requeued++;
    }
  }
  if (result.requeued || result.failed) {
    logger.warn(`Stuck-run sweep: requeued ${result.requeued}, failed ${result.failed}`);
  }
  return result;
}

/** Sweeps on an interval. Safe on every worker: job ids deduplicate requeues. */
export function startRunSweeper() {
  const timer = setInterval(
    () => void sweepStuckRuns().catch((err) => logger.error(`Stuck-run sweep failed: ${err.message}`)),
    positiveIntFromEnv("RUN_SWEEP_INTERVAL_MS", 60_000)
  );
  timer.unref();
  return () => clearInterval(timer);
}
