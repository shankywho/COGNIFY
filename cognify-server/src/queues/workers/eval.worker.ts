import { Worker, Job } from "bullmq";
import { redis } from "../../config/redis";
import { logger } from "../../config/logger";
import { EVAL_QUEUE_NAME, EvalJobData } from "../evalQueue";
import { registerWorker } from "../workerRegistry";
import { evalRunner } from "../../services/evals/evalRunner.service";

const worker = new Worker<EvalJobData>(
  EVAL_QUEUE_NAME,
  async (job: Job<EvalJobData>) => evalRunner.execute(job.data.evalRunId),
  { connection: redis, concurrency: Number(process.env.EVAL_WORKER_CONCURRENCY || 2) }
);

registerWorker(worker);

worker.on("failed", async (job, err) => {
  logger.error(`Eval job ${job?.id} failed: ${err.message}`);
  if (job && job.attemptsMade >= (job.opts?.attempts || 3)) {
    await evalRunner.fail(job.data.evalRunId, err.message);
  }
});

export default worker;
