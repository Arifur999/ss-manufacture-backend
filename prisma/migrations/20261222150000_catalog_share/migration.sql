-- AlterTable
ALTER TABLE "business_settings" ADD COLUMN     "catalog_token" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "business_settings_catalog_token_key" ON "business_settings"("catalog_token");

