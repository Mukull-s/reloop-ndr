# Reloop — Discovery Note

**Project:** Reloop (Dellivery NDR Rescue Platform)  
**Sources Reviewed:** `reloop_documentation_pack/BRIEF.md`, `reloop_documentation_pack/AGENTS.md`, `reloop_documentation_pack/docs/ARCHITECTURE.md`, `reloop_documentation_pack/docs/IMPLEMENTATION_PLAN.md`, `data/1797841775583-dellivery_pack_v1.1/{README.md,client_brief.md,kickoff_transcript.md,ndr_events.jsonl,sample_conversations.jsonl}`, and live TMS sandbox docs (`https://d2fx6o52qv8n2b.cloudfront.net/`).

---

## 1. Business Problem & Current Process
- **Problem:** ~18% of Dellivery's COD shipments fail on first attempt (`client_brief.md`, `BRIEF.md`). Each Return-to-Origin (RTO) costs brands INR 150–200 in two-way freight, and pilot brands are churning due to ~31% RTO rates (`client_brief.md`, `kickoff_transcript.md`).
- **Current Process:** A 40-person NDR desk in Gurugram manually calls customers from spreadsheets, reaching only ~35% of NDR cases—often after couriers have already marked shipments for return (`client_brief.md`).
- **Goal:** Contact every NDR customer via chat within 30 minutes of failed attempt in their preferred/spoken language, resolve recoverable issues (reschedule, address/landmark fix, COD-to-prepaid), and write confirmed outcomes back to Dellivery's TMS so couriers act on the next run.

## 2. Users
| Role | Primary Need |
|---|---|
| **Customer** | Receive clear reason-specific outreach in English, Hindi, Hinglish, or Tamil; confirm next step without spam. |
| **NDR Desk Agent** | View live queue, conversation transcripts, and timelines; take over escalated/ambiguous/no-reply cases. |
| **Operations Lead** | Track contacted, resolved, rescued %, time to resolve, RTO rate, reattempt success, and INR cost per rescue. |
| **Brand Owner** | Enforce brand rules (permitted actions, tone, supported languages, strict no-discount/no-refund policy). |

## 3. Success Metrics (4-Week Pilot Targets & Definitions)
- **Pilot Targets (`client_brief.md`):** Pilot-brand RTO rate reduced from 31% to <24%; reattempt success >70%; median time to resolve <2 hours; outbound contact within 30 minutes of NDR; operating cost story < INR 10 per rescued shipment (`kickoff_transcript.md`).
- **Metric Formulas (`BRIEF.md`):**
  - **Contacted:** Eligible NDRs with outbound contact initiated.
  - **Resolved:** Cases with validated, persisted outcome (write-back confirmed or valid terminal handling like opt-out/closure).
  - **Rescued / Rescue Rate:** TMS-confirmed qualifying recovery (`reattempt`, `address_update`, `prepaid`) / eligible contacted × 100.
  - **Time to Resolve:** NDR ingestion timestamp to confirmed resolution.
  - **Gross Avoided RTO Cost:** Rescued shipments × INR 150–200; **Net Savings:** Avoided cost minus measured LLM/infra cost.

## 4. Scope & Non-Scope
- **In Scope:** Hybrid TMS NDR ingestion (polling + webhook), deduplication, deterministic state machine + multilingual LLM extraction (`en`, `hi`, `hinglish`, `ta`), backend validation (IST dates excluding Sundays, serviceability via `/v1/pincodes/{pincode}`), idempotent TMS write-backs, one reminder max, `STOP` opt-out, PII redaction, ops console with takeover & DB-derived metrics, evaluation endpoints (`/api/eval/conversations*`), and 300-conversation eval harness.
- **Non-Scope:** Replacing the TMS, production WhatsApp Business API provisioning, autonomous refund/discount issuance, unbounded outbound voice calling, general-purpose open-ended chatbot, and full billing/tenant administration.

## 5. Key Risks & Operational Assumptions
- **Risks:** (1) *Duplicate courier runs / lost write responses* on flaky 500s (`kickoff_transcript.md`) → require stable `Idempotency-Key` + uncertain-write reconciliation via `GET /v1/shipments/{awb}`. (2) *Rate-limit exhaustion* (30 RPM shared across polling, write-backs, pincode checks, eval). (3) *Webhook event drops* (`kickoff_transcript.md`) → polling is mandatory. (4) *30.65% null `preferred_language` & 0% Hinglish tag* in `ndr_events.jsonl` → reply language must adapt dynamically. (5) *PII leakage* to LLM logs or *illegal discount promises* (`no_promise` cases).
- **Assumptions Requiring Verification:** `Idempotency-Key` replay/conflict HTTP behavior and retention window; exact POST write-back response schemas (including whether `payment-mode` returns a payment URL); exact webhook signature/payload format; whether TMS rejects Sunday reattempts or `day_offset` 0/3; definition of "pilot brands" (5 brands in `sample_conversations.jsonl` vs 10 in `ndr_events.jsonl`).

