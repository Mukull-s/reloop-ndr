# Reloop — Architecture

**Status:** Production architecture (aligned with deployed codebase at `main`).  
See also: [README.md](README.md), [docs/discovery.md](docs/discovery.md), [docs/data-audit.md](docs/data-audit.md), [docs/tms-contract.md](docs/tms-contract.md), and [docs/TECHNICAL_DECISIONS.md](docs/TECHNICAL_DECISIONS.md).

## 1. Design Principles
1. **TMS is the system of record** for shipment state and transport actions.
2. **PostgreSQL is the system of record** for Reloop conversations, messages, outcomes, workflow state, write-back operations, and audit events.
3. **LLM interprets language; deterministic backend code authorizes actions.**
4. **No success claim without confirmed TMS write-back** (or verified `GET` reconciliation).
5. **Single-service modular monolith** — Express serves both the API/BFF and built React SPA (`frontend/dist`) from one HTTPS origin, keeping credentials server-side and eliminating CORS complexity.
6. **Every critical operation is atomic, idempotent, and testable.**

## 2. System Topology

```mermaid
flowchart LR
    Customer["Customer Browser (/#/)"] -->|"Same-origin HTTPS"| Express["Express BFF (Node 22 + TypeScript)"]
    Operator["Ops Browser (/#/ops)"] -->|"Signed HttpOnly Cookie"| Express
    Evaluator["Dellivery Evaluator"] -->|"POST /api/eval/* + tms_api_key"| Express
    Express -->|"Static SPA"| SPA["frontend/dist (React 19 + Vite)"]
    Express -->|"Prisma ORM"| PG[("PostgreSQL 16+")]
    Express -->|"Server-side key, <=28 RPM"| TMS["Dellivery TMS Sandbox"]
    Express -->|"PII-redacted prompts only"| Gemini["Google Gemini API"]
    Poller["NdrPollingWorker (optional)"] -->|"run_token fenced"| PG
    Poller -->|"<=28 RPM shared limiter"| TMS
    Reminders["ReminderScheduler (optional)"] -->|"atomic claim"| PG
```

## 3. Modules & Layer Separation
- **`backend/src/routes/`** — Thin HTTP handlers:
  - Frozen evaluator endpoints: `POST /api/eval/conversations`, `POST /api/eval/conversations/:id/messages` (`ENABLE_EVAL_ROUTES=true`).
  - Public Demo BFF: `/api/demo/*` (`ENABLE_DEMO_BFF=true`, injects `TMS_API_KEY` server-side, strips PII, per-IP rate limited).
  - Operations API: `/api/ops/*` (`ENABLE_OPS_ROUTES=true`, signed `HttpOnly` cookie or Bearer `OPS_API_TOKEN`, Origin-guarded).
  - Health/readiness probes: `GET /health`, `GET /ready`.
- **`backend/src/tms/`** — Resilient `TmsClient` + `TmsRateLimiter` (`<=28 RPM` per SHA-256-hashed API key, `Retry-After` pauses clamped 1–120s, bounded retries on `GET` 429/5xx/timeouts, non-retryable 4xx, pagination, pincode check).
- **`backend/src/workers/`** — Optional background workers (disabled by default via env flags):
  - `NdrPollingWorker` (`ENABLE_TMS_POLLER`): polls `GET /v1/ndr?status=open` with `run_token`-fenced `PollCheckpoint` and durable `PendingConversation` outbox. Webhooks remain deferred because runtime registration/signature/payload/retry contracts are unverified.
  - `ReminderScheduler` (`ENABLE_REMINDER_SCHEDULER`): periodically scans tenant-scoped non-terminal conversations, invoking `ConversationEngine.sendNoReplyReminder()` under persistent atomic claims to send at most one reminder and escalate unanswered cases to `HANDED_TO_OPS` (never auto-RTO).
- **`backend/src/domain/`** — Pure deterministic logic: state machine (`stateMachine.ts`), business validators (`validators.ts`), local address parser/redactor (`address.ts`), confirmation classifier (`confirmation.ts`), outbound safety guardrails (`guardrails.ts`), reconciliation rules (`reconciliation.ts`), and multilingual templates (`templates.ts`).
- **`backend/src/llm/`** — Provider-agnostic structured extraction (`extractor.ts`) and reply generation (`responder.ts`), PII pre-redaction (`privacy.ts`), verified model pricing (`pricing.ts`), and HTTP retry helpers (`providers/httpHelpers.ts`). Token usage is read strictly from successful 2xx responses so failed retries are never double-counted.
- **`backend/src/services/`** — Orchestration (`conversationEngine.ts`), idempotent write-backs (`writebackService.ts`), evaluator orchestration & in-memory `EvalApiKeyVault` (`evalConversationService.ts`, `evalApiKeyVault.ts`), NDR ingestion (`ndrIngestionService.ts`), and DB-derived metrics/takeover (`opsService.ts`).
- **`backend/src/repositories/`** — Tenant-scoped Prisma repositories with composite `(tenant_id, id)` foreign keys and optimistic/lease-based concurrency control.
- **`frontend/src/`** — React 19 + Vite SPA implementing Customer Chat (`/#/`) and Operations Console (`/#/ops`) using custom CSS design tokens.

