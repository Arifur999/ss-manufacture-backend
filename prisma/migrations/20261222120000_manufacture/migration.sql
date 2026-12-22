-- CreateEnum
CREATE TYPE "ProductItemType" AS ENUM ('product', 'raw_material');

-- AlterEnum
ALTER TYPE "BatchSourceType" ADD VALUE 'manufacture';

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "item_type" "ProductItemType" NOT NULL DEFAULT 'product',
ADD COLUMN     "unit" TEXT;

-- CreateTable
CREATE TABLE "manufacture_entries" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "doc_no" TEXT NOT NULL,
    "date" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "product_id" TEXT NOT NULL,
    "product_code" TEXT NOT NULL DEFAULT '',
    "product_name" TEXT NOT NULL,
    "output_qty" INTEGER NOT NULL DEFAULT 1,
    "material_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "extra_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "total_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "unit_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "profit_pct" DECIMAL(7,2) NOT NULL DEFAULT 0,
    "selling_price" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "update_product_price" BOOLEAN NOT NULL DEFAULT true,
    "inventory_batch_id" TEXT,
    "notes" TEXT NOT NULL DEFAULT '',
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "manufacture_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manufacture_materials" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "product_code" TEXT NOT NULL DEFAULT '',
    "product_name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT '',
    "unit" TEXT NOT NULL DEFAULT '',
    "qty" INTEGER NOT NULL DEFAULT 1,
    "unit_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "total_cost" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manufacture_materials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manufacture_cost_layers" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "material_id" TEXT NOT NULL,
    "inventory_batch_id" TEXT,
    "qty" INTEGER NOT NULL DEFAULT 0,
    "dp_price" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "cost_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manufacture_cost_layers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manufacture_charges" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manufacture_charges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "manufacture_entries_inventory_batch_id_key" ON "manufacture_entries"("inventory_batch_id");

-- CreateIndex
CREATE INDEX "manufacture_entries_owner_id_idx" ON "manufacture_entries"("owner_id");

-- CreateIndex
CREATE INDEX "manufacture_entries_owner_id_date_idx" ON "manufacture_entries"("owner_id", "date" DESC);

-- CreateIndex
CREATE INDEX "manufacture_entries_product_id_idx" ON "manufacture_entries"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "manufacture_entries_owner_id_doc_no_key" ON "manufacture_entries"("owner_id", "doc_no");

-- CreateIndex
CREATE INDEX "manufacture_materials_owner_id_idx" ON "manufacture_materials"("owner_id");

-- CreateIndex
CREATE INDEX "manufacture_materials_entry_id_idx" ON "manufacture_materials"("entry_id");

-- CreateIndex
CREATE INDEX "manufacture_materials_product_id_idx" ON "manufacture_materials"("product_id");

-- CreateIndex
CREATE INDEX "manufacture_cost_layers_owner_id_idx" ON "manufacture_cost_layers"("owner_id");

-- CreateIndex
CREATE INDEX "manufacture_cost_layers_material_id_idx" ON "manufacture_cost_layers"("material_id");

-- CreateIndex
CREATE INDEX "manufacture_cost_layers_inventory_batch_id_idx" ON "manufacture_cost_layers"("inventory_batch_id");

-- CreateIndex
CREATE INDEX "manufacture_charges_owner_id_idx" ON "manufacture_charges"("owner_id");

-- CreateIndex
CREATE INDEX "manufacture_charges_entry_id_idx" ON "manufacture_charges"("entry_id");

-- CreateIndex
CREATE INDEX "products_owner_id_item_type_idx" ON "products"("owner_id", "item_type");

-- AddForeignKey
ALTER TABLE "manufacture_entries" ADD CONSTRAINT "manufacture_entries_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_entries" ADD CONSTRAINT "manufacture_entries_inventory_batch_id_fkey" FOREIGN KEY ("inventory_batch_id") REFERENCES "inventory_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_materials" ADD CONSTRAINT "manufacture_materials_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "manufacture_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_materials" ADD CONSTRAINT "manufacture_materials_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_cost_layers" ADD CONSTRAINT "manufacture_cost_layers_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "manufacture_materials"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_cost_layers" ADD CONSTRAINT "manufacture_cost_layers_inventory_batch_id_fkey" FOREIGN KEY ("inventory_batch_id") REFERENCES "inventory_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manufacture_charges" ADD CONSTRAINT "manufacture_charges_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "manufacture_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

