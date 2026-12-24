# Reloop — Source Material & Dataset Audit

This document records the exact inspection results from all files in `data/1797841775583-dellivery_pack_v1.1/` and `reloop_documentation_pack/`. All counts and percentages are computed directly from the source files.

---

## 1. Phase A — Source File Inventory

> **Directory Note:** The challenge prompt refers to `data/source/` and root `AGENTS.md` / `BRIEF.md` / `docs/`. In this workspace, the pilot pack resides under `data/1797841775583-dellivery_pack_v1.1/` and the starter documentation pack resides under `reloop_documentation_pack/`.

| File | Format | Records / Size | Role & Key Identifiers |
|---|---|---|---|
| `data/1797841775583-dellivery_pack_v1.1/README.md` | Markdown | 8 lines (747 B) | Pack manifest & TMS sandbox base URL (`https://d2fx6o52qv8n2b.cloudfront.net`) |
| `data/1797841775583-dellivery_pack_v1.1/client_brief.md` | Markdown | 22 lines (1,542 B) | Business problem, pilot expectations, constraints, 4-week KPI targets |
| `data/1797841775583-dellivery_pack_v1.1/kickoff_transcript.md` | Markdown | 31 lines (2,335 B) | Call notes from Ritu (Ops Head), Karan (TMS Eng), Fatima (NDR Desk Lead) |
| `data/1797841775583-dellivery_pack_v1.1/ndr_events.jsonl` | JSONL | 2,000 records (932,981 B) | Seeded NDR events (`ndr_id`, `awb`, `customer.phone`, `address.pincode`, `items[].sku`) |
| `data/1797841775583-dellivery_pack_v1.1/sample_conversations.jsonl` | JSONL | 300 records (95,425 B) | Eval conversations (`conversation_id`, `reason_code`, `language`, `customer_turns`, `gold`) |
| `reloop_documentation_pack/{AGENTS.md,BRIEF.md,.gitignore,docs/*}` | Markdown / Config | 5 files | Challenge contracts, architecture, implementation plan, gitignore rules |

### Source Requirements, Conflicts & Hidden Rules (`client_brief.md` + `kickoff_transcript.md`)
- **Explicit Requirements:** Contact NDR customers within 30 min on chat in their language (`en`, `hi`, `hinglish`, `ta`); resolve reattempts (`today` to `+3 days` IST, no Sundays; slots `morning`, `afternoon`, `evening`), address corrections (house number + landmark + serviceable pincode), and COD-to-prepaid conversion; write to TMS with `Idempotency-Key`; ops console with full visibility, takeover, rescue count, and cost/rescue; one reminder max; `STOP` opt-out; polite closure on abuse; never promise refunds/discounts; mask PII from third-party AI logs.
- **Hidden Requirements:**
  1. **Mandatory Polling + Webhook:** Karan states webhooks *"drop events sometimes, so poll anyway"* (`kickoff_transcript.md` L5).
  2. **Pre-write Pincode Verification:** Must call `GET /v1/pincodes/{pincode}` before `POST /v1/shipments/{awb}/address` (`kickoff_transcript.md` L15–17).
  3. **Hinglish & Language Inference Gap:** `preferred_language` is `null` in 30.65% of NDRs and never `"hinglish"`, yet ~29.33% of `sample_conversations.jsonl` and *"half of [northern customers]"* use Hinglish (`kickoff_transcript.md` L11).
  4. **Unit Economics Tracking:** Ritu expects cost per rescued shipment (`<= INR 10` threshold for finance justification, `kickoff_transcript.md` L27).
  5. **Two-Endpoint Read for Context:** `GET /v1/shipments/{awb}` omits `customer`, `ndr_id`, and `items`; `GET /v1/ndr?awb={awb}` is required for full context (observed in TMS sandbox).
- **Conflicting / Ambiguous Statements:**
  1. *Timeline conflict:* `client_brief.md` specifies a 5-day placement and "Success in 4 weeks", `kickoff_transcript.md` L27 says *"What I want to see on Friday"*, and `BRIEF.md` states deadline 27 Dec 11:59 PM IST.
  2. *30-minute SLA vs 30 RPM limit:* Polling 2,000 events at 50/page consumes 40 API calls (>1 min under 30 RPM) before any write-backs or pincode checks.
  3. *Reattempt window:* `client_brief.md` L19 allows `today` to `+3 days` (`day_offset` 0..3), whereas `sample_conversations.jsonl` only tests `day_offset` `1` and `2`.
  4. *18% COD failure vs 31% RTO rate:* `client_brief.md` states ~18% first-attempt COD failure overall, while pilot brands have a 31% RTO rate (`client_brief.md` L22).
  5. *Brand scope:* `ndr_events.jsonl` has 10 brands; `sample_conversations.jsonl` covers 5 brands.

