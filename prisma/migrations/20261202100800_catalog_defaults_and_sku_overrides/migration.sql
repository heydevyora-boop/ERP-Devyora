-- AlterTable
ALTER TABLE "brands" ADD COLUMN     "displayName" TEXT;

-- AlterTable
ALTER TABLE "collections" ADD COLUMN     "defaultMrp" DECIMAL(14,2),
ADD COLUMN     "defaultSellingPrice" DECIMAL(14,2),
ADD COLUMN     "defaultSize" TEXT,
ADD COLUMN     "defaultThicknessMm" DECIMAL(6,2),
ADD COLUMN     "displayName" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "mrpOverride" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sellingPriceOverride" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sizeOverride" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "thicknessOverride" BOOLEAN NOT NULL DEFAULT true;
