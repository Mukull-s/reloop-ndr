# Reloop — Dellivery TMS API Contract (Phase 2 + Task 3D Live Write Verification)

**Base URL:** `https://d2fx6o52qv8n2b.cloudfront.net`  
**Verification Scope:**
1. Phase 2 read-only probes (`GET /`, `GET /docs`, `GET /health`, auth error probes, `GET /v1/ndr`, `GET /v1/shipments/{awb}`, `GET /v1/pincodes/{pincode}`).
2. Task 3D controlled write & idempotency verification on a **fresh disposable sandbox tenant** (`t8358a93`, separate seeded shipments `DLV8358100000`–`DLV8358100006`). All API keys, tenant secrets, and customer phone numbers are redacted.

**Label Legend:**
- **VERIFIED (Live):** Directly observed in live HTTP responses against the sandbox during Phase 2 or Task 3D.
- **VERIFIED (Docs):** Documented in `GET /` (`GET /docs`) or `kickoff_transcript.md`, not exercised live.
- **ASSUMED:** Reasonably inferred from documented behavior or observed responses; not directly tested.
- **UNVERIFIED:** Not yet observed in live testing (e.g. `POST /v1/webhooks`, `POST /v1/sandbox/ndr`, `Idempotency-Key` TTL).

---

## 1. Tenant Setup & Authentication

### Tenant Provisioning (`POST /v1/sandbox/tenants`) — **VERIFIED (Live)**
- **Request:** `POST /v1/sandbox/tenants` with `{"name": "reloop-3d-write-verify"}`
- **Response (`201 Created`):**
  ```json
  {
    "tenant_id": "<REDACTED_TENANT_ID>",
    "api_key": "<REDACTED_40_CHAR_TMS_KEY>",
    "ndr_events": 2000
  }
  ```
- **Isolation:** Seeds 2,000 tenant-prefixed NDRs (`NDR8358...` / `DLV8358...`) with shifted recent `attempted_at` timestamps. `GET /v1/sandbox/tenants` returns `404 NOT_FOUND` (**VERIFIED (Live)**).

### Authentication — **VERIFIED (Live)**
- `Authorization: Bearer <key>` required on all `/v1/*` routes.
- Missing, `Basic`, empty, or invalid `Bearer` headers return `401 Unauthorized`:
  `{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid API key"}}`.
- Unauthenticated public routes: `GET /`, `GET /docs` (`200 text/plain`), `GET /health` (`200 {"ok":true}`).

---

## 2. Endpoint Inventory & Verified Schemas

| Method & Path | Label | Query / Request Schema | Observed Response / Status |
|---|---|---|---|
| `GET /` & `GET /docs` | **VERIFIED (Live)** | None | `200 text/plain` concise API documentation |
| `GET /health` | **VERIFIED (Live)** | None | `200 {"ok": true}` |
| `POST /v1/sandbox/tenants` | **VERIFIED (Live)** | `{"name": string}` | `201 {"tenant_id", "api_key", "ndr_events": 2000}` |
| `GET /v1/ndr` | **VERIFIED (Live)** | `?status=open\|closed&page=1&per_page=50` or `?awb={awb}` | `200` paginated NDR list (see §2.1) |
| `GET /v1/shipments/{awb}` | **VERIFIED (Live)** | Path `awb` | `200` shipment + timeline, or `404 NOT_FOUND` (see §2.2) |
| `GET /v1/pincodes/{pincode}` | **VERIFIED (Live)** | Path `pincode` (digits) | `200 {"pincode", "valid", "serviceable"}` (see §2.3) |
| `POST /v1/shipments/{awb}/reattempt` | **VERIFIED (Live)** | `{"date":"YYYY-MM-DD","slot":"morning\|afternoon\|evening","note":string}` | `200` shipment summary (`status: "REATTEMPT_SCHEDULED"`) or `422 SUNDAY` (see §4) |
| `POST /v1/shipments/{awb}/address` | **VERIFIED (Live)** | `{"line1","landmark","city","pincode"}` | `200` shipment summary (`address` incl. `landmark`) or `422 NOT_SERVICEABLE` (see §4) |
| `POST /v1/shipments/{awb}/payment-mode` | **VERIFIED (Live)** | `{"mode":"prepaid"}` | `200` shipment summary (`payment_mode: "PREPAID_PENDING"`, `payment_link`) (see §4) |
| `POST /v1/shipments/{awb}/rto` | **VERIFIED (Live)** | `{"reason":string}` | `200` shipment summary (`status: "RTO_CONFIRMED"`) (see §4) |
| `POST /v1/shipments/{awb}/opt-out` | **VERIFIED (Live)** | `{}` | `200` shipment summary (`opted_out: true`) (see §4) |
| `POST /v1/webhooks` | Req **VERIFIED (Docs)** / Resp & Delivery **UNVERIFIED** | `{"url":string}` | Registration response, delivery envelope, auth, retries **UNVERIFIED** |
| `POST /v1/sandbox/ndr` | Req **VERIFIED (Docs)** / Resp **UNVERIFIED** | `{"reason_code","language","customer_name"}` | Response schema **UNVERIFIED** |

