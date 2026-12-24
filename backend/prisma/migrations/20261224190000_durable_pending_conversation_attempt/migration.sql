-- CreateEnum
CREATE TYPE "PendingConversationStatus" AS ENUM ('pending', 'completed');

-- AlterTable
ALTER TABLE "conversations"
ADD COLUMN "ndr_id" TEXT,
ADD COLUMN "attempt_no" INTEGER;

-- CreateTable
CREATE TABLE "pending_conversations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "ndr_id" TEXT NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "status" "PendingConversationStatus" NOT NULL DEFAULT 'pending',
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pending_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "conversations_tenant_id_shipment_id_attempt_no_idx"
ON "conversations"("tenant_id", "shipment_id", "attempt_no");

-- Custom SQL: At most one conversation per (tenant_id, shipment_id, ndr_id, attempt_no) when NDR identity is present.
CREATE UNIQUE INDEX "conversations_one_per_tenant_shipment_ndr_attempt_idx"
ON "conversations"("tenant_id", "shipment_id", "ndr_id", "attempt_no")
WHERE "ndr_id" IS NOT NULL AND "attempt_no" IS NOT NULL;

-- CreateIndex
CREATE INDEX "pending_conversations_tenant_id_status_idx"
ON "pending_conversations"("tenant_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "pending_conversations_tenant_id_shipment_id_ndr_id_attempt_no_key"
ON "pending_conversations"("tenant_id", "shipment_id", "ndr_id", "attempt_no");

-- AddForeignKey
ALTER TABLE "pending_conversations"
ADD CONSTRAINT "pending_conversations_tenant_id_fkey"
FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pending_conversations"
ADD CONSTRAINT "pending_conversations_tenant_id_shipment_id_fkey"
FOREIGN KEY ("tenant_id", "shipment_id") REFERENCES "shipments"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