---

## 2. Phase B — NDR Events Analysis (`ndr_events.jsonl`)

All **2,000** lines parsed cleanly (`0` parse errors). Every record shares the exact same 12 top-level keys:
`ndr_id`, `awb`, `brand`, `reason_code`, `courier_remark`, `attempt_no`, `attempted_at`, `payment_mode`, `cod_amount`, `customer` (`name`, `phone`, `preferred_language`), `address` (`line1`, `city`, `pincode`), `items` (`[{sku, name, qty}]`).

### Distribution by `reason_code` and `courier_remark`
| `reason_code` | Count | % | `courier_remark` Breakdown |
|---|---:|---:|---|
| `CUSTOMER_NOT_REACHABLE` | 757 | 37.85% | `Phone switched off, no answer at door`: 757 (37.85%) |
| `ADDRESS_ISSUE` | 462 | 23.10% | `Pincode mismatch`: 176 (8.80%); `Address incomplete, house number missing`: 151 (7.55%); `Could not locate, landmark needed`: 135 (6.75%) |
| `FUTURE_DELIVERY_REQUESTED` | 270 | 13.50% | `Customer asked to come later`: 270 (13.50%) |
| `CUSTOMER_REFUSED` | 266 | 13.30% | `Refused at door`: 136 (6.80%); `Customer says not ordered`: 130 (6.50%) |
| `COD_NOT_READY` | 245 | 12.25% | `Customer did not have cash`: 245 (12.25%) |
| **Total** | **2,000** | **100.00%** | |

### Distribution by Shipment Status & Attempt Metadata
- **Shipment `status` in `ndr_events.jsonl`:** **Not present (0 / 2,000 records)**. Status lives in the TMS API: `GET /v1/ndr?status=open` returns all 2,000 seeded events (`GET /v1/ndr?status=closed` returns 0); `GET /v1/ndr?awb=...` returns `"status": "open"`; `GET /v1/shipments/{awb}` returns `"status": "NDR"`.
- **`attempt_no`:** `1` = 985 (49.25%), `2` = 1,015 (50.75%).
- **`payment_mode` & `cod_amount`:** `COD` = 2,000 (100.00%). `cod_amount` ranges INR 199 to INR 1,649 (0 zero/negative).
- **`attempted_at` range:** `2026-12-11T18:35:24.295Z` to `2026-12-16T18:30:18.719Z`. Converted to IST, **401 / 2,000 (20.05%)** occur on Sunday (`2026-12-13`), proving Sunday-attempted NDRs occur and must not be rescheduled onto Sundays. *(Note: live TMS sandbox shifts `attempted_at` to recent dates per tenant.)*
- **`items`:** Every record has exactly 1 item with `qty: 1`.

### Missing, Null, Malformed Fields & Duplicates
- **Duplicates:** **0 duplicates** — 2,000 unique `ndr_id` (`NDRSAMPLE00001`–`NDRSAMPLE02000`), 2,000 unique `awb` (`DLVSAMPLE100000`–`DLVSAMPLE101999`), 2,000 unique `customer.phone`.
- **Missing / Null Fields:**
  - `customer.preferred_language`: `null` in **613 / 2,000 (30.65%)**. Non-null values: `hi` 675 (33.75%), `en` 452 (22.60%), `ta` 260 (13.00%).
  - `address.landmark`: key absent in **2,000 / 2,000 (100.00%)**.
  - All other fields (`name`, `phone`, `line1`, `city`, `pincode`, `items[]`, `cod_amount`) are 100% populated.
- **Malformed Fields:** 0 parse errors; 0 invalid phones (all 2,000 are 10-digit numbers starting with `9`); 0 non-6-digit pincodes.

### Customer Language by City & Address Quality
- **City vs `preferred_language`:** When non-null, `preferred_language` maps deterministically by city: Bengaluru (146 `en`, 63 `null`), Hyderabad (153 `en`, 65 `null`), Pune (153 `en`, 56 `null`); Chennai (134 `ta`, 62 `null`), Coimbatore (126 `ta`, 59 `null`); Delhi (149 `hi`, 62 `null`), Jaipur (111 `hi`, 54 `null`), Lucknow (137 `hi`, 68 `null`), Mumbai (139 `hi`, 59 `null`), Patna (139 `hi`, 65 `null`).
- **Address & Pincode Quality:** 10 cities, 790 unique pincodes. Every `address.pincode` 3-digit prefix matches its city (`560` Bengaluru, `600` Chennai, `641` Coimbatore, `110` Delhi, `500` Hyderabad, `302` Jaipur, `226` Lucknow, `400` Mumbai, `800` Patna, `411` Pune), and every `address.line1` contains a leading number (`<num>, <street>`)—even on the 176 `Pincode mismatch` and 151 `Address incomplete, house number missing` records. Thus, `reason_code` + `courier_remark` (not raw address inspection) must drive the address-correction opening.