### 2.1 NDR Listing & AWB Lookup (`GET /v1/ndr`) — **VERIFIED (Live)**
- Defaults to `status=open`, `page=1`, `per_page=50`.
- `page=0` clamped to `page=1` (**VERIFIED (Live)** on single probe).
- Single-probe checks with `per_page=100` and `per_page=200` returned `200` with `per_page: 50` (attempt 1 of `per_page=200` hit a transient `500 INTERNAL`; retry succeeded with `200`, `per_page: 50`). General clamping for untested `per_page` values is **ASSUMED**.
- Page 40 (`per_page=50`, `total=2000`) returns 50 items and `next_page: null`; page 41 returns `data: []`, `next_page: null`.
- Paginated `GET /v1/ndr?status=open` items omit `"status"`; `GET /v1/ndr?awb={awb}` includes `"status": "open" | "closed"`.
- `?awb=NONEXISTENT123` or `?status=invalid` returns `200` with `data: []`, `total: 0`, `next_page: null`.

### 2.2 Shipment Lookup (`GET /v1/shipments/{awb}`) — **VERIFIED (Live)**
- Initial state before mutations:
  ```json
  {
    "awb": "DLV8358100000",
    "brand": "Wakefit",
    "status": "NDR",
    "payment_mode": "COD",
    "cod_amount": 399,
    "address": { "line1": "108, Civil Lines", "city": "Mumbai", "pincode": "400013" },
    "next_attempt": null,
    "opted_out": false,
    "timeline": [
      { "at": "2026-12-21T00:45:57.214Z", "event": "DELIVERY_FAILED", "detail": "CUSTOMER_NOT_REACHABLE" }
    ]
  }
  ```
- Missing AWB returns `404 {"error":{"code":"NOT_FOUND","message":"No such shipment"}}`.
- **Schema Notes:** `GET /v1/shipments/{awb}` omits `customer`, `ndr_id`, `attempt_no`, `courier_remark`, and `items`. Initial responses omit `address.landmark` and `payment_link`, but after `POST .../address` (`address.landmark` appears) and `POST .../payment-mode` (`payment_link` appears on `GET /v1/shipments/{awb}`) (**VERIFIED (Live)**).

### 2.3 Pincode Serviceability (`GET /v1/pincodes/{pincode}`) — **VERIFIED (Live)**
- Serviceable 6-digit (`560038`, `400021`, `110016`, `600020`, `226010`, `500032`, `641012`, `800012`, `411021`): `200 {"pincode":"...","valid":true,"serviceable":true}`.
- Unserviceable 6-digit (`000000`, `999999`): `200 {"pincode":"...","valid":true,"serviceable":false}`.
- Invalid digit length (`41102`): `200 {"pincode":"41102","valid":false,"serviceable":false}`.
- Non-digit path (`abc`): `404 {"error":{"code":"NOT_FOUND","message":"No such route"}}`.

---

## 3. Rate Limits, Errors, Retries & Timeouts

