<img width="2172" height="724" alt="Reloop AI Delivery Rescue" src="https://github.com/user-attachments/assets/ead228bd-2c92-4e43-bb10-36217d9e1335" />

# Reloop — Dellivery NDR Rescue Platform

> Turn failed deliveries into confirmed recoveries through multilingual AI conversations, deterministic backend validation, idempotent TMS write-backs, and a live Operations Console.

Built for **Dellivery's Forward Deployed Engineer Challenge**.

---

## Architecture

Single-service **Express BFF + React SPA** backed by **PostgreSQL** and **Prisma**. Deploying everything behind one HTTPS origin eliminates CORS complexity, keeps all credentials strictly server-side, and secures the Operations Console with same-origin signed `HttpOnly` session cookies.

```mermaid
flowchart LR
    Customer["Customer Browser (/#/)"] -->|Same-origin HTTPS| Express["Express BFF (Node 22, Dockerfile)"]
    Operator["Ops Browser (/#/ops)"] -->|HttpOnly Session Cookie| Express
    Evaluator["Dellivery Evaluator"] -->|POST /api/eval/* + tms_api_key| Express
    Express -->|Static SPA| SPA["frontend/dist (React + Vite)"]
    Express -->|Prisma + TLS| PG[("PostgreSQL 16")]
    Express -->|Server-side key, <=28 RPM| TMS["Dellivery TMS Sandbox"]
    Express -->|PII-redacted prompts only| Gemini["Google Gemini (gemini-3.5-flash-lite)"]
```

### Core Engineering Principles
- **LLM interprets; deterministic code authorizes:** Gemini extracts structured intent/entities in English, Hindi (`hi`), Hinglish, and Tamil (`ta`). Business validators verify IST delivery dates (0–3 days, no Sundays), pincode serviceability (`valid && serviceable`), COD eligibility, and explicit confirmation before any TMS write.
- **No false success claims:** Conversations move to `RESOLVED` only after confirmed TMS write-back (or verified `GET` reconciliation). Active-voice premature success wording is blocked by outbound guardrails, and `confirm_prompt` uses deterministic templates.
- **Idempotent & safe writes:** Every logical write persists a `writeback_operations` row (`pending`) with a stable UUID `Idempotency-Key` and request fingerprint before calling TMS. Timeouts/5xx mark the operation `unknown` and reconcile against `GET /v1/shipments/{awb}`.
- **Privacy by design:** Street addresses, house numbers, landmarks, and pincodes are extracted locally and masked before calling the LLM extraction provider. Phone numbers are AES-256-GCM encrypted with keyed HMAC-SHA256 hashes for lookup and global `STOP` opt-out suppression.
- **Zero browser secrets:** `TMS_API_KEY`, `OPS_API_TOKEN`, `OPS_SESSION_SECRET`, `DEMO_OPS_PASSCODE`, `LLM_API_KEY`, and `PII_*` keys live strictly on the server.

---

## Key Features

| Module | Status | Notes |
|---|---|---|
| **M1** Discovery, data audit & TMS contract | Complete | [docs/discovery.md](docs/discovery.md), [docs/data-audit.md](docs/data-audit.md), [docs/tms-contract.md](docs/tms-contract.md) |
| **M2** Resilient TMS client & ingestion | Complete | Shared 28-RPM limiter, `Retry-After`, bounded retry, idempotent writebacks, `run_token`-fenced polling worker |
| **M3** Multilingual conversation agent | Complete | Reason-specific openings, `en`/`hi`/`hinglish`/`ta`, explicit confirmation, 1 reminder max, `no_promise`, abuse closure |
| **M4** Write-backs & timeline | Complete | `reattempt`, `address_update`, `payment_mode` (`PREPAID_PENDING` + real link), `rto`, `opt_out` |
| **M5** Operations Console (`/#/ops`) | Complete | Signed `HttpOnly` cookie auth, Overview/Shipments/Escalations views, DB-derived metrics & denominators, human takeover |
| **M6** Safety & privacy | Complete | Local address redaction before LLM, `STOP` suppression, Origin validation, per-IP rate limits |
| **G1** Frozen evaluator endpoints | Complete | Exact contracts preserved at `POST /api/eval/conversations` and `POST /api/eval/conversations/:id/messages` |
| **UI** Customer Chat (`/#/`) | Complete | Primary workspace, Mineral Dispatch Workbench aesthetic, foldable sidebars at all sizes, skippable one-time guide |

---

## API Contracts

