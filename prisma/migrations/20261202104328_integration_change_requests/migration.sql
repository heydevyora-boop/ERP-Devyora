-- CreateEnum
CREATE TYPE "ChangeRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "integration_events" ADD COLUMN     "correlationId" TEXT;

-- CreateTable
CREATE TABLE "change_requests" (
    "id" UUID NOT NULL,
    "sourceSystem" TEXT NOT NULL,
    "requestedByExternalUser" TEXT,
    "correlationId" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "requestedValue" TEXT NOT NULL,
    "previousValue" TEXT,
    "reason" TEXT,
    "status" "ChangeRequestStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "change_requests_productId_idx" ON "change_requests"("productId");

-- CreateIndex
CREATE INDEX "change_requests_status_idx" ON "change_requests"("status");

-- CreateIndex
CREATE UNIQUE INDEX "change_requests_sourceSystem_correlationId_key" ON "change_requests"("sourceSystem", "correlationId");

-- CreateIndex
CREATE INDEX "integration_events_correlationId_idx" ON "integration_events"("correlationId");

-- AddForeignKey
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
