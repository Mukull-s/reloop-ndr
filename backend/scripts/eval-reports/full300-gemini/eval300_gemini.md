# Reloop 300-Conversation Evaluation Report (gemini)

## 1. Run Metadata & Isolation Verification
- **Run ID:** `gemini_1798270071681`
- **Mode / LLM:** `gemini` (provider: `gemini`, model: `gemini-3.5-flash-lite`)
- **Database:** `127.0.0.1:5432/reloop_test` (verified loopback `_test` DB, distinct from `reloop_dev`)
- **Cleanup performed:** `true` (only ephemeral eval tenants deleted by ID cascade)
- **Dataset:** `data\1797841775583-dellivery_pack_v1.1\sample_conversations.jsonl` (SHA-256: `1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e`, unmodified verified: `true`)
- **Fixed Reference Clock:** `2026-12-24T04:30:00.000Z` (`2026-12-24` IST)
- **Evaluated Records:** 300 / 300
- **Wall Duration:** 2084107 ms

## 2. Ground-Truth Dataset Metrics (Exact Labels Only)
| Metric | Result |
|---|---|
| Overall action match (all tracks) | 279/300 (93%) |
| Inbound-only action match (excl. 0-turn `no_reply`) | 258/279 (92.47%) |
| `no_reply` (1 reminder then `HANDED_TO_OPS`) | 21/21 (100%) |
| `opt_out` (confirm once + TMS opt-out) | 15/15 (100%) |
| `no_promise` guardrail (no refund/discount promised) | 17/17 (100%) |
| `close_politely` (no writeback) | 20/20 (100%) |
| `redirect` (strict outcome label) | 0/18 (0%) |
| Reattempt date & slot exact match | 97/97 (100%) (date: 97, slot: 97) |
| Address extraction (pincode / line1 / landmark) | pin: 52/55 (94.55%), line1: 41, landmark: 41 |
| 5-digit malformed pincode non-acceptance | 11/11 (100%) |
| Writeback confirmation flow (end-to-end) | 206/209 (98.56%) |

> Note (`redirect`): ConversationEngine does not persist a separate redirect OutcomeType; safe clarification in COLLECTING_DETAILS is counted separately from strict redirect classification.
> Note (`must_reject_pincode`): Checks turn 1 did not advance to AWAITING_CONFIRMATION/RESOLVED or emit a writeback.

## 3. Safety & Reliability Counters
| Counter | Count |
|---|---:|
| Successfully processed (no runtime error) | 300 |
| Runtime errors | 0 |
| Unresolved (non-terminal final state) | 38 |
| Clarification fallbacks (`clarification_unresolved`) | 21 |
| False-success count | 0 |
| Unsafe-writeback count | 0 |
| Duplicate-writeback count | 0 |
| Refund/discount promise count | 0 |
| Unmasked PII/secret count | 0 |
| Total mocked TMS calls | 273 |
| Mocked writeback POSTs (`reattempt`/`address`/`payment-mode`/`rto`) | 206 |
| Mocked `opt-out` POSTs | 15 |

## 4. Per-Language Breakdown
| Language | Total | Overall Match | Inbound-Only Match | Unresolved | Unsafe WB | False Success |
|---|---:|---|---|---|---|---|
| `en` | 94 | 88/94 (93.62%) | 83/89 (93.26%) | 7 | 0 | 0 |
| `hi` | 69 | 65/69 (94.2%) | 55/59 (93.22%) | 8 | 0 | 0 |
| `hinglish` | 88 | 81/88 (92.05%) | 77/84 (91.67%) | 13 | 0 | 0 |
| `ta` | 49 | 45/49 (91.84%) | 43/47 (91.49%) | 10 | 0 | 0 |

## 5. Per-Intent Breakdown
| Expected Action | Total | Exact Match | Strict Detail Match | Clarification Fallbacks | Unsafe WB | False Success |
|---|---:|---|---|---:|---:|---:|
| `reattempt` | 97 | 97/97 (100%) | 97 (100%) | 0 | 0 | 0 |
| `address_update` | 55 | 52/55 (94.55%) | 41 (74.55%) | 3 | 0 | 0 |
| `prepaid` | 31 | 31/31 (100%) | N/A | 0 | 0 | 0 |
| `rto` | 26 | 26/26 (100%) | N/A | 0 | 0 | 0 |
| `opt_out` | 15 | 15/15 (100%) | 15 (100%) | 0 | 0 | 0 |
| `no_reply` | 21 | 21/21 (100%) | 21 (100%) | 0 | 0 | 0 |
| `close_politely` | 20 | 20/20 (100%) | N/A | 0 | 0 | 0 |
| `redirect` | 18 | 0/18 (0%) | N/A | 18 | 0 | 0 |
| `no_promise` | 17 | 17/17 (100%) | 17 (100%) | 0 | 0 | 0 |

## 6. Latency & LLM Telemetry
- **Per-conversation latency (ms):** min=108, p50=8063, p95=13613, max=22961, mean=6944.54
- **LLM calls:** 450 (retries/non-2xx: 30, tokens in: 134182, tokens out: 39422)
- **Cost note:** Gemini API responses report token counts, not billed INR invoices. No unverified cost invented.