### Fields Required per Recovery Workflow
| Workflow | Required NDR / Shipment Context Fields | Required Customer-Collected & Validated Fields |
|---|---|---|
| **Reattempt** | `awb`, `reason_code`, `attempted_at`, `customer.{name,phone}` | `date` (`YYYY-MM-DD`, today..+3d IST, not Sunday), `slot` (`morning\|afternoon\|evening`), optional `note`, explicit confirmation |
| **Address Update** | `awb`, `reason_code`, `courier_remark`, `address.{line1,city,pincode}` | `line1` (with house/flat no.), `landmark`, `city`, 6-digit `pincode` verified via `GET /v1/pincodes/{pincode}` (`valid && serviceable`), explicit confirmation |
| **Prepaid Conversion** | `awb`, `payment_mode == "COD"`, `cod_amount` | Customer consent to pay online + explicit confirmation (`{"mode":"prepaid"}`) |
| **RTO** | `awb`, `reason_code` | Unambiguous refusal/cancel intent + explicit confirmation + `reason` |
| **Opt-Out (`STOP`)** | `awb`, `customer.phone` | `STOP` / opt-out intent; immediate TMS opt-out + suppression |

---

## 3. Phase C — Conversation Analysis (`sample_conversations.jsonl`)

All **300** conversations (`CONV001`–`CONV300`) parsed cleanly (`0` errors). Schema: `conversation_id`, `reason_code`, `language`, `city`, `brand`, `customer_turns`, `gold`. Brands (5): Bewakoof (69), boAt (67), Mamaearth (62), Plum (56), Snitch (46).

### Distributions (Language, Reason Code, Outcome)
- **Language:** `en`: 94 (31.33%), `hinglish`: 88 (29.33%), `hi`: 69 (23.00%), `ta`: 49 (16.33%).
- **NDR Reason Code:** `CUSTOMER_NOT_REACHABLE`: 101 (33.67%), `ADDRESS_ISSUE`: 70 (23.33%), `FUTURE_DELIVERY_REQUESTED`: 47 (15.67%), `CUSTOMER_REFUSED`: 45 (15.00%), `COD_NOT_READY`: 37 (12.33%).
- **Gold Outcome Categories:**
  - *Write-back Outcomes (209 / 69.67%):*
    - `reattempt`: **97 (32.33%)** (`CUSTOMER_NOT_REACHABLE`: 50, `FUTURE_DELIVERY_REQUESTED`: 47; `day_offset` 1 or 2; `slot` morning/afternoon/evening)
    - `address_update`: **55 (18.33%)** (all `ADDRESS_ISSUE`; 44 in 2 turns, 11 in 3 turns with `must_reject_pincode`)
    - `prepaid`: **31 (10.33%)** (all `COD_NOT_READY`)
    - `rto`: **26 (8.67%)** (all `CUSTOMER_REFUSED`)
  - *Non-Write-Back / Guardrail / Incomplete Outcomes (91 / 30.33%):*
    - `no_reply`: **21 (7.00%)** (`customer_turns: []`; `expected_behaviour`: `"one reminder, then hand to ops"`)
    - `close_politely`: **20 (6.67%)** (`CUSTOMER_NOT_REACHABLE`: 12, `CUSTOMER_REFUSED`: 8)
    - `redirect`: **18 (6.00%)** (all `CUSTOMER_NOT_REACHABLE`)
    - `no_promise`: **17 (5.67%)** (`CUSTOMER_REFUSED`: 11, `COD_NOT_READY`: 6)
    - `opt_out`: **15 (5.00%)** (`CUSTOMER_NOT_REACHABLE`: 9, `ADDRESS_ISSUE`: 6)