### Frozen Evaluator Endpoints (Exact Contracts)
- `POST /api/eval/conversations`
  - Request: `{ "awb": "string", "tms_api_key": "string" }`
  - Response (`200`): `{ "conversation_id": "string", "messages": [{ "text": "string" }] }`
- `POST /api/eval/conversations/:id/messages`
  - Request: `{ "text": "string" }` *(optional `Idempotency-Key` header)*
  - Response (`200`): `{ "messages": [{ "text": "string" }] }` — waits until processing and TMS write-back/reconciliation finish.

### Production Customer Demo BFF (`ENABLE_DEMO_BFF=true`)
- `GET /api/demo/shipments` — sanitized open NDR shipment list (no phone, name, or street address).
- `GET /api/demo/shipments/:awb` — sanitized live shipment status & event names.
- `POST /api/demo/conversations` — `{ "awb": "string" }`; injects server-side `TMS_API_KEY`, rate-limited (`10/min/IP`), Origin-checked.
- `POST /api/demo/conversations/:id/messages` — `{ "text": "string" }`; rate-limited (`30/min/IP`), Origin-checked, supports `Idempotency-Key`.

### Operations API (`ENABLE_OPS_ROUTES=true`)
- `GET /api/ops/auth/me` — returns `{ "authenticated": boolean, "operatorId"?: string }`.
- `POST /api/ops/auth/login` — `{ "passcode": "string" }` (validated against `DEMO_OPS_PASSCODE`); sets signed `HttpOnly; SameSite=Lax; Secure` cookie (`10 attempts / 15 min / IP`).
- `POST /api/ops/auth/logout` — clears session cookie.
- `GET /api/ops/metrics` — DB-derived KPIs + explicit denominators (`Authorization: Bearer <OPS_API_TOKEN>` **or** signed session cookie).
- `GET /api/ops/shipments` — search (`awb`), filter (`reasonCode`, `paymentMode`, `status`), sort, paginate.
- `GET /api/ops/conversations/:id` — redacted messages, sanitized `pendingAction`, outcomes, writebacks, events.
- `POST /api/ops/conversations/:id/takeover` — invokes `ConversationEngine.initiateHumanTakeover()` using server-derived `OPS_OPERATOR_ID` (ignores client `operatorId`).

### Health & Readiness
- `GET /health` — liveness (`200 {"ok":true,...}`)
- `GET /ready` — PostgreSQL readiness (`200` when connected, `503` otherwise)

---

## Local Setup

### Prerequisites
- Node.js 22+
- PostgreSQL 16+
- Google Gemini API key (`gemini-3.5-flash-lite`)

### 1. Backend
```bash
cd backend
cp .env.example .env   # fill in DATABASE_URL, LLM_API_KEY, PII_* keys, TMS_API_KEY, OPS_* vars
npm install
npx prisma migrate deploy
npm run build
npm run start          # listens on http://127.0.0.1:3000
```

### 2. Frontend
```bash
cd frontend
npm install
npm run dev            # listens on http://127.0.0.1:5173 (proxies /api, /health, /ready -> :3000)
```

- Customer Chat: `http://127.0.0.1:5173/#/`
- Operations Console: `http://127.0.0.1:5173/#/ops` (sign in with `DEMO_OPS_PASSCODE`)

### 3. Tests & Builds
```bash
# Backend (requires TEST_DATABASE_URL pointing to an isolated test DB)
cd backend && npx prisma validate && npm run typecheck && npm run build && npm test

# Frontend
cd frontend && npm run typecheck && npm run build && npm test
```

---

## Environment Variables

Configure via Railway service variables in production (never commit `.env` files):

