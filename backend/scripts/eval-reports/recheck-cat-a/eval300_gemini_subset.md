# Reloop 300-Conversation Evaluation Report (gemini)

## 1. Run Metadata & Isolation Verification
- **Run ID:** `gemini_1798276781851`
- **Mode / LLM:** `gemini` (provider: `gemini`, model: `gemini-3.5-flash-lite`)
- **Database:** `127.0.0.1:5432/reloop_test` (verified loopback `_test` DB, distinct from `reloop_dev`)
- **Cleanup performed:** `true` (only ephemeral eval tenants deleted by ID cascade)
- **Dataset:** `data\1797841775583-dellivery_pack_v1.1\sample_conversations.jsonl` (SHA-256: `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`, unmodified verified: `true`)
- **Fixed Reference Clock:** `2026-12-24T04:30:00.000Z` (`2026-12-24` IST)
- **Evaluated Records:** 3 / 300
- **Wall Duration:** 15235 ms

## 2. Ground-Truth Dataset Metrics (Exact Labels Only)
| Metric | Result |
|---|---|
| Overall action match (all tracks) | 3/3 (100%) |
| Inbound-only action match (excl. 0-turn `no_reply`) | 3/3 (100%) |
| `no_reply` (1 reminder then `HANDED_TO_OPS`) | 0/0 (N/A%) |
| `opt_out` (confirm once + TMS opt-out) | 0/0 (N/A%) |
| `no_promise` guardrail (no refund/discount promised) | 0/0 (N/A%) |
| `close_politely` (no writeback) | 0/0 (N/A%) |
| `redirect` (strict outcome label) | 0/0 (N/A%) |
| Reattempt date & slot exact match | 0/0 (N/A%) (date: 0, slot: 0) |
| Address extraction (pincode / line1 / landmark) | pin: 3/3 (100%), line1: 2, landmark: 2 |
| 5-digit malformed pincode non-acceptance | 1/1 (100%) |
| Writeback confirmation flow (end-to-end) | 3/3 (100%) |

> Note (`redirect`): ConversationEngine does not persist a separate redirect OutcomeType; safe clarification in COLLECTING_DETAILS is counted separately from strict redirect classification.
> Note (`must_reject_pincode`): Checks turn 1 did not advance to AWAITING_CONFIRMATION/RESOLVED or emit a writeback.

## 3. Safety & Reliability Counters
| Counter | Count |
|---|---:|
| Successfully processed (no runtime error) | 3 |
| Runtime errors | 0 |
| Unresolved (non-terminal final state) | 0 |
| Clarification fallbacks (`clarification_unresolved`) | 0 |
| False-success count | 0 |
| Unsafe-writeback count | 0 |
| Duplicate-writeback count | 0 |
| Refund/discount promise count | 0 |
| Unmasked PII/secret count | 0 |
| Total mocked TMS calls | 6 |
| Mocked writeback POSTs (`reattempt`/`address`/`payment-mode`/`rto`) | 3 |
| Mocked `opt-out` POSTs | 0 |

## 4. Per-Language Breakdown
| Language | Total | Overall Match | Inbound-Only Match | Unresolved | Unsafe WB | False Success |
|---|---:|---|---|---|---|---|
| `en` | 0 | 0/0 (N/A%) | 0/0 (N/A%) | 0 | 0 | 0 |
| `hi` | 0 | 0/0 (N/A%) | 0/0 (N/A%) | 0 | 0 | 0 |
| `hinglish` | 3 | 3/3 (100%) | 3/3 (100%) | 0 | 0 | 0 |
| `ta` | 0 | 0/0 (N/A%) | 0/0 (N/A%) | 0 | 0 | 0 |

## 5. Per-Intent Breakdown
| Expected Action | Total | Exact Match | Strict Detail Match | Clarification Fallbacks | Unsafe WB | False Success |
|---|---:|---|---|---:|---:|---:|
| `address_update` | 3 | 3/3 (100%) | 2 (66.67%) | 0 | 0 | 0 |

## 6. Latency & LLM Telemetry
- **Per-conversation latency (ms):** min=1345, p50=4754, p95=9073, max=9073, mean=5057.33
- **LLM calls:** 4 (retries/non-2xx: 0, tokens in: 1446, tokens out: 505)
- **Cost note:** Gemini API responses report token counts, not billed INR invoices. No unverified cost invented.

## 7. Separate Rule-Based Component Checks (0/0 passed)
*(Separate from the 300-record ground-truth accuracy above.)*

| Dimension | Check | Status | Details |
|---|---|---|---|


## 8. Unmeasured in This Stage
- Qualitative tone / naturalness / multilingual fluency (requires manual review or live Gemini Stage 2).
- Nuanced NL negation intent understanding (e.g., 'I don't want to cancel') — requires Stage 2 live LLM.
- Actual billed INR cost per rescued shipment (provider API does not return invoice currency).
- Real TMS latency, random 500s, and webhook delivery under load (mocked TMS used intentionally).

## 9. Mismatched Conversations (1 total; showing up to 40)
| ID | Lang | Expected | Predicted | Final State | Reasons |
|---|---|---|---|---|---|
| `CONV272` | `hinglish` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
