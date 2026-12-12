-- AlterEnum
ALTER TYPE "ImportSourceType" ADD VALUE 'GOOGLE_DRIVE';
ALTER TYPE "ImportSourceType" ADD VALUE 'GOOGLE_SHEETS_DRIVE';

-- AlterTable
ALTER TABLE "brands" ADD COLUMN "driveFolderId" TEXT;
CREATE UNIQUE INDEX "brands_driveFolderId_key" ON "brands"("driveFolderId");

-- AlterTable
ALTER TABLE "collections" ADD COLUMN "driveFolderId" TEXT;
CREATE UNIQUE INDEX "collections_driveFolderId_key" ON "collections"("driveFolderId");
