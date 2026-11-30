import { Queue } from "bullmq";
import { redis } from "../config/redis";

export interface EvalJobData {
  evalRunId: string;
}

export const EVAL_QUEUE_NAME = "eval-run";

/** Eval runs: separate from workflow-exec so a large eval cannot delay workflow runs. */
export const evalQueue = new Queue<EvalJobData>(EVAL_QUEUE_NAME, {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { count: 200, age: 3600 },
    removeOnFail: { count: 500, age: 86400 },
  },
});