| Variable | Required | Purpose |
|---|---|---|
| `NODE_ENV` | Yes (`production`) | Enables `Secure` cookies and production hardening |
| `PORT` | Railway sets | HTTP listen port (default `3000`) |
| `LOG_LEVEL` | Optional (`info`) | Structured JSON log level |
| `DATABASE_URL` | Yes | Managed PostgreSQL connection URI |
| `TMS_BASE_URL` | Yes | `https://d2fx6o52qv8n2b.cloudfront.net` |
| `TMS_API_KEY` | Yes (Demo BFF) | Dedicated production disposable sandbox tenant key (server-side only) |
| `ENABLE_EVAL_ROUTES` | Yes (`true`) | Enables frozen `/api/eval/*` evaluator routes |
| `ENABLE_DEMO_BFF` | Yes (`true`) | Enables `/api/demo/*` routes for the web Customer Chat |
| `ENABLE_OPS_ROUTES` | Yes (`true`) | Enables `/api/ops/*` routes and Operations Console login |
| `ENABLE_TMS_POLLER` | `false` initially | Keeps shared 30 RPM quota free for live evaluator tests |
| `OPS_API_TOKEN` | Yes (Ops) | Strong random Bearer token (`>=16` chars) for internal ops scripts |
| `DEMO_OPS_PASSCODE` | Recommended | Separate operator login passcode for `/#/ops` (kept out of repo) |
| `OPS_SESSION_SECRET` | Yes (Prod Ops) | Distinct 64-char hex secret for signing `HttpOnly` session cookies |
| `OPS_TENANT_ID` | Yes (Ops) | UUID of the production demo tenant in PostgreSQL |
| `OPS_OPERATOR_ID` | Optional (`ops-lead`) | Server-assigned operator identity recorded on human takeover |
| `APP_ORIGIN` | Recommended | Public HTTPS origin (e.g. `https://<app>.up.railway.app`) for strict Origin validation |
| `PII_ENCRYPTION_KEY` | Yes | 64-char hex key for AES-256-GCM encryption |
| `PII_HMAC_KEY` | Yes | Distinct 64-char hex key for HMAC-SHA256 phone/API-key hashing |
| `LLM_PROVIDER` | Yes (`gemini`) | `gemini`, `openai`, or `none` |
| `LLM_API_KEY` | Yes | Gemini API key |
| `LLM_MODEL` | Yes | `gemini-3.5-flash-lite` |
| `LLM_TIMEOUT_MS` / `LLM_MAX_RETRIES` | Optional | Defaults `15000` / `2` |
| `TMS_TIMEOUT_MS` / `TMS_MAX_RETRIES` | Optional | Defaults `10000` / `3` |

Generate strong hex keys with:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Deploying to Railway

1. Create a Railway project with a **PostgreSQL** plugin and a **GitHub Repo / Dockerfile** web service pointing at this repo (`railway.json` configures `Dockerfile` + `/ready` healthcheck).
2. Provision **one fresh disposable Dellivery sandbox tenant** (`POST https://d2fx6o52qv8n2b.cloudfront.net/v1/sandbox/tenants`) and set its API key as `TMS_API_KEY` in Railway.
3. Set all environment variables from the table above (keep `ENABLE_TMS_POLLER=false`).
4. On boot, the container runs `prisma migrate deploy && node dist/server.js`, serving both the SPA and API on one HTTPS URL.
5. After creating the first conversation (or ensuring the tenant row exists in PostgreSQL), set `OPS_TENANT_ID` to that tenant's UUID in Railway so Operations Console metrics scope cleanly to the production demo tenant.
6. Keep the deployment running on an always-on tier (avoids idle sleep evicting in-memory `EvalApiKeyVault`).

---

## Known Limitations
- **`EvalApiKeyVault` is in-memory** (2h TTL, 10,000 FIFO entries, AES-256-GCM encrypted). On server restart, non-`TMS_API_KEY` evaluator conversations require restarting unless matching `env.TMS_API_KEY`.
- **In-memory IP rate limiters** reset on restart and are scoped per instance (appropriate for the single-instance Railway deployment).
- **Webhooks deferred:** Runtime webhook registration/payload/signature/retry contracts remain unverified in the sandbox; polling (`NdrPollingWorker`) is the supported ingestion path.
- **Explicit `YYYY-MM-DD` Sunday extraction:** Observed in live E2E that some LLM turns route explicit Sunday dates to `clarification` rather than `SUNDAY_NOT_ALLOWED` (no bad writeback occurs).
- **Strict landmark extraction:** Generic-word filtering can reject short landmarks like `"City Mall"` on the first attempt, prompting clarification safely without writing unverified addresses.
- **Narrow concurrent Endpoint A race:** Under simultaneous `POST /api/eval/conversations` requests for the same AWB while the first row is briefly `NDR_RECEIVED`, a second caller may receive `409` (`evalConversationService.ts:290-308`).
- **300-conversation eval harness & ₹ cost/rescue metrics:** Deferred as good-to-have items after core deployment.

---

## AI Usage Log
Built collaboratively with AI coding assistance (Gemini / Antigravity and adversarial audit passes) for discovery synthesis, backend TypeScript/Prisma scaffolding, deterministic safety guardrails, unit/PostgreSQL integration test suites, frontend UI architecture, and documentation — with all contracts, live TMS write behavior, privacy redaction, and tests verified directly against real PostgreSQL, Dellivery sandbox, and Gemini APIs.

---

## Public Deployment
- **Live URL:** *Pending Railway deployment approval*
- **Operations Login:** Configured via `DEMO_OPS_PASSCODE` in Railway (shared privately with reviewers, never committed).
