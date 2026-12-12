import { positiveIntFromEnv } from "../../config/env";
import { Worker, Job } from "bullmq";
import { redis } from "../../config/redis";
import { logger } from "../../config/logger";
import { runExecutor } from "../../services/automation/runExecutor.service";
import { WORKFLOW_EXEC_QUEUE_NAME, WorkflowJobData } from "../workflowQueue";
import { registerWorker } from "../workerRegistry";
import { handleWorkflowTerminalFailure } from "../workflowDlq";
import { requestContextStorage } from "../../middleware/requestContext";
import { withSpan, extractTraceContext } from "../../config/tracing";

/**
 * Thin BullMQ adapter: all run state is in Postgres, so a retried or stalled
 * job (e.g. after a worker crash) just calls the executor again and it resumes
 * from the last finished step.
 */
const worker = new Worker<WorkflowJobData>(
  WORKFLOW_EXEC_QUEUE_NAME,
  async (job: Job<WorkflowJobData>) => {
    const { runId, userId, workspaceId, requestId, reservedCredits, traceCarrier } = job.data;
    return requestContextStorage.run(
      { requestId: requestId || `job-${job.id}`, workspaceId, userId },
      () =>
        withSpan(
          "workflow.run",
          { "cognify.run_id": runId, "cognify.workspace_id": workspaceId, "cognify.job_attempt": job.attemptsMade + 1 },
          async (span) => {
            const result = await runExecutor.execute({ runId, reservedCredits });
            span.setAttribute("cognify.run_status", result.status);
            return result;
          },
          extractTraceContext(traceCarrier)
        )
    );
  },
  {
    connection: redis,
    // Runs spend most of their time waiting on the LLM; see "Worker slots" in docs/BENCHMARKS.md.
    concurrency: positiveIntFromEnv("WORKFLOW_WORKER_CONCURRENCY", 20),
    // How fast a crashed worker's job is detected and handed to another worker.
    lockDuration: Number(process.env.WORKFLOW_LOCK_MS || 30000),
    stalledInterval: Number(process.env.WORKFLOW_STALLED_INTERVAL_MS || 30000),
  }
);

registerWorker(worker);

worker.on("completed", (job, result) => {
  logger.info(`Job ${job.id} for run ${job.data?.runId} finished: ${result?.status}`);
});

worker.on("failed", async (job, err) => {
  logger.error(`Job ${job?.id} failed with error: ${err.message}`);
  if (job && job.attemptsMade >= (job.opts?.attempts || 3)) {
    await handleWorkflowTerminalFailure(job, err);
  }
});

export default worker;