## 4. Database Schema Overview (PostgreSQL + Prisma)
Source of truth: [backend/prisma/schema.prisma](backend/prisma/schema.prisma) (5 SQL migrations under `backend/prisma/migrations/`).

| Table | Purpose & Key Constraints |
|---|---|
| `tenants` | Tenant isolation boundary (`ops` / `eval`), unique `api_key_hmac`. |
| `shipments` | Normalized NDR & shipment context, AES-256-GCM encrypted phone/address, `customer_phone_hmac`. Unique `(tenant_id, awb)` and `(tenant_id, ndr_id)`. |
| `conversations` | Persisted workflow state, `language`, `pending_action` (JSONB), `reminder_sent_at`, `human_takeover_at`, `processing_token`, optimistic `version`. Partial unique index enforces at most one active conversation per `(tenant_id, shipment_id)`. |
| `messages` | Ordered PII-redacted transcript (`UNIQUE(conversation_id, seq)`), `inbound_message_id` dedup, `llm_tokens_in`, `llm_tokens_out`, estimated `llm_cost_inr`. |
| `outcomes` | Structured validated outcomes (`reattempt`, `address_update`, `prepaid`, `rto`, `opt_out`, `no_reply`, `close_politely`, `no_promise`). |
| `writeback_operations` | Pre-write ledger with unique `(tenant_id, idempotency_key)`, SHA-256 `request_fingerprint`, status (`pending`, `confirmed`, `failed`, `unknown`), `external_ref`, `attempt_count`. |
| `shipment_events` | Append-only sanitized audit timeline (`tms_poll`, `webhook`, `orchestrator`, `writeback`, `operator`). |
| `opt_outs` | Global tenant-scoped `STOP` suppression (`UNIQUE(tenant_id, phone_hmac)`), checked before every outbound message. |
| `brand_configs` | Schema reserved for future per-brand configuration (not yet enforced at runtime). |
| `poll_checkpoints` | Per-tenant polling cursor and `run_token` lease fence. |
| `pending_conversations` | Durable outbox for poller-triggered conversation starts (`claim_token`, lease expiry, retry/dead-letter). |

## 5. Idempotent Write-Back & Reconciliation Protocol
1. Validate customer details and eligibility deterministically (IST 0–3 days excluding Sundays, 6-digit serviceable pincode, house number + landmark, COD mode).
2. Require explicit customer confirmation in `AWAITING_CONFIRMATION`.
3. Compute canonical SHA-256 `request_fingerprint` and persist `writeback_operations(status='pending', idempotency_key)` before calling the TMS.
4. Reject reused keys with a mutated payload (`ConflictError`) — necessary because the sandbox replays the first cached response instead of returning `409`.
5. Call TMS with `Idempotency-Key`. On `payment_mode`, require a non-empty `payment_link` before confirming.
6. On timeout, network drop, or 5xx, mark `unknown` (never blindly retry `POST`). Reconcile via `GET /v1/shipments/{awb}` (+ `GET /v1/ndr?awb={awb}`).
7. Transition conversation to `RESOLVED` and append timeline events only after confirmed write-back or verified reconciliation.

## 6. Conversation State Machine

```mermaid
stateDiagram-v2
    [*] --> NDR_RECEIVED
    NDR_RECEIVED --> CONTACTED
    CONTACTED --> WAITING_CUSTOMER
    CONTACTED --> REMINDER_SENT
    WAITING_CUSTOMER --> REMINDER_SENT
    WAITING_CUSTOMER --> COLLECTING_DETAILS
    REMINDER_SENT --> COLLECTING_DETAILS
    REMINDER_SENT --> HANDED_TO_OPS: No reply after 1 reminder
    COLLECTING_DETAILS --> AWAITING_CONFIRMATION: Validated fields
    AWAITING_CONFIRMATION --> COLLECTING_DETAILS: Rejected / changed
    AWAITING_CONFIRMATION --> WRITEBACK_PENDING: Explicit confirmation
    WRITEBACK_PENDING --> RESOLVED: TMS confirmed / reconciled
    WRITEBACK_PENDING --> HANDED_TO_OPS: Unknown / failed
    COLLECTING_DETAILS --> OPTED_OUT: STOP
    AWAITING_CONFIRMATION --> OPTED_OUT: STOP
    COLLECTING_DETAILS --> CLOSED_POLITELY: Abuse
    COLLECTING_DETAILS --> HUMAN_TAKEOVER: Operator takeover
```

