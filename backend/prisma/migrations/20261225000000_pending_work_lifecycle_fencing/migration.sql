-- Extend the pending outbox lifecycle and add durable row-claim fencing fields.
ALTER TYPE "PendingConversationStatus" ADD VALUE IF NOT EXISTS 'processing';
ALTER TYPE "PendingConversationStatus" ADD VALUE IF NOT EXISTS 'retry_wait';
ALTER TYPE "PendingConversationStatus" ADD VALUE IF NOT EXISTS 'retired';
ALTER TYPE "PendingConversationStatus" ADD VALUE IF NOT EXISTS 'dead_letter';

ALTER TABLE "pending_conversations"
ADD COLUMN "claim_token" UUID,
ADD COLUMN "claim_lease_expires_at" TIMESTAMP(3),
ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "next_attempt_at" TIMESTAMP(3),
ADD COLUMN "retirement_reason" TEXT,
ADD COLUMN "completed_at" TIMESTAMP(3),
ADD COLUMN "retired_at" TIMESTAMP(3);

CREATE INDEX "pending_conversations_tenant_id_status_next_attempt_at_idx"
ON "pending_conversations"("tenant_id", "status", "next_attempt_at");

CREATE INDEX "pending_conversations_tenant_id_status_claim_lease_expires_at_idx"
ON "pending_conversations"("tenant_id", "status", "claim_lease_expires_at");

CREATE INDEX "pending_conversations_tenant_id_claim_token_idx"
ON "pending_conversations"("tenant_id", "claim_token");

CREATE UNIQUE INDEX "pending_conversations_claim_token_key"
ON "pending_conversations"("claim_token");
