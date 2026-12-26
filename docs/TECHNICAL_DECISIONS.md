# Reloop — Technical Decisions

This document locks the architectural, data, orchestration, safety, and integration decisions before implementation, grounded in [ARCHITECTURE.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/reloop_documentation_pack/docs/ARCHITECTURE.md), [data-audit.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/docs/data-audit.md), and [tms-contract.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/docs/tms-contract.md).

**Label Legend:** **VERIFIED** (confirmed in challenge docs, datasets, or live TMS GETs) | **ASSUMED** (engineering choice / inferred behavior) | **UNVERIFIED** (depends on untested TMS POST/webhook behavior).

---

## 1. Backend Architecture
- **Stack (`ASSUMED` aligned with `AGENTS.md` & `ARCHITECTURE.md`):** Node.js + TypeScript modular monolith using Express, Zod for runtime validation (API inputs, LLM JSON outputs, TMS responses, env vars), and Prisma ORM.
- **Layer Separation (`VERIFIED` requirement in `AGENTS.md`):**
  - `routes/` (thin HTTP handlers; exact `/api/eval/conversations` & `/api/eval/conversations/{id}/messages` gated by `ENABLE_EVAL_ROUTES=true`, plus `/api/shipments`, `/api/conversations`, `/api/webhooks/tms`, `/api/metrics`, `/health`).
  - `domain/` (conversation state machine, business-rule validators, PII redactor, metric calculators).
  - `tms/` (HTTP client, per-key 30 RPM scheduler, retry/idempotency/reconciliation).
  - `llm/` (provider-agnostic structured extractor + multilingual reply drafter).
  - `workers/` (scheduled NDR poller + 1-reminder dispatcher, disabled or isolated during eval runs).
- **Central Error Handling (`ASSUMED`):** Typed domain/TMS errors mapped to sanitized HTTP JSON responses; stack traces, TMS API keys, and customer PII are never returned to clients.

---

## 2. Database Design (PostgreSQL + Prisma)
Building on `ARCHITECTURE.md` §4, adapted to multi-tenant sandbox keys (`tms-contract.md` §1) and dataset rules (`data-audit.md`):

- **Tenant Context Supply & Persistence (`VERIFIED` gap / `ASSUMED` design):** Observed `GET /v1/ndr` and `GET /v1/shipments/{awb}` payloads do **not** return a `tenant_id` field. Therefore, Reloop must supply and persist `tenant_id` explicitly:
  - **Configured ops tenant(s):** Stored in `tenants` (`id` UUID, `name`, `api_key_hmac` unique, encrypted key reference if needed by background workers, `source`: `ops|eval`).
  - **Eval requests (`POST /api/eval/conversations`):** Compute a keyed HMAC (`api_key_hmac`) of the supplied `tms_api_key` and upsert/resolve the corresponding `tenant_id` without logging or exposing the raw key.
- **`shipments`:** `id` (UUID), `tenant_id` (FK → `tenants`), `awb`, `ndr_id` (nullable), `brand`, `reason_code`, `courier_remark`, `attempt_no`, `attempted_at`, `payment_mode`, `cod_amount`, `tms_status`, `customer_name`, `customer_phone_enc` (AES-256-GCM encrypted when required for outbound communication), `customer_phone_hmac` (keyed HMAC-SHA256 for lookup/matching), `address_enc` / `city` / `pincode`, `preferred_language`, `opted_out` (bool), `created_at`, `updated_at`. Constraints: `UNIQUE(tenant_id, awb)` and `UNIQUE(tenant_id, ndr_id)`.
- **`conversations`:** `id` (UUID), `tenant_id` (FK), `shipment_id` (FK), `state` (enum), `language` (`en|hi|hinglish|ta`, nullable until determined), `pending_action` (JSONB candidate details awaiting confirmation), `reminder_sent_at` (nullable), `human_takeover_at` (nullable), `taken_over_by` (nullable), `processing_token` (UUID nullable), `processing_claimed_at` (timestamp nullable), `version` (int), `started_at`, `resolved_at`. Partial unique index enforcing **at most one active non-terminal conversation per `(tenant_id, shipment_id)`** (`ASSUMED`).
- **`messages`:** `id`, `tenant_id` (FK), `conversation_id` (FK), `seq` (int, `UNIQUE(conversation_id, seq)`), `inbound_message_id` (nullable, `UNIQUE(conversation_id, inbound_message_id)`), `direction` (`outbound|inbound`), `sender_type` (`bot|customer|operator|system`), `redacted_text` (no raw phone numbers/addresses/keys), `language`, `llm_tokens_in`, `llm_tokens_out`, `llm_cost_inr`, `created_at`.
- **`outcomes`:** `id`, `tenant_id` (FK), `conversation_id` (FK), `outcome_type` (`reattempt|address_update|prepaid|rto|opt_out|no_reply|close_politely|no_promise`), `payload` (JSONB), `validation_status`, `confirmed_at`.
- **`writeback_operations`:** `id`, `tenant_id` (FK), `shipment_id` (FK), `outcome_id` (FK), `operation_type`, `idempotency_key` (UUID, `UNIQUE(tenant_id, idempotency_key)`), `request_fingerprint` (SHA-256 of canonical method+path+body), `status` (`pending|confirmed|failed|unknown`), `external_ref` (JSONB e.g. `payment_link` if returned), `attempt_count`, `last_error_code`, `created_at`, `updated_at`.
- **`shipment_events`:** Append-only audit timeline (`id`, `tenant_id`, `shipment_id`, `event_type`, `source` (`tms_poll|webhook|orchestrator|writeback|operator`), `description`, `metadata` JSONB — sanitized, no PII/secrets, `created_at`).
- **`opt_outs`:** `id`, `tenant_id` (FK), `phone_hmac` (`UNIQUE(tenant_id, phone_hmac)`), `shipment_id`, `conversation_id`, `source`, `created_at`. Checked before **every** outbound message.
- **`brand_configs` (G3):** `id`, `tenant_id` (FK), `brand`, `allowed_actions`, `allowed_languages`, `tone`, `created_at`, with `UNIQUE(tenant_id, brand)`.
- **`poll_checkpoints`:** `id`, `tenant_id` (FK, unique), `status` (`idle|running|backoff`), `last_completed_page`, `watermark_attempted_at`, `next_allowed_at`, `last_error_code`, `updated_at`.