### Rate Limiting (`429`) — **VERIFIED (Live)**
- Limit: `30 requests per minute per key`; 31st request within ~20s returned `429 {"error":{"code":"RATE_LIMITED","message":"Too many requests"}}` with header `retry-after: 13` (no `X-RateLimit-*` headers). Rate-limiting runs before route validation.
- Client target: `<= 28 req/min` per hashed key via serialized FIFO queue (`TmsRateLimiter`), pausing all queued requests for that key on `429 Retry-After`.
- Fixed vs. sliding window reset details on TMS server remain **ASSUMED**.

### Random `500`s & Validation Errors (`422`) — **VERIFIED (Live)**
- **Transient `500`:** `GET /v1/ndr?status=open&page=1&per_page=200` returned `500 {"error":{"code":"INTERNAL","message":"Upstream timeout"}}` on attempt 1, then `200 OK` on immediate retry.
- **Validation `422`s observed in Task 3D:**
  - Sunday reattempt (`2026-12-27`): `422 {"error":{"code":"SUNDAY","message":"No deliveries on Sunday"}}`.
  - Unserviceable pincode (`000000` on `POST .../address`): `422 {"error":{"code":"NOT_SERVICEABLE","message":"We do not deliver to this pincode"}}`.
- **Error Classification:**
  - *Retryable on `GET`:* `429` (honor `Retry-After`), `500`/`502`/`503`/`504`, network/timeout errors (max 3 retries with bounded exponential backoff + jitter).
  - *Non-Retryable:* `401 UNAUTHORIZED`, `404 NOT_FOUND`, `422` (`SUNDAY`, `NOT_SERVICEABLE`, etc.), and other deterministic `4xx`.
  - *Writes (`POST`):* Retry `429` honoring `Retry-After` with the same `Idempotency-Key`; treat `5xx`/timeout/network drops as **ambiguous (`UNKNOWN`)**—never blindly retry without reconciliation.

---

## 4. Verified POST Write Schemas, State Transitions & Idempotency (Task 3D)

### Unified `200 OK` Write Response Schema — **VERIFIED (Live)**
All five shipment write endpoints return `200 OK` with:
```json
{
  "awb": "DLV8358100002",
  "status": "NDR",
  "next_attempt": null,
  "address": { "line1": "247, Sector 12", "city": "Mumbai", "pincode": "400012" },
  "payment_mode": "PREPAID_PENDING",
  "payment_link": "https://pay.dellivery.example/DLV8358100002",
  "opted_out": false
}
```

### Observed State Transitions (Before → After `GET /v1/shipments/{awb}` & `GET /v1/ndr?awb={awb}`) — **VERIFIED (Live)**

| Operation | `POST` Response (`200`) | `GET /v1/shipments/{awb}` After | `GET /v1/ndr?awb` Status | Timeline Event Added |
|---|---|---|---|---|
| **Reattempt** (`DLV8358100000`) | `status: "REATTEMPT_SCHEDULED"`, `next_attempt: {"date":"2026-12-26","slot":"morning"}` | Same + `timeline` updated | `open` → **`closed`** | `REATTEMPT_SCHEDULED`: `"2026-12-26 morning: Controlled write test"` |
| **Address Update** (`DLV8358100001`) | `status: "NDR"`, `address: {line1, landmark: "SBI ATM", city, pincode}` | Same (`address.landmark` **is** returned!) | Remains **`open`** | `ADDRESS_UPDATED`: `"Flat 302, Shanti Apartments, Sector 21, 560038"` *(landmark not in `detail`)* |
| **Payment Mode** (`DLV8358100002`) | `status: "NDR"`, `payment_mode: "PREPAID_PENDING"`, `payment_link: "https://pay.dellivery.example/..."` | Same (`payment_mode` + `payment_link` **are** returned!) | Remains **`open`** | `PAYMENT_LINK_SENT`: `"https://pay.dellivery.example/DLV8358100002"` |
| **RTO** (`DLV8358100003`) | `status: "RTO_CONFIRMED"` | Same | `open` → **`closed`** | `RTO_CONFIRMED`: `"Customer refused delivery"` |
| **Opt-Out** (`DLV8358100004`) | `status: "NDR"`, `opted_out: true` | Same | Remains **`open`** | `CUSTOMER_OPTED_OUT`: `""` |

