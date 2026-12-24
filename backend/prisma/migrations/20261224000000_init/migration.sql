-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "TenantSource" AS ENUM ('ops', 'eval');

-- CreateEnum
CREATE TYPE "SupportedLanguage" AS ENUM ('en', 'hi', 'hinglish', 'ta');

-- CreateEnum
CREATE TYPE "ConversationState" AS ENUM ('NDR_RECEIVED', 'CONTACTED', 'WAITING_CUSTOMER', 'REMINDER_SENT', 'COLLECTING_DETAILS', 'AWAITING_CONFIRMATION', 'WRITEBACK_PENDING', 'RESOLVED', 'OPTED_OUT', 'CLOSED_POLITELY', 'HUMAN_TAKEOVER', 'HANDED_TO_OPS');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('outbound', 'inbound');

-- CreateEnum
CREATE TYPE "SenderType" AS ENUM ('bot', 'customer', 'operator', 'system');

-- CreateEnum
CREATE TYPE "OutcomeType" AS ENUM ('reattempt', 'address_update', 'prepaid', 'rto', 'opt_out', 'no_reply', 'close_politely', 'no_promise');

-- CreateEnum
CREATE TYPE "WritebackStatus" AS ENUM ('pending', 'confirmed', 'failed', 'unknown');

-- CreateEnum
CREATE TYPE "EventSource" AS ENUM ('tms_poll', 'webhook', 'orchestrator', 'writeback', 'operator');

-- CreateEnum
CREATE TYPE "PollStatus" AS ENUM ('idle', 'running', 'backoff');

-- CreateTable
CREATE TABLE "tenants" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "api_key_hmac" TEXT NOT NULL,
    "source" "TenantSource" NOT NULL DEFAULT 'ops',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "awb" TEXT NOT NULL,
    "ndr_id" TEXT,
    "brand" TEXT NOT NULL,
    "reason_code" TEXT NOT NULL,
    "courier_remark" TEXT,
    "attempt_no" INTEGER NOT NULL DEFAULT 1,
    "attempted_at" TIMESTAMP(3) NOT NULL,
    "payment_mode" TEXT NOT NULL,
    "cod_amount" INTEGER NOT NULL DEFAULT 0,
    "tms_status" TEXT NOT NULL,
    "customer_name" TEXT,
    "customer_phone_enc" TEXT,
    "customer_phone_hmac" TEXT,
    "address_enc" TEXT,
    "city" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "preferred_language" TEXT,
    "opted_out" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shipments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "state" "ConversationState" NOT NULL DEFAULT 'NDR_RECEIVED',
    "language" "SupportedLanguage",
    "pending_action" JSONB,
    "reminder_sent_at" TIMESTAMP(3),
    "human_takeover_at" TIMESTAMP(3),
    "taken_over_by" TEXT,
    "processing_token" UUID,
    "processing_claimed_at" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "inbound_message_id" TEXT,
    "direction" "MessageDirection" NOT NULL,
    "sender_type" "SenderType" NOT NULL,
    "redacted_text" TEXT NOT NULL,
    "language" "SupportedLanguage",
    "llm_tokens_in" INTEGER,
    "llm_tokens_out" INTEGER,
    "llm_cost_inr" DECIMAL(10,4),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outcomes" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "outcome_type" "OutcomeType" NOT NULL,
    "payload" JSONB NOT NULL,
    "validation_status" TEXT NOT NULL,
    "confirmed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outcomes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "writeback_operations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "outcome_id" UUID NOT NULL,
    "operation_type" TEXT NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "request_fingerprint" TEXT NOT NULL,
    "status" "WritebackStatus" NOT NULL DEFAULT 'pending',
    "external_ref" JSONB,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_error_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "writeback_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipment_events" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "source" "EventSource" NOT NULL,
    "description" TEXT NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "opt_outs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "phone_hmac" TEXT NOT NULL,
    "shipment_id" UUID,
    "conversation_id" UUID,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "opt_outs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brand_configs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "brand" TEXT NOT NULL,
    "allowed_actions" TEXT[],
    "allowed_languages" TEXT[],
    "tone" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brand_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "poll_checkpoints" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "status" "PollStatus" NOT NULL DEFAULT 'idle',
    "last_completed_page" INTEGER NOT NULL DEFAULT 0,
    "watermark_attempted_at" TIMESTAMP(3),
    "next_allowed_at" TIMESTAMP(3),
    "last_error_code" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "poll_checkpoints_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tenants_api_key_hmac_key" ON "tenants"("api_key_hmac");

