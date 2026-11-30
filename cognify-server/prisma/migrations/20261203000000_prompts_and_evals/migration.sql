-- CreateEnum
CREATE TYPE "EvalRunStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- DropIndex
DROP INDEX "prompt_versions_workspace_id_version_key";

-- AlterTable
ALTER TABLE "prompt_versions" ADD COLUMN     "model" TEXT NOT NULL DEFAULT 'default',
ADD COLUMN     "prompt_id" TEXT,
ADD COLUMN     "temperature" DOUBLE PRECISION NOT NULL DEFAULT 0.2;

-- AlterTable
ALTER TABLE "run_steps" ADD COLUMN     "cost_usd" DOUBLE PRECISION,
ADD COLUMN     "model" TEXT;

-- CreateTable
CREATE TABLE "prompts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workspace_id" TEXT NOT NULL,

    CONSTRAINT "prompts_pkey" PRIMARY KEY ("id")
);

-- Backfill: existing versions were one history per workspace; keep it as a
-- prompt named "Default prompt" so version numbers stay unique per prompt.
INSERT INTO "prompts" ("id", "name", "workspace_id")
SELECT gen_random_uuid()::text, 'Default prompt', "workspace_id"
FROM "prompt_versions" GROUP BY "workspace_id";

UPDATE "prompt_versions" pv SET "prompt_id" = p."id"
FROM "prompts" p WHERE p."workspace_id" = pv."workspace_id" AND p."name" = 'Default prompt';

ALTER TABLE "prompt_versions" ALTER COLUMN "prompt_id" SET NOT NULL;

-- CreateTable
CREATE TABLE "eval_datasets" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workspace_id" TEXT NOT NULL,

    CONSTRAINT "eval_datasets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval_cases" (
    "id" TEXT NOT NULL,
    "input" TEXT NOT NULL,
    "expected" TEXT,
    "criteria" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dataset_id" TEXT NOT NULL,

    CONSTRAINT "eval_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval_runs" (
    "id" TEXT NOT NULL,
    "scorer" TEXT NOT NULL,
    "status" "EvalRunStatus" NOT NULL DEFAULT 'PENDING',
    "model" TEXT NOT NULL,
    "judge_model" TEXT,
    "mean_score" DOUBLE PRECISION,
    "pass_rate" DOUBLE PRECISION,
    "scored_cases" INTEGER NOT NULL DEFAULT 0,
    "total_cases" INTEGER NOT NULL DEFAULT 0,
    "p50_latency_ms" INTEGER,
    "p95_latency_ms" INTEGER,
    "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
    "completion_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "judge_cost_usd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "usage_estimated" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "workspace_id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "prompt_version_id" TEXT NOT NULL,

    CONSTRAINT "eval_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval_results" (
    "id" TEXT NOT NULL,
    "output" TEXT,
    "score" DOUBLE PRECISION,
    "passed" BOOLEAN,
    "latency_ms" INTEGER,
    "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
    "completion_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "judge_reasoning" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "eval_run_id" TEXT NOT NULL,
    "case_id" TEXT NOT NULL,

    CONSTRAINT "eval_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "prompts_workspace_id_name_key" ON "prompts"("workspace_id", "name");

-- CreateIndex
CREATE INDEX "eval_datasets_workspace_id_idx" ON "eval_datasets"("workspace_id");

-- CreateIndex
CREATE INDEX "eval_cases_dataset_id_idx" ON "eval_cases"("dataset_id");

-- CreateIndex
CREATE INDEX "eval_runs_workspace_id_created_at_idx" ON "eval_runs"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "eval_runs_prompt_version_id_idx" ON "eval_runs"("prompt_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "eval_results_eval_run_id_case_id_key" ON "eval_results"("eval_run_id", "case_id");

-- CreateIndex
CREATE INDEX "prompt_versions_workspace_id_idx" ON "prompt_versions"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "prompt_versions_prompt_id_version_key" ON "prompt_versions"("prompt_id", "version");

-- AddForeignKey
ALTER TABLE "prompts" ADD CONSTRAINT "prompts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prompt_versions" ADD CONSTRAINT "prompt_versions_prompt_id_fkey" FOREIGN KEY ("prompt_id") REFERENCES "prompts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_datasets" ADD CONSTRAINT "eval_datasets_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "eval_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "eval_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_prompt_version_id_fkey" FOREIGN KEY ("prompt_version_id") REFERENCES "prompt_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_eval_run_id_fkey" FOREIGN KEY ("eval_run_id") REFERENCES "eval_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "eval_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

