-- Applied in a separate committed migration after PendingConversationStatus enum additions.
-- A PROCESSING row must carry both a unique claim token and a claim lease deadline.
ALTER TABLE "pending_conversations"
ADD CONSTRAINT "pending_conversations_processing_claim_check"
CHECK (
  "status" <> 'processing'
  OR ("claim_token" IS NOT NULL AND "claim_lease_expires_at" IS NOT NULL)
);
