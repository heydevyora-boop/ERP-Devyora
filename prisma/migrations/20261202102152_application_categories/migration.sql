-- CreateTable
CREATE TABLE "application_categories" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "application_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_application_categories" (
    "productId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,

    CONSTRAINT "product_application_categories_pkey" PRIMARY KEY ("productId","categoryId")
);

-- CreateIndex
CREATE UNIQUE INDEX "application_categories_code_key" ON "application_categories"("code");

-- CreateIndex
CREATE INDEX "product_application_categories_categoryId_idx" ON "product_application_categories"("categoryId");

-- AddForeignKey
ALTER TABLE "product_application_categories" ADD CONSTRAINT "product_application_categories_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_application_categories" ADD CONSTRAINT "product_application_categories_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "application_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