> **Important Reconciliation Findings:**
> - `address_update`, `payment_mode` (`PREPAID_PENDING`), and `opt_out` leave the shipment in `status: "NDR"` and NDR `status: "open"`; `reattempt` and `rto` close the NDR.
> - `GET /v1/shipments/{awb}` exposes `address.landmark` and `payment_link` once set, allowing `GET` reconciliation—while `note` on `reattempt` is only inside `timeline[].detail` and not in `next_attempt`.

### Idempotency Behavior (`DLV8358100005`) — **VERIFIED (Live)**
- **Call 1 (`Idempotency-Key: K`, `slot: "morning"`):** `200 OK`, `REATTEMPT_SCHEDULED` (`morning`).
- **Call 2 (same `K`, identical payload):** `200 OK`, replayed exact response (no `idempotency-replayed` header; `timeline` retained **1** `REATTEMPT_SCHEDULED` entry, not 2).
- **Call 3 (same `K`, DIFFERENT payload `slot: "evening"`):** `200 OK`, TMS **replayed Call 1's cached `morning` result** without rejecting (`409`) and without overwriting the shipment to `evening`. Therefore, Reloop **must** enforce `requestFingerprint` conflict checks locally (`ConflictError`) before reusing an `Idempotency-Key`.
- **Key Retention TTL:** **UNVERIFIED** (not tested across extended time windows).

### Uncertain-Write Protocol
1. Persist `writeback_operations(status='pending', idempotency_key, request_fingerprint)` before calling TMS.
2. Generate one stable UUID `idempotency_key` per logical write; never rotate keys on retry.
3. On timeout, lost response, or `5xx`: mark `unknown` (never blindly retry `POST` in the HTTP client).
4. Reconcile against `GET /v1/shipments/{awb}` (+ `GET /v1/ndr?awb={awb}`), verifying `next_attempt.{date,slot}`, `address.{line1,landmark,city,pincode}`, `payment_mode` (`PREPAID_PENDING`/`PREPAID`) + `payment_link`, `status` (`RTO_CONFIRMED`), or `opted_out === true`.
5. If evidence is incomplete or ambiguous, keep `unknown` and escalate to human ops—never claim success without confirmation.

---

## 5. Webhooks — **VERIFIED (Docs) / UNVERIFIED (Runtime) — Deferred**
- `POST /v1/webhooks {"url"}` for `ndr.created` is **VERIFIED (Docs)**; `GET /v1/webhooks` returns `404` (**VERIFIED (Live)**).
- **Unresolved / Unverified for Runtime Implementation:**
  1. Registration request/response schema (whether secret/signing key or webhook ID is returned).
  2. Delivery JSON payload schema and field guarantees.
  3. Authentication / HMAC signature header and verification scheme.
  4. Delivery retry schedule, timeout, and duplicate-delivery behavior.
- **Task 5A Ingestion Decision:** Because these four contract aspects remain **UNVERIFIED**, webhook processing is **not** implemented in Task 5A. Paginated polling (`GET /v1/ndr?status=open&page=N&per_page=50`) with `PollCheckpoint` (`run_token` fenced) persistence and `GET /v1/shipments/{awb}` fallback enrichment is the implemented ingestion mechanism (`kickoff_transcript.md` also notes webhooks drop events).
- **Offset Pagination Limitation (Task 5A.1):** Because `GET /v1/ndr?status=open` uses stateless offset pagination (`page`) over mutable open records without a stable cursor, every new or resumed sweep starts at `page = 1` (relying on DB `(tenant_id, awb)` / `(tenant_id, ndr_id)` idempotency and stale-event rejection). If earlier-page NDRs close while a sweep is in progress, records can shift leftward within that pass and be skipped during that sweep, to be discovered on a subsequent full sweep from `page = 1` while still open; snapshot consistency and exactly-once ingestion are not claimed.
