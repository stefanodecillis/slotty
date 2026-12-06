-- AlterTable
ALTER TABLE "brands" ADD COLUMN "custom_domain" TEXT;
ALTER TABLE "brands" ADD COLUMN "custom_domain_verified_at" DATETIME;

-- CreateIndex
CREATE UNIQUE INDEX "brands_custom_domain_key" ON "brands"("custom_domain");