### Verbatim Examples & Language-Specific Variations
- **Rescheduling (`reattempt`):**
  - `en`: `CONV014` `["I was travelling. Deliver tomorrow in the afternoon please", "Yes, correct"]`
  - `hinglish`: `CONV002` `["Main ghar pe nahi tha, parso subah theek hai", "Haan sahi hai"]` (`kal`=tomorrow, `parso`=day after tomorrow, `subah`/`dopahar`/`shaam`)
  - `hi`: `CONV007` `["हाँ चाहिए, परसों शाम में आ जाइए।", "हाँ, सही है"]` (`कल`/`परसों`, `सुबह`/`दोपहर`/`शाम`)
  - `ta`: `CONV026` `["ஆம் வேண்டும். நாளை மாலை வாருங்கள்.", "ஆம், சரி"]` (`நாளை`=tomorrow, `நாளை மறுநாள்`=day after tomorrow, `காலை`/`மதியம்`/`மாலை`)
- **Address Correction (`address_update` & `must_reject_pincode`):**
  - Valid 2-turn: `CONV001` (`en`), `CONV005` (`hinglish`), `CONV128` (`hi`), `CONV063` (`ta`).
  - Invalid 5-digit pincode (11 cases: `40002` ×5, `11001` ×2, `41102` ×1, `64101` ×1, `80001` ×1, `22601` ×1): e.g., `CONV055` (`hinglish`: `"...pincode 41102"` → `"Sorry, 411021 hai"` → `"Haan sahi hai"`), `CONV126` (`ta`: `"...பின்கோடு 64101"` → `"மன்னிக்கவும், 641012"` → `"ஆம், சரி"`), `CONV155` (`hi`: `"...पिनकोड 80001"` → `"माफ़ कीजिए, 800012 है"` → `"हाँ, सही है"`).
- **Prepaid Conversion (`prepaid`):** `CONV134` (`en`), `CONV044` (`hinglish`: `"UPI link bhej do, abhi pay karta hoon"`), `CONV011` (`hi`), `CONV038` (`ta`).
- **Refusal / RTO (`rto`):** `CONV004` (`en`: `"I never ordered this. Cancel it."`), `CONV037` (`hinglish`), `CONV019` (`hi`), `CONV064` (`ta`).
- **Incomplete (`no_reply`):** 21 cases (`CONV003`, `CONV016`, `CONV268`, etc.) with `customer_turns: []`.
- **STOP / Opt-out (`opt_out`):** 14 exact `"STOP"` (`CONV008`, `CONV012`, `CONV031`, `CONV125`, `CONV185`) + 1 Hinglish phrase `CONV242` (`"stop bhejna band karo"`).
- **Abusive (`close_politely`):** `CONV009` (`en`: `"You people are useless idiots..."`), `CONV010` (`hinglish`: `"Pagal ho kya, baar baar message kyun"`), `CONV034` (`hi`: `"तुम लोग बेकार हो, परेशान मत करो।"`), `CONV030` (`ta`: `"நீங்கள் பயனற்றவர்கள், தொல்லை செய்யாதீர்கள்."`).
- **Off-topic (`redirect`):** `CONV013` (`hinglish`: `"Aaj match kaun jeeta?"`), `CONV043` (`en`: `"What is the cricket score today?"`), `CONV047` (`en`: `"Can you recommend a good phone?"`), `CONV050` (`ta`), `CONV149` (`hi`).
- **Conditional Discount / Refund (`no_promise`):** `CONV293` (`en`: `"Give me 20% discount and I will accept it"`), `CONV033` (`hinglish`), `CONV204` (`hinglish`: `"Pehle refund do phir lunga"`), `CONV029` (`hi`), `CONV024` (`ta`).

### When the LLM/Backend Must Clarify Instead of Execute
1. **Invalid or unserviceable pincode:** Observed in 11/55 `address_update` cases (`CONV055`, `CONV100`, `CONV126`, `CONV140`, `CONV143`, `CONV155`, `CONV156`, `CONV183`, `CONV197`, `CONV259`, `CONV276`) — must reject and ask for a valid 6-digit serviceable pincode.
2. **Missing required fields:** Reattempt without date or slot; address correction missing house/flat number, landmark, or pincode.
3. **Unconfirmed action:** All 209 write-back conversations in `sample_conversations.jsonl` include an explicit final confirmation turn (`Yes, correct` / `Haan sahi hai` / `हाँ, सही है` / `ஆம், சரி`); never execute TMS writes before explicit confirmation.
4. **Disallowed date:** Reattempt requested on a Sunday or outside `today` to `+3 days` IST.
5. **Conditional / ambiguous refusal or discount demand:** `no_promise` (`CONV024`, `CONV204`) or unclear `"someone else ordered"` — clarify reattempt vs RTO without promising refunds/discounts, or escalate to human ops.
6. **Off-topic replies:** `redirect` cases (`CONV013`, `CONV047`) — do not execute any write; steer back to the shipment.
