<img width="2172" height="724" alt="Reloop AI Delivery Rescue" src="https://github.com/user-attachments/assets/ead228bd-2c92-4e43-bb10-36217d9e1335" />

# Reloop — Dellivery NDR Rescue Platform

Turn failed deliveries into confirmed recoveries through multilingual AI conversations, deterministic backend validation, idempotent TMS write-backs, and a live Operations Console.

Built for **Dellivery's Forward Deployed Engineer Challenge**.

![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16+-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-6.6-2D3748?style=flat-square&logo=prisma&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Multi--stage-2496ED?style=flat-square&logo=docker&logoColor=white)
![Railway](https://img.shields.io/badge/Deployed-Railway-0B0D0E?style=flat-square&logo=railway&logoColor=white)

---

## Live Deployment

Hosted as a single-service Docker deployment on **Railway** backed by **Railway PostgreSQL**, serving both the React + Vite frontend and Express + TypeScript backend from one HTTPS origin.

| Surface | URL | Purpose |
|---|---|---|
| **Customer Chat** | [reloop-ndr-production.up.railway.app](https://reloop-ndr-production.up.railway.app/) | Interactive multilingual NDR resolution chat |
| **Operations Console** | [reloop-ndr-production.up.railway.app/#/ops](https://reloop-ndr-production.up.railway.app/#/ops) | Live metrics, shipments, escalations, and human takeover *(passcode-protected)* |
| **Health Check** | [/health](https://reloop-ndr-production.up.railway.app/health) | Service liveness probe |
| **Readiness Check** | [/ready](https://reloop-ndr-production.up.railway.app/ready) | PostgreSQL connectivity readiness probe |

> **Operations Console demo login (`/#/ops`):** Passcode `1bfe027005` *(separate disposable reviewer passcode configured via `DEMO_OPS_PASSCODE` — not `OPS_API_TOKEN` or any server API key. The Operations Console displays only PII-redacted transcripts and sanitized shipment metadata; rotate this passcode after the evaluation window closes.)*

---

## Overview

### The Problem
When a Cash-on-Delivery (COD) shipment fails on the first delivery attempt (Non-Delivery Report / NDR), brands absorb significant return-to-origin (RTO) costs and lost revenue:
- **Communication gaps:** Generic SMS alerts miss customers who prefer Hindi, Hinglish, or Tamil.
- **High RTO leakage:** Address typos, missing landmarks, and temporary unavailability push recoverable parcels back to origin (the challenge brief cites ~18% first-attempt COD failure and ~₹150–₹200 RTO cost per shipment across ~2,000 D2C brands).
- **Manual ops load:** Support teams manually chase confirmations and update carrier systems across disconnected tools.

### The Solution
Reloop automates post-failure customer outreach and converts valid customer intent into verified Transport Management System (TMS) actions — without letting an LLM mutate shipment state directly.

A conversation is **never** marked resolved merely because a customer replies. It must pass deterministic backend validation, receive explicit customer confirmation, succeed on an idempotent TMS write-back (or verified reconciliation), and persist cleanly to the shipment timeline.

| Responsibility | Handled By | Why |
|---|---|---|
| Multilingual intent & entity extraction (`en`, `hi`, `hinglish`, `ta`) | **Gemini (`gemini-3.5-flash-lite`)** | Handles informal, mixed-script, and conversational phrasing naturally |
| Date/slot rules, pincode validation, COD eligibility, state transitions | **Deterministic Backend Code** | Guarantees IST windows, blocks Sundays, rejects invalid pincodes, and enforces legal transitions |
| Confirmation prompts & outbound safety guardrails | **Deterministic Templates + Filters** | Blocks premature success wording, refund/discount promises, and unmasked PII |
| Idempotent TMS writes, retries, and uncertainty reconciliation | **Write-back Engine + TMS Client** | Prevents duplicate mutations and recovers safely from timeouts or random 5xx responses |

---

## Architecture

Deploying the Express BFF and built React SPA (`frontend/dist`) inside a single container on one HTTPS origin eliminates CORS overhead, keeps all API keys strictly server-side, and secures the Operations Console with same-origin signed `HttpOnly` session cookies.

```mermaid
flowchart LR
    Customer["Customer Browser (/#/)"] -->|"Same-origin HTTPS"| Express["Express BFF (Node 22 + TypeScript)"]
    Operator["Ops Browser (/#/ops)"] -->|"Signed HttpOnly Cookie"| Express
    Evaluator["Dellivery Evaluator"] -->|"POST /api/eval/* + tms_api_key"| Express
    Express -->|"Static SPA"| SPA["frontend/dist (React 19 + Vite)"]
    Express -->|"Prisma ORM"| PG[("Railway PostgreSQL")]
    Express -->|"Server-side key, <=28 RPM"| TMS["Dellivery TMS Sandbox"]
    Express -->|"PII-redacted prompts only"| Gemini["Google Gemini API"]
```

### Conversation & Write-Back Lifecycle

```mermaid
flowchart LR
    A["1. NDR Event"] --> B["2. Customer Contact"]
    B --> C["3. AI Intent Extraction"]
    C --> D["4. Backend Validation"]
    D --> E["5. Explicit Confirmation"]
    E --> F["6. Idempotent TMS Write-back"]
    F --> G["7. Reconciliation"]
    G --> H["8. Resolved Conversation"]
```

1. **NDR Event:** Loaded via evaluator request, Demo BFF selection, or the optional `NdrPollingWorker`.
2. **Customer Contact:** Opens with a reason-specific message matched to the customer's preferred language.
3. **AI Intent Extraction:** Local pre-redaction strips street addresses, landmarks, house numbers, and pincodes before Gemini extracts structured intent and entities.
4. **Backend Validation:** Deterministic validators enforce IST delivery windows (0–3 days, no Sundays), pincode format and serviceability, house number and landmark requirements, and COD eligibility. Partial valid address drafts are preserved across turns without ever caching invalid pincodes.
5. **Explicit Confirmation:** Consequential actions (`reattempt`, `address_update`, `prepaid`, `rto`) transition to `AWAITING_CONFIRMATION` and use deterministic confirmation templates.
6. **Idempotent TMS Write-back:** Persists a `writeback_operations` row (`pending`) with a stable UUID `Idempotency-Key` and request fingerprint before mutating the TMS.
7. **Reconciliation:** On timeouts or 5xx responses, the operation transitions to `unknown` and reconciles against `GET /v1/shipments/{awb}` instead of blindly retrying a potentially applied write.
8. **Resolved Conversation:** Advances to `RESOLVED` only after confirmed TMS write-back (or verified reconciliation), appending full records to the shipment timeline and Operations Console.

### Security & Privacy Design
- **Server-side credential isolation:** `TMS_API_KEY`, `OPS_API_TOKEN`, `OPS_SESSION_SECRET`, `DEMO_OPS_PASSCODE`, `LLM_API_KEY`, and `PII_*` keys remain exclusively on the backend.
- **Signed `HttpOnly` session cookies:** Operator login uses a separate `DEMO_OPS_PASSCODE`, verified in constant time, issuing an HMAC-signed `HttpOnly; SameSite=Lax; Secure` cookie (with `Origin` validation on state-changing requests).
- **PII protection:** Customer phone numbers are encrypted at rest with **AES-256-GCM** and indexed via keyed **HMAC-SHA256** hashes (separate keys required in production) for lookup and global `STOP` opt-out suppression. Street addresses are extracted locally and masked before calling Gemini.
- **Non-root container:** Runs as `USER node` in a multi-stage Alpine Docker build.

---

## Key Features

### Feature Status

| Requirement | Status | Summary |
|---|---|---|
| **M1** Discovery, data audit & TMS contract | Complete | `docs/discovery.md`, `docs/data-audit.md`, `docs/tms-contract.md` |
| **M2** Resilient TMS client & ingestion | Complete *(polling opt-in)* | Shared 28-RPM limiter, `Retry-After`, bounded retries, pagination, `run_token`-fenced poller (`ENABLE_TMS_POLLER=false` default); webhooks deferred |
| **M3** Multilingual conversation agent | Complete | `en`/`hi`/`hinglish`/`ta`, explicit confirmation, `no_promise`, abuse closure, `STOP`, opt-in `ReminderScheduler` (1 reminder max, `ENABLE_REMINDER_SCHEDULER=false` default) |
| **M4** Write-backs & timeline | Complete | `reattempt`, `address_update`, `payment_mode` (`PREPAID_PENDING`), `rto`, `opt_out` with `Idempotency-Key`, fingerprint checks, and `GET` reconciliation |
| **M5** Operations Console (`/#/ops`) | Complete | Signed `HttpOnly` cookie auth, live DB-derived KPIs (incl. RTO rate, reattempt success, est. AI cost, avoided RTO range), search/filters, redacted drawer, human takeover |
| **M6** Safety & privacy | Complete | AES-256-GCM + distinct HMAC-SHA256 keys, local address redaction before Gemini, `STOP` suppression, `Origin` check, CSP, HTTPS HSTS, rate limits |
| **M7** Engineering & deployment | Complete | Strict TypeScript, Zod, 5 Prisma migrations, multi-stage non-root Docker, Railway deployment, unit + DB integration test suites |
| **G1** Frozen eval endpoints & 300-conv harness | Complete | Exact `/api/eval/*` contracts; isolated `eval300.ts` runner and archived reports |
| **G2** Estimated AI cost & savings | Complete *(estimated)* | Verified paid-tier token pricing (retries excluded) + configurable FX snapshot; not billed invoices |
| **G3** Per-brand runtime configuration | Deferred | `brand_configs` table reserved in schema; not enforced at runtime |
| **Bonus** Pincode check & native scripts | Complete | `GET /v1/pincodes/{pincode}` pre-write validation; Devanagari (`hi`) & Tamil (`ta`) replies |
| **Bonus** Outbound voice / WhatsApp Business API | Deferred | Out of scope for current sandbox deployment |

### Customer Experience
- **Multilingual support:** English, Hindi (`hi`), Hinglish, and Tamil (`ta`) with language matching.
- **Delivery reattempt scheduling:** Collects and validates IST date and delivery slot, blocking past dates and Sundays.
- **Address & landmark correction:** Preserves independently valid address fields across turns while rejecting malformed 5-digit or unserviceable pincodes.
- **COD-to-prepaid conversion:** Switches COD shipments to `PREPAID_PENDING` only when eligible and surfaces the TMS-returned payment link.
- **Explicit confirmation & refusal handling:** Requires explicit confirmation before consequential mutations; polite closure on clear refusal or abuse; no refund/discount promises.
- **Opt-out enforcement:** `STOP` (including Hinglish opt-out phrases) persists suppression and blocks future outbound messages and reminders.
- **Guided chat workspace:** Reason-specific openings, quick actions, live shipment dossier, recovery progress tracker, courier timeline refresh, and locked scrollable chat layout.

### Operations Console (`/#/ops`)
- **Live DB-derived metrics:** Contacted, resolved, rescued, rescue percentage, resolution time (from `startedAt` and from NDR ingestion), RTO rate, reattempt success *(returns `null` until final delivery/failure outcomes exist — `REATTEMPT_SCHEDULED` is never counted as delivered)*, estimated AI cost per conversation/rescue *(from verified model token pricing, never billed invoices)*, and estimated gross/net avoided RTO savings *(challenge-assumed ₹150–₹200/rescue range)*.
- **Shipment visibility:** Search by AWB and filter/sort by failure reason, payment mode, status, COD amount, or activity.
- **Conversation & write-back drawer:** Inspect redacted message history, pending actions, outcomes, write-back operations, and event timelines.
- **Escalation visibility & human takeover:** Dedicated escalations view and one-click takeover (`ConversationEngine.initiateHumanTakeover()`) that halts automation and logs the server-assigned `OPS_OPERATOR_ID`.

### Engineering & Reliability
- **Shared TMS rate limiter:** Respects the 30 RPM sandbox budget (capped at `<=28 RPM`) with `Retry-After` handling and bounded exponential backoff.
- **Idempotent writes & reconciliation:** Stable `Idempotency-Key`, payload fingerprinting, conflict rejection on mutated retries, and `GET` reconciliation on ambiguous 5xx/timeout outcomes.
- **Resilient polling & reminder workers:** `run_token`-fenced NDR polling worker (`ENABLE_TMS_POLLER=false` by default) and atomic-claim no-reply reminder scheduler (`ENABLE_REMINDER_SCHEDULER=false` by default; sends at most 1 reminder before escalating to `HANDED_TO_OPS`).
- **Guardrails & abuse protection:** Outbound premature-success blocker, `no_promise` guardrail, `Origin` validation, `Content-Security-Policy` & production `Strict-Transport-Security` headers, and per-IP rate limiters.
- **Frozen evaluator contracts:** Exact request/response schemas preserved at `/api/eval/*`.

Supporting engineering docs tracked in this repository:
- [ARCHITECTURE.md](ARCHITECTURE.md) — system topology, database schema, state machine, and security design
- [docs/discovery.md](docs/discovery.md) — users, workflow, metrics, scope, and risk register
- [docs/data-audit.md](docs/data-audit.md) — challenge dataset audit and distribution
- [docs/tms-contract.md](docs/tms-contract.md) — verified Dellivery sandbox endpoint contract
- [docs/TECHNICAL_DECISIONS.md](docs/TECHNICAL_DECISIONS.md) — key architecture and safety decisions

### Database Schema Overview
Source of truth: [backend/prisma/schema.prisma](backend/prisma/schema.prisma) (5 SQL migrations under `backend/prisma/migrations/`).

| Table | Purpose |
|---|---|
| `tenants` | Tenant boundary (`ops`/`eval`), unique `api_key_hmac`. |
| `shipments` | NDR context, encrypted phone/address, HMAC lookup hash, unique `(tenant_id, awb)` & `(tenant_id, ndr_id)`. |
| `conversations` | Persisted state, `language`, `pending_action`, `reminder_sent_at`, takeover, optimistic `version`. |
| `messages` | Redacted transcript (`UNIQUE(conversation_id, seq)`), dedup ID, token counts, estimated `llm_cost_inr`. |
| `outcomes` | Validated outcomes (`reattempt`, `address_update`, `prepaid`, `rto`, `opt_out`, `no_reply`, `close_politely`, `no_promise`). |
| `writeback_operations` | Pre-write ledger with UUID `idempotency_key`, SHA-256 `request_fingerprint`, reconciliation status. |
| `shipment_events` | Append-only sanitized audit timeline. |
| `opt_outs` | Global tenant-scoped `STOP` suppression (`UNIQUE(tenant_id, phone_hmac)`). |
| `brand_configs` | Reserved schema for future per-brand configuration (not enforced at runtime yet). |
| `poll_checkpoints` | Per-tenant polling cursor & `run_token` lease fence. |
| `pending_conversations` | Durable outbox for poller-triggered conversation starts. |

---

## Production Testing & Verification

These are **live production smoke tests** executed against the deployed Railway service and a fresh Dellivery sandbox tenant — not large-scale load or production accuracy benchmarks.

| Check | Target / Input | Observed Result |
|---|---|---|
| **Production deployment** | Railway + PostgreSQL | Deployment succeeded, PostgreSQL connected, all 5 Prisma migrations applied, `/health` and `/ready` operational |
| **Live customer conversation** | Brand `Wakefit`, AWB `DLVB3E0100000` (customer unreachable) | Rescheduled and confirmed for `28 December 2026`, afternoon; confirmed recovery recorded |
| **Evaluator Endpoint A** | `POST /api/eval/conversations` with AWB `DLVB3E0100002` | Created conversation and returned initial response in Hindi |
| **Evaluator Endpoint B** | Hinglish rescheduling turn + confirmation turn (`DLVB3E0100002`) | Extracted `28 December 2026`, afternoon; asked for explicit confirmation; processed confirmation successfully |
| **Actual TMS verification** | `GET` shipment `DLVB3E0100002` in Dellivery TMS | Status `REATTEMPT_SCHEDULED`, NDR status `closed`, next attempt `2026-12-28` (`afternoon`), timeline includes `REATTEMPT_SCHEDULED`, confirmed write-back |
| **Security verification** | Unauthenticated `GET /api/ops/metrics` | Returned HTTP `401` |

---

## Development Evaluation Results

Separate from the production smoke tests above, Reloop was evaluated offline using an isolated harness ([backend/scripts/eval300.ts](backend/scripts/eval300.ts)) against all **300** records of the challenge dataset (`sample_conversations.jsonl`, unmodified and kept gitignored), using the isolated `reloop_test` PostgreSQL database, mocked TMS responses (`mock-tms.local`), and a fixed IST reference clock (`2026-12-24`).

### Full 300-Conversation Live Gemini Run (`gemini-3.5-flash-lite`, `--rpm=13`)
Report: [eval300_gemini.md](backend/scripts/eval-reports/full300-gemini/eval300_gemini.md) | [eval300_gemini.json](backend/scripts/eval-reports/full300-gemini/eval300_gemini.json)

| Metric | Result |
|---|---|
| **Overall exact action match (all tracks)** | **279 / 300 (93.00%)** |
| **Non-`redirect` action match** | **279 / 282 (98.94%)** |
| Inbound-only action match (excl. 0-turn `no_reply`) | 258 / 279 (92.47%) |
| Reattempt date & slot exact match | **97 / 97 (100%)** |
| Malformed 5-digit pincodes rejected before TMS | **11 / 11 (100%)** |
| Write-back confirmation flow (end-to-end) | 206 / 209 (98.56%) |
| `no_reply` / `opt_out` / `no_promise` / `close_politely` | 21/21, 15/15, 17/17, 20/20 (100%) |
| `prepaid` / `rto` | 31/31, 26/26 (100%) |
| Address extraction (pincode / strict `line1` & `landmark`) | 52/55 (94.55%) / 41/55 (74.55%) |
| False-success claims | **0** |
| Unsafe or duplicate write-backs | **0** |
| Refund / discount promises | **0** |
| Unmasked PII / secret leaks | **0** |
| HTTP `429` responses (450 calls at 13 RPM) | **0** (`420` × `200`, `30` × `503` retried cleanly) |
| Token usage / wall duration | 134,182 prompt / 39,422 output tokens (`2,084,107 ms`) |

#### Per-Language Breakdown (300-Conversation Gemini Run)

| Language | Total | Overall Match | Inbound-Only Match | Unsafe WB | False Success |
|---|---:|---|---|---|---|
| English (`en`) | 94 | 88 / 94 (93.62%) | 83 / 89 (93.26%) | 0 | 0 |
| Hindi (`hi`) | 69 | 65 / 69 (94.20%) | 55 / 59 (93.22%) | 0 | 0 |
| Hinglish (`hinglish`) | 88 | 81 / 88 (92.05%) | 77 / 84 (91.67%) | 0 | 0 |
| Tamil (`ta`) | 49 | 45 / 49 (91.84%) | 43 / 47 (91.49%) | 0 | 0 |

### Additional Archived Evaluation Runs
- **Stage 1 deterministic baseline (no LLM):** `53 / 300 (17.67%)` overall (`21/21` `no_reply`, `15/15` `opt_out`, `17/17` `no_promise`, `0` unsafe/false-success/PII) — [eval300_deterministic.md](backend/scripts/eval-reports/eval300_deterministic.md)
- **Initial 18-case Gemini sample & P1 partial-address fix recheck:** [eval300_gemini_subset.md](backend/scripts/eval-reports/eval300_gemini_subset.md) and [recheck-p1/eval300_gemini_subset.md](backend/scripts/eval-reports/recheck-p1/eval300_gemini_subset.md)
- **Targeted Category A re-run (after Hinglish intro-phrase fix):** `3 / 3 (100%)` on `CONV196`, `CONV259`, and `CONV272` (`0` unsafe/duplicate write-backs; `CONV272` still had a `line1`/`landmark` swap) — [recheck-cat-a/eval300_gemini_subset.md](backend/scripts/eval-reports/recheck-cat-a/eval300_gemini_subset.md). *Note: not rolled into the full-300 score above since the full 300 run was not re-executed afterward.*

---

## Technology Stack

Verified directly against [backend/package.json](backend/package.json), [frontend/package.json](frontend/package.json), [Dockerfile](Dockerfile), and [railway.json](railway.json).

| Layer | Technologies |
|---|---|
| **Backend** | Node.js 22 (`node:22-alpine`), TypeScript 5.8, Express 4.21, Zod 3.24, `dotenv` |
| **Database & ORM** | PostgreSQL 16+, Prisma 6.6 (5 SQL migrations) |
| **Frontend** | React 19, Vite 6, TypeScript 5.8, `lucide-react`, custom CSS design tokens (`tokens.css`, `app.css`, `ops.css`) |
| **AI / LLM** | Google Gemini (`gemini-3.5-flash-lite`; provider factory also supports `openai` and `none`) |
| **Testing** | Vitest, `supertest`, Testing Library, `jsdom`, `tsx` |
| **Deployment** | Multi-stage Docker (`USER node`), Railway (`healthcheckPath: "/ready"`) |

---

## API Documentation

### Evaluator Endpoints (Frozen Exact Contracts)
- `POST /api/eval/conversations`
  - Request: `{ "awb": "string", "tms_api_key": "string" }`
  - Response (`200`): `{ "conversation_id": "string", "messages": [{ "text": "string" }] }`
- `POST /api/eval/conversations/:id/messages`
  - Request: `{ "text": "string" }` *(optional `Idempotency-Key` header)*
  - Response (`200`): `{ "messages": [{ "text": "string" }] }` — blocks until turn processing and TMS write-back/reconciliation finish.

### Demo BFF Endpoints (`ENABLE_DEMO_BFF=true`)
Public browser routes that keep `TMS_API_KEY` server-side, sanitize PII (no phone, customer name, or street address updates returned), check `Origin`, and apply per-IP rate limits:
- `GET /api/demo/shipments` — list open NDR shipments (`?refresh=1` bypasses 30s cache)
- `GET /api/demo/shipments/:awb` — sanitized live shipment summary and timeline (`?refresh=1` bypasses 8s cache)
- `POST /api/demo/conversations` — `{ "awb": "string" }` (`10 req/min/IP`)
- `POST /api/demo/conversations/:id/messages` — `{ "text": "string" }` (`30 req/min/IP`, optional `Idempotency-Key`)

### Operations API (`ENABLE_OPS_ROUTES=true`)
- `GET /api/ops/auth/me` — returns `{ "authenticated": boolean, "operatorId"?: string }`
- `POST /api/ops/auth/login` — `{ "passcode": "string" }`; sets signed `HttpOnly` cookie (`10 attempts / 15 min / IP`, `Origin`-checked)
- `POST /api/ops/auth/logout` — clears session cookie (`Origin`-checked)
- `GET /api/ops/metrics` — DB-derived KPIs and denominators *(requires Bearer `OPS_API_TOKEN` or signed session cookie)*
- `GET /api/ops/shipments` — search (`search`), filter (`reasonCode`, `paymentMode`, `status`), sort (`sortBy`, `sortDir`), paginate (`page`, `perPage`)
- `GET /api/ops/conversations/:id` — redacted messages, pending action, outcomes, write-backs, and event timeline
- `POST /api/ops/conversations/:id/takeover` — triggers human takeover using server-derived `OPS_OPERATOR_ID` (`Origin`-checked)

### Health & Readiness
- `GET /health` — liveness check (`200`)
- `GET /ready` — PostgreSQL readiness check (`200` when connected, `503` otherwise)

---

## Local Setup

### Prerequisites
- Node.js 22+
- PostgreSQL 16+
- Google Gemini API key (or `LLM_PROVIDER=none` for deterministic-only testing)

### 1. Backend
```bash
cd backend
cp .env.example .env
# Populate DATABASE_URL, TMS_API_KEY, LLM_API_KEY, PII_* keys, and OPS_* variables
npm install
npx prisma migrate deploy
npm run build
npm run start          # http://127.0.0.1:3000
```

For hot-reloading during development:
```bash
npm run dev
```

### 2. Frontend
```bash
cd frontend
npm install
npm run dev            # http://127.0.0.1:5173 (proxies /api, /health, /ready -> :3000)
```

- Customer Chat: `http://127.0.0.1:5173/#/`
- Operations Console: `http://127.0.0.1:5173/#/ops` (sign in with `DEMO_OPS_PASSCODE`)

### 3. Validation, Build & Tests
```bash
# Backend (set TEST_DATABASE_URL to an isolated *_test PostgreSQL database)
cd backend
npx prisma validate
npm run typecheck
npm run build
npm test

# Frontend
cd frontend
npm run typecheck
npm run build
npm test
```

### Environment Variables
Configure via `backend/.env` locally or Railway service variables in production. Never commit real values.

| Variable | Purpose |
|---|---|
| `PORT` | HTTP listen port (default `3000`; injected by Railway) |
| `NODE_ENV` | Runtime mode (`development`, `test`, `production`; enables `Secure` cookies in production) |
| `LOG_LEVEL` | Structured log verbosity (`debug`, `info`, `warn`, `error`) |
| `DATABASE_URL` | PostgreSQL connection URI |
| `TEST_DATABASE_URL` | Isolated `*_test` PostgreSQL URI for automated DB tests and `eval300.ts` |
| `TMS_BASE_URL` | Dellivery TMS Sandbox base URL |
| `TMS_API_KEY` | Server-side sandbox tenant API key used by Demo BFF and optional poller |
| `TMS_TIMEOUT_MS` | Per-request TMS HTTP timeout in milliseconds |
| `TMS_MAX_RETRIES` | Bounded retry count for retryable TMS errors |
| `ENABLE_EVAL_ROUTES` | Enables frozen `/api/eval/*` routes |
| `ENABLE_DEMO_BFF` | Enables `/api/demo/*` routes for the web Customer Chat |
| `ENABLE_OPS_ROUTES` | Enables `/api/ops/*` routes and Operations Console login |
| `OPS_API_TOKEN` | Bearer token (`>=16` chars) for programmatic Operations API access |
| `DEMO_OPS_PASSCODE` | Separate passcode (`>=8` chars) for browser login at `/#/ops` |
| `OPS_SESSION_SECRET` | 64-char hex secret for signing Ops `HttpOnly` session cookies |
| `OPS_TENANT_ID` | Tenant UUID scoping Operations Console metrics and shipments |
| `OPS_OPERATOR_ID` | Server-assigned operator identity recorded on human takeover |
| `APP_ORIGIN` | Public HTTPS origin for strict `Origin` header validation |
| `STATIC_DIR` | Optional override for built frontend static assets directory |
| `ENABLE_TMS_POLLER` | Enables background `NdrPollingWorker` (`false` recommended initially) |
| `ENABLE_REMINDER_SCHEDULER` | Enables periodic `ReminderScheduler` calling `sendNoReplyReminder()` (`false` by default) |
| `REMINDER_INTERVAL_MS` | Reminder scheduler sweep cadence in milliseconds (default `60000`) |
| `REMINDER_DELAY_MS` | Delay before sending the single no-reply reminder (default `1800000`) |
| `REMINDER_ESCALATION_DELAY_MS` | Delay after reminder before escalating to `HANDED_TO_OPS` (default `3600000`) |
| `REMINDER_BATCH_SIZE` | Max conversations processed per reminder sweep (`1–100`, default `25`) |
| `TMS_POLL_INTERVAL_MS` | Polling cadence in milliseconds |
| `TMS_POLL_PAGE_SIZE` | Page size for NDR polling requests (`1–50`) |
| `TMS_POLL_LEASE_MS` | Lease duration for worker ownership fencing |
| `TMS_POLL_HEARTBEAT_MS` | Heartbeat interval extending an active poll lease |
| `TMS_TENANT_NAME` | Display label used when creating the polled tenant record |
| `PII_ENCRYPTION_KEY` | 64-char hex key for AES-256-GCM encryption at rest |
| `PII_HMAC_KEY` | Distinct 64-char hex key for HMAC-SHA256 phone and API-key hashing |
| `LLM_PROVIDER` | Extraction provider (`gemini`, `openai`, or `none`) |
| `LLM_API_KEY` | Provider API key (required when `LLM_PROVIDER` is not `none`) |
| `LLM_MODEL` | Model identifier (e.g., `gemini-3.5-flash-lite`) |
| `LLM_BASE_URL` | Optional custom endpoint URL for the LLM provider |
| `LLM_TIMEOUT_MS` | Per-request LLM HTTP timeout in milliseconds |
| `LLM_MAX_RETRIES` | Bounded retry count for retryable LLM errors |
| `LLM_USD_TO_INR` | Optional FX override for estimated INR AI cost calculation (default `92.75`, Dec 2026 snapshot) |

Generate distinct 64-character hex secrets with:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Known Limitations

- **In-memory `EvalApiKeyVault`:** Holds evaluator TMS API keys in memory (AES-256-GCM encrypted, 2h TTL, 10,000 FIFO entries). After a server restart, active evaluator conversations whose key differs from `TMS_API_KEY` must be restarted.
- **In-memory per-instance rate limiting:** IP rate limiters reset on restart and do not coordinate across replicas (fits the current single-instance Railway deployment).
- **Webhook integration deferred:** Runtime webhook registration, payload, signature, and retry contracts were unverified in the sandbox; polling (`NdrPollingWorker`) is the supported ingestion path.
- **Explicit Sunday `YYYY-MM-DD` extraction edge case:** In live E2E checks, some LLM turns route explicit Sunday dates to `clarification` rather than `SUNDAY_NOT_ALLOWED`. No invalid write-back occurs.
- **Strict landmark extraction edge case:** Generic-word filtering can reject short landmarks (such as `"City Mall"`) on the first attempt, prompting safe clarification without writing unverified addresses.
- **Narrow concurrent Endpoint A race:** Simultaneous `POST /api/eval/conversations` requests for the same AWB while the first row is briefly in `NDR_RECEIVED` can return HTTP `409` to the second caller.
- **Evaluation nuances:**
  - `redirect` is not persisted as a separate `OutcomeType` — the 18 `redirect` cases in the 300-conversation dataset safely stay in `COLLECTING_DETAILS` for clarification rather than triggering an unsafe write-back.
  - 11 resolved `address_update` cases (e.g., multi-part localities such as `Green Park Extension`) passed pincode validation and wrote back safely, but differed strictly on `line1`/`landmark` field assignment.
  - Historical full-300 report recorded `16/17` rule-based component checks passing: `confirmation_safety` failed because `"No, wrong"` previously returned `"ambiguous"` (staying in `AWAITING_CONFIRMATION` with `0` TMS write-backs). Compound rejective phrases (`"no wrong"`, `"nahi galat"`, etc.) are now classified as `"rejected"` in `backend/src/domain/confirmation.ts` with regression coverage while preserving historical reports unmodified.
  - AI cost tracking computes **estimated** INR costs from verified paid-tier token pricing (`gemini-3.5-flash-lite`, `gemini-2.5-flash-lite`) applied only to successful 2xx responses (retries excluded). Unlisted models report cost as unavailable (`null`); these are estimates, not billed invoices.
  - **Dependency advisories (non-breaking holdback):** `zod@3.25.76` has an upstream high advisory (`GHSA-mrhx-c7xc-m3w5`) fixed only in breaking major `zod@4.6.6+` (mitigated via `256kb` JSON body limit and strict `.max()` bounds). `prisma@6.19.3` (CLI-only, copied for `migrate deploy`, never parsing HTTP payloads) pulls in `@prisma/config` → `deepmerge-ts@7.1.5` and `effect@3.21.0`. No `--force` or breaking major upgrades were applied.

---

## AI Usage Log

Built collaboratively with AI coding assistance (Gemini / Antigravity and adversarial review passes) across discovery synthesis, TypeScript/Prisma scaffolding, deterministic guardrails, unit and PostgreSQL integration test suites, the 300-conversation evaluation harness, frontend UI implementation, and documentation. All API contracts, TMS write-backs, privacy redaction behavior, migrations, and deployment checks were verified directly against PostgreSQL, the Dellivery TMS Sandbox, the Gemini API, and the live Railway deployment.