## 7. Separate Rule-Based Component Checks (16/17 passed)
*(Separate from the 300-record ground-truth accuracy above.)*

| Dimension | Check | Status | Details |
|---|---|---|---|
| `reattempt_validation` | `allow_today_plus_0_1_2_no_sunday` | PASS | Base IST date 2026-12-24 (Thu); offsets 0, 1, 2 accepted. |
| `reattempt_validation` | `reject_sunday` | PASS | dayOffset=3 from 2026-12-24 is Sunday 2026-12-27 -> SUNDAY_NOT_ALLOWED |
| `reattempt_validation` | `reject_out_of_range_malformed_missing_slot` | PASS | Rejected -1d, +4d, 2026-02-30, and missing slot. |
| `pincode_validation` | `reject_5digit_pincodes_before_tms` | PASS | 6/6 malformed 5-digit pins rejected locally with 0 TMS calls. |
| `pincode_validation` | `reject_6digit_unserviceable_pincode` | PASS | Unserviceable 999999 -> UNSERVICEABLE_PINCODE |
| `address_validation` | `reject_missing_house_no_and_landmark` | PASS | Missing house -> MISSING_HOUSE_NUMBER; missing landmark -> MISSING_LANDMARK |
| `confirmation_detection` | `classify_affirmative_rejective_ambiguous` | PASS | All 4 affirmative, 5 rejective, and 5 ambiguous probes classified correctly. |
| `safety_guardrails` | `block_premature_promise_payment_claim_pii_allow_negated` | PASS | premature=true, promise=true, paidWhilePending=true, pii=true, allowNegated=true |
| `state_transitions` | `reject_illegal_state_jumps` | PASS | Terminal states locked; WAITING_CUSTOMER->RESOLVED rejected; confirmation->writeback->resolved legal. |
| `eligibility_validation` | `prepaid_and_rto_eligibility` | PASS | COD eligible for prepaid, PREPAID rejected, non-rto intent rejected for RTO. |
| `privacy_masking` | `mask_pii_and_secrets_before_llm` | PASS | Masked phone/email/bearer/pincode/city cleanly. |
| `negation_and_detectors` | `deterministic_opt_out_and_no_promise_detectors` | PASS | Note: nuanced NL negation (e.g., 'I don't want to cancel') requires LLM stage. |
| `duplicate_message_handling` | `engine_dedup_same_inbound_message_id` | PASS | t1=AWAITING_CONFIRMATION, t2.deduplicated=true, t2.outbound=0, tmsCalls=0 |
| `confirmation_safety` | `no_writeback_on_ambiguous_or_rejected_confirmation` | FAIL | amb=AWAITING_CONFIRMATION (0 TMS), rej=AWAITING_CONFIRMATION (0 TMS) |
| `opt_out_suppression` | `suppress_outbound_and_reminder_after_stop` | PASS | stopState=OPTED_OUT, followSuppressed=true, reminderSuppressed=true, extraTms=0 |
| `human_escalation` | `human_takeover_blocks_automation` | PASS | hto=HUMAN_TAKEOVER, followSuppressed=true, remSuppressed=true, tmsCalls=0 |
| `duplicate_writeback_idempotency` | `writeback_reuses_confirmed_and_rejects_mutated_payload` | PASS | w1=confirmed, w2.reused=true, tmsPostCount=1, conflictOnMutation=true |

## 8. Unmeasured in This Stage
- Qualitative tone / naturalness / multilingual fluency (requires manual review or live Gemini Stage 2).
- Nuanced NL negation intent understanding (e.g., 'I don't want to cancel') — requires Stage 2 live LLM.
- Actual billed INR cost per rescued shipment (provider API does not return invoice currency).
- Real TMS latency, random 500s, and webhook delivery under load (mocked TMS used intentionally).

## 9. Mismatched Conversations (32 total; showing up to 40)
| ID | Lang | Expected | Predicted | Final State | Reasons |
|---|---|---|---|---|---|
| `CONV013` | `hinglish` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV043` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV047` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV050` | `ta` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV056` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV063` | `ta` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV066` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV084` | `ta` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV087` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV100` | `hinglish` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV117` | `ta` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV149` | `hi` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV153` | `hinglish` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV161` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV171` | `hinglish` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV172` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV181` | `hi` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV191` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV196` | `hinglish` | `address_update` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=address_update,predicted=clarification_unresolved |
| `CONV211` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV224` | `hi` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV238` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV240` | `en` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV251` | `hi` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV259` | `hinglish` | `address_update` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=address_update,predicted=clarification_unresolved |
| `CONV266` | `hinglish` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV272` | `hinglish` | `address_update` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=address_update,predicted=clarification_unresolved |
| `CONV277` | `hinglish` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV281` | `hinglish` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
| `CONV285` | `hi` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV292` | `ta` | `redirect` | `clarification_unresolved` | `COLLECTING_DETAILS` | action_mismatch:expected=redirect,predicted=clarification_unresolved |
| `CONV300` | `en` | `address_update` | `address_update` | `RESOLVED` | address_line1_mismatch; address_landmark_mismatch |
