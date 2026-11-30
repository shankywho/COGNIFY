-- Cases where the model gave no answer after retries (not scored).
ALTER TABLE "eval_runs" ADD COLUMN "errored_cases" INTEGER NOT NULL DEFAULT 0;
