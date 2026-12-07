-- CreateEnum
CREATE TYPE "ImportTriggerType" AS ENUM ('MANUAL', 'SCHEDULED');

-- CreateEnum
CREATE TYPE "ImportExecutionStatus" AS ENUM ('RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'ABORTED_FOR_SAFETY', 'FAILED');

-- AlterTable
ALTER TABLE "import_batches" ADD COLUMN     "triggerType" "ImportTriggerType" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "import_executions" (
    "id" UUID NOT NULL,
    "triggerType" "ImportTriggerType" NOT NULL,
    "isFullReconciliation" BOOLEAN NOT NULL DEFAULT false,
    "status" "ImportExecutionStatus" NOT NULL DEFAULT 'RUNNING',
    "driveBatchId" UUID,
    "sheetsBatchId" UUID,
    "summary" JSONB,
    "abortedForSafety" BOOLEAN NOT NULL DEFAULT false,
    "abortReason" TEXT,
    "errorDetails" JSONB,
    "startedById" UUID,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "import_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_scheduler_config" (
    "id" UUID NOT NULL,
    "singleton" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "intervalMinutes" INTEGER NOT NULL DEFAULT 30,
    "fullReconciliationIntervalHours" INTEGER NOT NULL DEFAULT 24,
    "maxArchivePercent" INTEGER NOT NULL DEFAULT 40,
    "nextRunAt" TIMESTAMP(3),
    "nextFullReconciliationAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastFailureAt" TIMESTAMP(3),
    "lastFailureReason" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "lockedBy" TEXT,
    "updatedById" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "import_scheduler_config_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "import_executions_startedAt_idx" ON "import_executions"("startedAt");

-- CreateIndex
CREATE INDEX "import_executions_status_idx" ON "import_executions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "import_scheduler_config_singleton_key" ON "import_scheduler_config"("singleton");

-- AddForeignKey
ALTER TABLE "import_executions" ADD CONSTRAINT "import_executions_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_executions" ADD CONSTRAINT "import_executions_driveBatchId_fkey" FOREIGN KEY ("driveBatchId") REFERENCES "import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_executions" ADD CONSTRAINT "import_executions_sheetsBatchId_fkey" FOREIGN KEY ("sheetsBatchId") REFERENCES "import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_scheduler_config" ADD CONSTRAINT "import_scheduler_config_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
