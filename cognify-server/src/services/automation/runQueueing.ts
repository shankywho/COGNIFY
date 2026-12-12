import { prisma } from "../../config/db";
import { logger } from "../../config/logger";
import { workflowExecQueue, WorkflowJobData } from "../../queues/workflowQueue";
import { creditLedgerService, InsufficientCreditsError } from "../billing/creditLedger.service";
import { ServiceUnavailableError, withRedisTimeout } from "../../utils/unavailable";

/** The job id is the run id, so enqueueing the same run twice creates one job. */
export function enqueueRun(data: WorkflowJobData) {
  // A job added late, after the run was abandoned, is skipped by the executor.
  return withRedisTimeout(workflowExecQueue.add("run-workflow", data, { jobId: data.runId }));
}

/**
 * Marks a run that never reached the queue as FAILED. `releaseKey` frees the
 * idempotency key so that the client's retry starts a new run.
 */
export async function abandonRun(runId: string, error: string, releaseKey: boolean) {
  await prisma.workflowRun.updateMany({
    where: { id: runId, status: "PENDING" },
    data: { status: "FAILED", error, completedAt: new Date(), ...(releaseKey ? { idempotencyKey: null } : {}) },
  });
}

/**
 * Reserves credits for a PENDING run and enqueues it. On failure the run is not
 * left PENDING with credits held. If cleaning up fails too (database still
 * unavailable), the stuck-run sweeper picks the run up later.
 */
export async function reserveAndEnqueue(data: WorkflowJobData & { reservedCredits: number }, reserveRef: string) {
  const { runId, workspaceId, reservedCredits } = data;
  const cleanUp = (step: () => Promise<unknown>) =>
    step().catch((err: any) => logger.error(`Could not clean up run ${runId}: ${err.message}`));

  try {
    await creditLedgerService.reserveCredits(workspaceId, runId, reservedCredits, reserveRef);
  } catch (err: any) {
    await cleanUp(() => abandonRun(runId, err.message, !(err instanceof InsufficientCreditsError)));
    throw err;
  }

  try {
    await enqueueRun(data);
  } catch (err: any) {
    logger.error(`Failed to enqueue run ${runId}: ${err.message}`);
    await cleanUp(async () => {
      await creditLedgerService.refundReservation(workspaceId, runId, reservedCredits);
      await abandonRun(runId, "Could not enqueue the run", true);
    });
    throw new ServiceUnavailableError("The run could not be queued");
  }
}