-- CreateIndex
CREATE INDEX "shipments_tenant_id_reason_code_idx" ON "shipments"("tenant_id", "reason_code");

-- CreateIndex
CREATE INDEX "shipments_tenant_id_tms_status_idx" ON "shipments"("tenant_id", "tms_status");

-- CreateIndex
CREATE INDEX "shipments_tenant_id_brand_idx" ON "shipments"("tenant_id", "brand");

-- CreateIndex
CREATE INDEX "shipments_tenant_id_customer_phone_hmac_idx" ON "shipments"("tenant_id", "customer_phone_hmac");

-- CreateIndex
CREATE UNIQUE INDEX "shipments_tenant_id_id_key" ON "shipments"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "shipments_tenant_id_awb_key" ON "shipments"("tenant_id", "awb");

-- CreateIndex
CREATE UNIQUE INDEX "shipments_tenant_id_ndr_id_key" ON "shipments"("tenant_id", "ndr_id");

-- CreateIndex
CREATE INDEX "conversations_tenant_id_shipment_id_idx" ON "conversations"("tenant_id", "shipment_id");

-- CreateIndex
CREATE INDEX "conversations_tenant_id_state_idx" ON "conversations"("tenant_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_tenant_id_id_key" ON "conversations"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "messages_tenant_id_conversation_id_idx" ON "messages"("tenant_id", "conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_conversation_id_seq_key" ON "messages"("conversation_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "messages_conversation_id_inbound_message_id_key" ON "messages"("conversation_id", "inbound_message_id");

-- CreateIndex
CREATE INDEX "outcomes_tenant_id_conversation_id_idx" ON "outcomes"("tenant_id", "conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "outcomes_tenant_id_id_key" ON "outcomes"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "writeback_operations_tenant_id_shipment_id_status_idx" ON "writeback_operations"("tenant_id", "shipment_id", "status");

-- CreateIndex
CREATE INDEX "writeback_operations_tenant_id_outcome_id_idx" ON "writeback_operations"("tenant_id", "outcome_id");

-- CreateIndex
CREATE UNIQUE INDEX "writeback_operations_tenant_id_idempotency_key_key" ON "writeback_operations"("tenant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "shipment_events_tenant_id_shipment_id_created_at_idx" ON "shipment_events"("tenant_id", "shipment_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "opt_outs_tenant_id_phone_hmac_key" ON "opt_outs"("tenant_id", "phone_hmac");

-- CreateIndex
CREATE UNIQUE INDEX "brand_configs_tenant_id_brand_key" ON "brand_configs"("tenant_id", "brand");

-- CreateIndex
CREATE UNIQUE INDEX "poll_checkpoints_tenant_id_key" ON "poll_checkpoints"("tenant_id");

-- Custom SQL: Enforce at most one active (non-terminal) conversation per (tenant_id, shipment_id).
-- Terminal states: RESOLVED, OPTED_OUT, CLOSED_POLITELY, HUMAN_TAKEOVER, HANDED_TO_OPS.
CREATE UNIQUE INDEX "conversations_one_active_per_tenant_shipment_idx"
ON "conversations" ("tenant_id", "shipment_id")
WHERE "state" NOT IN ('RESOLVED', 'OPTED_OUT', 'CLOSED_POLITELY', 'HUMAN_TAKEOVER', 'HANDED_TO_OPS');

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_shipment_id_fkey" FOREIGN KEY ("tenant_id", "shipment_id") REFERENCES "shipments"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "conversations"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outcomes" ADD CONSTRAINT "outcomes_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outcomes" ADD CONSTRAINT "outcomes_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "conversations"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "writeback_operations" ADD CONSTRAINT "writeback_operations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "writeback_operations" ADD CONSTRAINT "writeback_operations_tenant_id_shipment_id_fkey" FOREIGN KEY ("tenant_id", "shipment_id") REFERENCES "shipments"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "writeback_operations" ADD CONSTRAINT "writeback_operations_tenant_id_outcome_id_fkey" FOREIGN KEY ("tenant_id", "outcome_id") REFERENCES "outcomes"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_tenant_id_shipment_id_fkey" FOREIGN KEY ("tenant_id", "shipment_id") REFERENCES "shipments"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "opt_outs" ADD CONSTRAINT "opt_outs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brand_configs" ADD CONSTRAINT "brand_configs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_checkpoints" ADD CONSTRAINT "poll_checkpoints_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