Terminal states (`RESOLVED`, `OPTED_OUT`, `CLOSED_POLITELY`, `HUMAN_TAKEOVER`, `HANDED_TO_OPS`) block all further automated transitions and outbound replies.

## 7. LLM Boundary & Guardrails
- **Allowed LLM tasks:** detect language (`en`, `hi`, `hinglish`, `ta`), extract structured intent and candidate fields, and draft replies on non-address scenarios.
- **Forbidden LLM tasks:** authorizing writes, calling TMS/DB directly, inventing dates/slots/discounts/links, seeing unmasked phone numbers/street addresses, or claiming completion before `RESOLVED`.
- **Outbound checks (`guardrails.ts`):** block unmasked phone/Bearer strings, unnegated discount/refund promises, payment-completed claims while `PREPAID_PENDING`, and premature completion wording.

## 8. Frozen Evaluation API Contracts
- `POST /api/eval/conversations` — `{ "awb": "string", "tms_api_key": "string" }` → `{ "conversation_id": "string", "messages": [{ "text": "string" }] }`
- `POST /api/eval/conversations/:id/messages` — `{ "text": "string" }` → `{ "messages": [{ "text": "string" }] }` (blocks until processing and required TMS write-back/reconciliation finish)

## 9. Security & Deployment
- **Auth & Origin:** `DEMO_OPS_PASSCODE` login issues HMAC-signed `HttpOnly; SameSite=Lax; Secure` cookies; `OPS_API_TOKEN` supports Bearer scripts. State-changing routes enforce `Origin` validation behind `app.set("trust proxy", 1)`.
- **Security Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, `Content-Security-Policy` (same-origin scripts/API + Google Fonts + React inline styles), and `Strict-Transport-Security` in production.
- **PII Protection:** Distinct 64-hex `PII_ENCRYPTION_KEY` (AES-256-GCM) and `PII_HMAC_KEY` (HMAC-SHA256) enforced in production; local address redaction before Gemini; sanitized error responses without stack traces.
- **Container Runtime:** Multi-stage `node:22-alpine` Dockerfile running as non-root `USER node`; runs `prisma migrate deploy && node dist/server.js`; Railway probes `/ready`.

## 10. Key Trade-offs
- **Single-service modular monolith vs. split frontend/backend:** Serving React `frontend/dist` from Express on one HTTPS origin removes CORS configuration, keeps server keys off the browser, and simplifies same-origin `HttpOnly` cookie auth — at the cost of coupling UI and API deployments into one container.
- **Deterministic state machine & validators vs. autonomous LLM agent:** Restricting Gemini to extraction/phrasing and keeping date rules, pincode serviceability, confirmation gating, and TMS writes deterministic eliminates hallucinated mutations and premature success claims — at the cost of occasionally asking an extra clarification turn on edge phrasing (e.g., `redirect` or ambiguous Sunday dates).
- **Offset polling vs. webhooks:** Because sandbox webhook registration/signature/retry contracts are unverified and kickoff notes state webhooks drop events, `NdrPollingWorker` is the primary ingestion path (kept opt-in via `ENABLE_TMS_POLLER=false` so it does not consume the shared 30 RPM quota during live evaluator tests). Offset pagination lacks a snapshot cursor, so mid-sweep closures can defer a shifted row to the next full sweep from page 1.
- **In-memory `EvalApiKeyVault` & IP rate limiters vs. Redis:** Zero extra infrastructure for the single-instance Railway deployment, avoiding persistent plaintext eval keys in PostgreSQL — at the cost of resetting rate-limit buckets and non-`TMS_API_KEY` vault entries on server restart.
- **Estimated token pricing vs. live billing invoices:** Calculating `llm_cost_inr` strictly from verified published token rates (excluding failed retries) and a configurable FX snapshot (`LLM_USD_TO_INR`) gives transparent unit-economics tracking without inventing invoice totals.
- **Non-breaking dependency holdbacks:** Keeping `zod@3.25.76` (with `256kb` body limits and `.max()` bounds) and CLI-only `prisma@6.19.3` avoids risky major upgrades (`zod@4`, `prisma@7`) right before submission while leaving zero vulnerabilities in the frontend production bundle.
