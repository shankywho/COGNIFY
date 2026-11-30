-- AlterEnum
ALTER TYPE "RunStepStatus" ADD VALUE 'CACHED';
ALTER TYPE "RunStepStatus" ADD VALUE 'WAITING_APPROVAL';
ALTER TYPE "RunStepStatus" ADD VALUE 'CANCELLED';

-- AlterEnum
ALTER TYPE "WorkflowRunStatus" ADD VALUE 'WAITING';

-- DropIndex
DROP INDEX "run_steps_run_id_node_id_idx";

-- AlterTable
ALTER TABLE "workflow_runs" ADD COLUMN "input" JSONB;

-- AlterTable
ALTER TABLE "run_steps" ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "output_text" TEXT;

-- CreateTable
CREATE TABLE "side_effects" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "node_id" TEXT NOT NULL,
    "result" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "side_effects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "side_effects_key_key" ON "side_effects"("key");

-- CreateIndex
CREATE UNIQUE INDEX "run_steps_idempotency_key_key" ON "run_steps"("idempotency_key");

-- One step row per (run, node): keep the newest row if older data has duplicates.
DELETE FROM "run_steps" a USING "run_steps" b
WHERE a."run_id" = b."run_id" AND a."node_id" = b."node_id"
  AND (a."created_at", a."id") < (b."created_at", b."id");

-- CreateIndex
CREATE UNIQUE INDEX "run_steps_run_id_node_id_key" ON "run_steps"("run_id", "node_id");

-- AddForeignKey
ALTER TABLE "side_effects" ADD CONSTRAINT "side_effects_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