*(Eval `tms_api_key` handling: `POST /api/eval/conversations/{id}/messages` receives only `{"text"}` (`BRIEF.md` / `AGENTS.md`), so `EvalApiKeyVault` retains the `tms_api_key` supplied on `POST /api/eval/conversations` in memory only—encrypted with AES-256-GCM using `PII_ENCRYPTION_KEY` when configured or an ephemeral per-process 32-byte CSPRNG key otherwise—keyed by `conversation_id` and scoped to `tenant_id` (`api_key_hmac` re-verified on every lookup). Concrete defaults: **TTL = 2 hours** (`7,200,000 ms`), **max capacity = 10,000 entries** (expired entries are swept on write/size checks, and the oldest entry is FIFO-evicted when at capacity). On **TTL expiry or server restart**, the vault loses in-memory entries and Endpoint B fails closed with `401 Unauthorized` (requiring a new `POST /api/eval/conversations` call)—except when `env.TMS_API_KEY` is configured and its keyed HMAC matches the owning tenant's stored `api_key_hmac`, in which case that matching ops key is used as the fallback. Plaintext eval keys are never persisted to PostgreSQL, logged, or returned.)*

---

## 3. Orchestration, Concurrency & Language Detection
- **Primary Concurrency Mechanism — DB-Backed Processing Claim + Optimistic Version (`ASSUMED`):**
  - Do **not** rely on an in-memory mutex for correctness (fails across restarts or multiple workers).
  - Instead, each inbound turn atomically claims the `conversations` row in PostgreSQL:
    `UPDATE conversations SET processing_token = :uuid, processing_claimed_at = NOW(), version = version + 1 WHERE id = :id AND (processing_token IS NULL OR processing_claimed_at < NOW() - INTERVAL '30 seconds')`.
  - Release `processing_token` and commit state/messages/outcomes using `WHERE id = :id AND processing_token = :uuid AND version = :expected_version`.
  - **Duplicate / Concurrent Messages:** If `inbound_message_id` already exists in `messages`, return the stored response idempotently. If another turn currently holds an active claim, reject concurrent interactive calls cleanly (`409 Conflict` / `Retry-After`) or perform a short bounded wait for claim release before re-checking state; never run two LLM/write-back pipelines simultaneously on the same conversation.
- **Eval Synchronous Contract (`VERIFIED` requirement in `AGENTS.md` & `BRIEF.md`):**
  - Preserve exact request/response schemas for `POST /api/eval/conversations` (`{awb, tms_api_key}` → `{conversation_id, messages:[{text}]}`) and `POST /api/eval/conversations/{id}/messages` (`{text}` → `{messages:[{text}]}`).
  - `POST /api/eval/conversations/{id}/messages` **must block/wait** until intent extraction, deterministic validation, and any required TMS write-back or uncertain-write reconciliation have finished before returning.
- **Language Selection & Detection (`ASSUMED`):**
  - Prefer the customer's explicitly provided `customer.preferred_language` when non-null and supported (`en`, `hi`, `ta`).
  - **Do not infer language from `address.city`.** When `preferred_language` is `null` (30.65% of NDRs in `ndr_events.jsonl`), send a neutral default/bilingual opening (`en` with clear simple prompt), then detect and mirror the language from the customer's actual incoming message (`en`, `hi`, `hinglish`, `ta`).
  - If language detection from an incoming reply is uncertain or mixed/ambiguous, ask the customer to clarify their preferred language/response rather than guessing.
- **Inbound Deduplication:** Webhook events deduplicate on `(tenant_id, ndr_id)` (`VERIFIED` unique across all 2,000 events in `ndr_events.jsonl`).

---

## 4. Conversation State Machine
Refined from `ARCHITECTURE.md` §6 and `sample_conversations.jsonl` (`data-audit.md`):

- **States:**
  1. `NDR_RECEIVED` → ingest NDR, check `opt_outs(tenant_id, phone_hmac)` & shipment eligibility.
  2. `CONTACTED` / `WAITING_CUSTOMER` → send reason-specific opening (`CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE` + `courier_remark` sub-type, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`) using `preferred_language` if explicitly provided, or a neutral default opening when `preferred_language` is `null` (never inferred from city).
  3. `REMINDER_SENT` → if no reply after reminder window and `reminder_sent_at IS NULL`, send **at most 1** reminder; if still no reply, transition to `HANDED_TO_OPS` (`no_reply`). **Silence must never automatically trigger RTO.**
  4. `COLLECTING_DETAILS` → extract structured intent & fields via LLM; detect and mirror customer's actual reply language (`en`, `hi`, `hinglish`, `ta`), asking clarification if language or intent is uncertain.
  5. `AWAITING_CONFIRMATION` → whenever all required fields pass deterministic backend validation (including `GET /v1/pincodes/{pincode}` for `address_update`), summarize the action in the customer's language and require explicit confirmation (`Yes, correct` / `Haan sahi hai` / `हाँ, सही है` / `ஆம், சரி`), matching all 209 write-back cases in `sample_conversations.jsonl`.
  6. `WRITEBACK_PENDING` → persist `writeback_operations` row before `POST`, call TMS with `Idempotency-Key`, reconcile if `unknown`.
  7. **Terminal / Guardrail States:**
     - `RESOLVED` — reached **only** after confirmed TMS write-back (or confirmed reconciliation via `GET /v1/shipments/{awb}`).
     - `OPTED_OUT` — immediate on `"STOP"` or opt-out phrases (`CONV242`); calls `POST /v1/shipments/{awb}/opt-out`, persists `opt_outs(tenant_id, phone_hmac)`, sends 1 opt-out confirmation, and **suppresses all future automated outbound messages**.
     - `CLOSED_POLITELY` — abuse detected → polite closure + ops contact offer, zero write-back.
     - `HUMAN_TAKEOVER` — operator clicks takeover, or unresolvable/ambiguous/uncertain-write escalation; **immediately stops all automated bot replies**.
- **Non-terminal Guardrails (stay in `WAITING_CUSTOMER` / `COLLECTING_DETAILS`):**
  - Off-topic (`redirect`, 18/300 eval cases) → politely steer back to delivery.
  - Discount/refund demands (`no_promise`, 17/300 eval cases) → explicitly decline discount/refund promise, offer valid reattempt or return.
  - Invalid/unserviceable pincode (11/55 `address_update` cases) → reject and ask for a valid 6-digit serviceable pincode.

---

## 5. TMS Polling & Webhook Ingestion
- **Why Hybrid (`VERIFIED`):** `kickoff_transcript.md` confirms webhooks drop events (`POST /v1/webhooks {"url"}`), while a full initial backlog of 2,000 open NDRs (`40 pages` at `per_page=50`, capped by TMS) **cannot be fetched immediately** because 40 requests already exceeds the 30 RPM per-key budget before accounting for interactive conversations and write-backs.
- **Polling Strategy (`ASSUMED`):**
  - Run background poller on a configurable schedule (`ENABLE_TMS_POLLER=true`) sharing the per-key 30 RPM limiter, strictly **lower priority** than interactive customer conversations, `/api/eval/*`, and write-backs (e.g., capping background polling to unused RPM headroom).
  - Use incremental checkpoints (`poll_checkpoints` per `tenant_id` storing `last_completed_page` and `watermark_attempted_at`) and upsert deduplication on `(tenant_id, ndr_id)`.
  - **Failure & Restart Recovery:** After each page is durably persisted in PostgreSQL, update `poll_checkpoints.last_completed_page` (or reset to `page=1` with updated `watermark_attempted_at` once `next_page === null`). On `429` (`Retry-After`), `5xx`, or worker crash, persist `next_allowed_at` and resume from `last_completed_page + 1` (re-deduplicating via `UNIQUE(tenant_id, ndr_id)`) so no page is skipped and already-ingested events are never duplicated.
- **Webhook Strategy (`UNVERIFIED` payload details):**
  - Expose `POST /api/webhooks/tms`.
  - Because webhook HMAC/auth headers are undocumented (**UNVERIFIED**), treat incoming webhook payloads as **untrusted hints**: extract `awb`, verify the event exists by querying `GET /v1/ndr?awb={awb}` (rate-limited), and upsert idempotently by `(tenant_id, ndr_id)`.

---

## 6. Rate-Limit, Retry & Reconciliation Client (`tms/`)
- **Per-Key Limiter (`VERIFIED` 30 RPM limit):** Token-bucket / sliding-window queue keyed by hashed API key (so eval tenants get independent buckets from the default ops tenant), targeting `28 req/min` and pausing all queued calls for that key whenever `429` returns `Retry-After` (**VERIFIED** `retry-after` header).
- **Retries (`VERIFIED` flaky `500 INTERNAL`):** Bounded exponential backoff (max 3 retries) only on `429`, `5xx`, and network errors; never retry `401`, `404`, or `4xx` validation errors.
- **Idempotency & Reconciliation (`ASSUMED` / `UNVERIFIED` write responses):** Persist `writeback_operations` before `POST`, always send `Idempotency-Key`, and reconcile `unknown` outcomes using `GET /v1/shipments/{awb}` + `GET /v1/ndr?awb={awb}` as documented in [tms-contract.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/docs/tms-contract.md) §4.

---

## 7. LLM Boundary & Deterministic Validation
- **LLM Role (`VERIFIED` constraint in `AGENTS.md` & `ARCHITECTURE.md`):**
  - Input: **PII-masked** context (`awb` last-4 or internal ref, `brand`, `reason_code`, `courier_remark`, current city, conversation state, masked customer turn).
  - Output: Strict Zod-validated JSON `{ language, intent, extracted_fields, needs_clarification, reply_text }` (never free-form tool calling against TMS or DB).
- **Deterministic Backend Validators (Authoritative Gate):**
  - **Reattempt:** Parse relative/absolute date in `Asia/Kolkata` (`IST`, UTC+05:30), verify `0 <= day_offset <= 3` (`client_brief.md` L19), reject Sundays (`dayOfWeek !== 0`), verify `slot ∈ {morning, afternoon, evening}`.
  - **Address Update:** Validate 6-digit pincode format (`^\d{6}$`) locally, require non-empty `line1` (containing house/flat/plot token), non-empty `landmark`, and `city`, call `GET /v1/pincodes/{pincode}` and require **both** `valid === true && serviceable === true`. **Never** claim an address update succeeded until the TMS `POST /v1/shipments/{awb}/address` write is confirmed (or reconciled).
  - **Prepaid:** Verify `shipment.payment_mode === "COD"`.
  - **RTO:** Require explicit refusal/cancel intent + confirmation; never auto-trigger RTO on silence, abuse, or discount requests.
  - **No-Promise Filter:** Output guardrail regex/validator blocking refund/discount/free-delivery promises before sending bot reply.

---

## 8. Security & Privacy
- **PII Encryption, Hashing & Masking (`VERIFIED` requirement in `client_brief.md` L17 & `AGENTS.md`):**
  - Store customer phone numbers **encrypted at rest** (`customer_phone_enc`) when needed for outbound contact, and use a **keyed HMAC-SHA256** (`customer_phone_hmac`, `opt_outs.phone_hmac`) for deterministic matching and opt-out checks.
  - **Never** log plaintext phone numbers, addresses, TMS/LLM API keys, or raw sensitive customer messages in application logs, error payloads, or third-party AI telemetry.
  - Keep **only the minimum required customer data** in LLM prompts (redact phones, emails, API keys, and unnecessary existing address lines; pass only `brand`, `reason_code`, `courier_remark`, `city`, state, and scrubbed turn text).
- **Repo Hygiene (`VERIFIED` gap found):** Move/mirror `.gitignore` to repository root before any commits so `data/` (`ndr_events.jsonl` contains 2,000 phone numbers & names) and `.env*` are strictly ignored.
- **Ops Console Access (`ASSUMED`):** Gate operator endpoints (takeover, manual reply, PII reveal if any) behind authenticated session/JWT login with seeded demo operator credentials documented in README (`BRIEF.md` §11).
- **No Secret Leakage:** Never log, return, or expose `Authorization` headers, `tms_api_key` from `/api/eval/conversations`, or LLM API keys.