---

## 6. Requirement Traceability Matrix
*(Detailed dataset profiling in [data-audit.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/docs/data-audit.md); API contracts in [tms-contract.md](file:///c:/Users/Mukul/Desktop/reloop-ndr/docs/tms-contract.md).)*

| ID | Exact Requirement | Source Evidence | Required Component | Acceptance Criteria | Test Scenario | Priority |
|---|---|---|---|---|---|---|
| **M1** | Formal discovery note (max 2 pages) covering users, process, metrics, scope, risks | `BRIEF.md` §6 M1; `client_brief.md`; `kickoff_transcript.md` | `docs/discovery.md`, `docs/data-audit.md`, `docs/tms-contract.md` | All sections grounded in inspected files/TMS docs; <=2 pages | Manual & diff review against source files | P0 |
| **M2** | Resilient TMS client: auth, 30 RPM limiter, 429 `Retry-After`, 5xx bounded retry, pagination, idempotent writes | `BRIEF.md` §6 M2; `AGENTS.md`; `kickoff_transcript.md`; TMS `/` | TMS HTTP client + rate limiter + write-back service | Fetches all 2,000 NDRs across 40 pages; honors `Retry-After`; reuses `Idempotency-Key` on timeout/5xx | Mocked 429/500/timeout & lost-response tests; live sandbox GETs | P0 |
| **M3** | Multilingual (`en`, `hi`, `hinglish`, `ta`) reason-specific agent, structured extraction, confirmation, 1 reminder, polite closure | `BRIEF.md` §6 M3; `sample_conversations.jsonl`; `kickoff_transcript.md` | Orchestrator + state machine + LLM extractor + validators | Tailored openings per `reason_code`; asks confirmation; max 1 reminder; redirects off-topic; refuses discounts (`no_promise`) | Unit/integration tests across all 9 gold actions & 4 languages | P0 |
| **M4** | Confirmed TMS write-backs (`reattempt`, `address`, `payment-mode`, `rto`, `opt-out`) + shipment timeline; no duplicate writes | `BRIEF.md` §6 M4; `ARCHITECTURE.md` §5; TMS `/` | Write-back service + `writeback_operations` & `shipment_events` tables | Validates IST dates (0–3 days, no Sunday) & pincode serviceability before write; confirms only after 2xx/reconcile | Duplicate webhook/eval tests; invalid 5-digit pincode rejection (`CONV055`); Sunday date block | P0 |
| **M5** | Ops console: live NDR list, filters, conversation view, timeline, human takeover, DB-derived metrics | `BRIEF.md` §6 M5; `client_brief.md`; `kickoff_transcript.md` | React UI + Ops API + DB aggregate queries | Filters by status/reason/brand/language; operator takeover pauses bot; metrics match DB rows | E2E UI/API test verifying takeover suppresses bot & metrics update after rescue | P0 |
| **M6** | Safety: PII masking in LLM prompts/logs, no refund/discount promises, `STOP` opt-out + suppression | `BRIEF.md` §6 M6; `AGENTS.md`; `client_brief.md`; `CONV008`, `CONV242` | PII redactor + opt-out guard + `POST /v1/shipments/{awb}/opt-out` | Phone/address masked before LLM; `STOP` calls TMS opt-out and blocks future outbound; zero discount promises | Prompt-log PII inspection; `STOP` suppression test; `no_promise` eval cases | P0 |
| **G1** | Evaluation endpoints (`POST /api/eval/conversations`, `/messages`) + 300-conversation eval harness | `AGENTS.md`; `BRIEF.md` §7; `sample_conversations.jsonl` | Eval routes (`ENABLE_EVAL_ROUTES=true`) + eval runner script | Exact JSON request/response contract; waits for write-back; reports accuracy across 300 cases | Contract tests + full 300-conversation accuracy run | P1 |
| **G2** | Estimated INR cost per rescued shipment | `BRIEF.md` §7; `kickoff_transcript.md` | LLM token/usage logger + metrics query | Tracks measured LLM cost per conversation / confirmed rescue (< INR 10 target check) | Assert cost calculation from logged token usage rows | P1 |
| **G3** | Per-brand tone, allowed actions, and language configuration | `BRIEF.md` §3, §7; `ARCHITECTURE.md` §4 | `brand_configs` table + validation middleware | Backend enforces brand-allowed actions/languages before write-back | Test brand disallowing prepaid/RTO blocks write-back | P2 |
| **Bonus** | Pincode serviceability check (required for address flow), Hindi/Tamil script replies, outbound voice call | `BRIEF.md` §7; `kickoff_transcript.md` | `GET /v1/pincodes/{pincode}`; UTF-8 script prompts; (voice deferred) | Pincode checked pre-write (`valid && serviceable`); native `hi`/`ta` replies; voice deferred per `IMPLEMENTATION_PLAN.md` | Verify `41102`/`000000` rejected; `ta`/`hi` script output assertions | P0 (pincode/scripts) / P2 (voice) |
