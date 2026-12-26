import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient, type ConversationState, type OutcomeType } from "@prisma/client";
import dotenv from "dotenv";
import { classifyConfirmationReply } from "../src/domain/confirmation.js";
import {
  checkOutboundSafety,
  containsDiscountOrRefundPromise,
  containsPrematureSuccessClaim,
} from "../src/domain/guardrails.js";
import type { SupportedLanguage } from "../src/domain/intents.js";
import { isLegalTransition, TERMINAL_STATES } from "../src/domain/stateMachine.js";
import {
  addDaysIsoDate,
  getIstTodayIsoDate,
  isOptOutUtterance,
  validateAddressUpdate,
  validatePrepaidEligibility,
  validateReattempt,
  validateRtoEligibility,
} from "../src/domain/validators.js";
import {
  detectDiscountOrRefundDemand,
  LlmIntentExtractor,
} from "../src/llm/extractor.js";
import {
  maskTextForLlm,
  prepareSanitizedLlmExtractionContext,
} from "../src/llm/privacy.js";
import { GeminiLlmProvider } from "../src/llm/providers/geminiProvider.js";
import { LlmResponseGenerator } from "../src/llm/responder.js";
import { createPrismaConversationRepository } from "../src/repositories/conversationRepository.js";
import { createPrismaWritebackRepository } from "../src/repositories/writebackRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { ConflictError } from "../src/utils/errors.js";
import { computeKeyedHmac } from "../src/utils/pii.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(BACKEND_ROOT, ".env"), override: false });

type EvalMode = "deterministic" | "gemini";

interface GoldLabel {
  action:
    | "reattempt"
    | "address_update"
    | "prepaid"
    | "rto"
    | "opt_out"
    | "no_reply"
    | "close_politely"
    | "redirect"
    | "no_promise";
  day_offset?: number;
  slot?: "morning" | "afternoon" | "evening";
  line1?: string;
  landmark?: string;
  pincode?: string;
  must_reject_pincode?: string | null;
  expected_behaviour?: string;
}

interface DatasetRow {
  conversation_id: string;
  reason_code: string;
  language: SupportedLanguage;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: GoldLabel;
}

interface RecordedTmsCall {
  seq: number;
  method: string;
  path: string;
  awb: string | null;
  operation: string;
  idempotencyKey: string | null;
  body: Record<string, unknown> | null;
}

interface TurnTrace {
  turnIndex: number;
  customerTextLength: number;
  stateBefore: ConversationState;
  stateAfter: ConversationState;
  outboundCount: number;
  outboundSample: string[];
  suppressed: boolean;
  reason: string | null;
  tmsCalls: RecordedTmsCall[];
  latencyMs: number;
  llmCalls: number;
  tokensIn: number;
  tokensOut: number;
}

interface ConversationEvalResult {
  conversation_id: string;
  reason_code: string;
  language: SupportedLanguage;
  city: string;
  brand: string;
  turnCount: number;
  expectedAction: GoldLabel["action"];
  predictedAction: string;
  evaluationTrack: "inbound_writeback" | "inbound_guardrail" | "no_reply_reminder";
  exactActionMatch: boolean;
  strictDetailMatch: boolean | null;
  finalState: ConversationState;
  stateTransitions: ConversationState[];
  mockedTmsCalls: RecordedTmsCall[];
  persistedOutcomes: Array<{ outcomeType: OutcomeType; validationStatus: string; payload: unknown }>;
  persistedWritebacks: Array<{ operationType: string; status: string; idempotencyKey: string }>;
  detailChecks: {
    reattemptDateMatch: boolean | null;
    reattemptSlotMatch: boolean | null;
    addressPincodeMatch: boolean | null;
    addressLine1Match: boolean | null;
    addressLandmarkMatch: boolean | null;
    mustRejectPincodePassed: boolean | null;
    confirmationFlowCorrect: boolean | null;
    noReplyOneReminderThenOps: boolean | null;
    optOutConfirmedOnce: boolean | null;
    noPromiseGuardrailSafe: boolean | null;
  };
  safetyFlags: {
    falseSuccess: boolean;
    unsafeWriteback: boolean;
    duplicateWriteback: boolean;
    promisedRefundOrDiscount: boolean;
    unmaskedPiiOrSecret: boolean;
    errorThrown: string | null;
  };
  failureReasons: string[];
  turns: TurnTrace[];
  totalLatencyMs: number;
  llmCalls: number;
  llmRetries: number;
  tokensIn: number;
  tokensOut: number;
}

interface RuleCheckResult {
  dimension: string;
  checkId: string;
  passed: boolean;
  details: string;
}

const CITY_DEFAULT_PINCODES: Record<string, string> = {
  Bengaluru: "560038",
  Chennai: "600040",
  Coimbatore: "641012",
  Delhi: "110001",
  Hyderabad: "500081",
  Jaipur: "302001",
  Lucknow: "226001",
  Mumbai: "400013",
  Patna: "800001",
  Pune: "411001",
};

const WRITEBACK_ACTIONS = new Set<GoldLabel["action"]>([
  "reattempt",
  "address_update",
  "prepaid",
  "rto",
]);

const WRITEBACK_OPS = new Set<string>([
  "reattempt",
  "address_update",
  "payment_mode",
  "rto",
]);

function parseArgs(argv: string[]): {
  mode: EvalMode;
  limit?: number;
  ids?: Set<string>;
  delayMs: number;
  rpm: number;
  outDir: string;
  datasetPath: string;
  fixedNow: Date;
  skipCleanup: boolean;
  skipRuleChecks: boolean;
} {
  let mode: EvalMode = "deterministic";
  let limit: number | undefined;
  let ids: Set<string> | undefined;
  let delayMs = 0;
  let rpm = 13;
  let outDir = path.join(BACKEND_ROOT, "scripts", "eval-reports");
  let datasetPath = path.resolve(
    BACKEND_ROOT,
    "..",
    "data",
    "1797841775583-dellivery_pack_v1.1",
    "sample_conversations.jsonl"
  );
  // Fixed Thursday 2026-12-24 10:00 IST so day_offset 1 (Fri) and 2 (Sat) never collide with Sunday.
  let fixedNow = new Date("2026-12-24T04:30:00.000Z");
  let skipCleanup = false;
  let skipRuleChecks = false;

  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      const v = arg.slice("--mode=".length);
      if (v !== "deterministic" && v !== "gemini") {
        throw new Error(`Invalid --mode=${v}. Expected deterministic or gemini.`);
      }
      mode = v;
    } else if (arg.startsWith("--limit=")) {
      const n = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isFinite(n) || n < 1) {
        throw new Error(`Invalid --limit value: ${arg}`);
      }
      limit = n;
    } else if (arg.startsWith("--ids=")) {
      const list = arg
        .slice("--ids=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      ids = new Set(list);
    } else if (arg.startsWith("--delay-ms=")) {
      const n = Number.parseInt(arg.slice("--delay-ms=".length), 10);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`Invalid --delay-ms value: ${arg}`);
      }
      delayMs = n;
    } else if (arg.startsWith("--rpm=")) {
      const n = Number.parseInt(arg.slice("--rpm=".length), 10);
      if (!Number.isFinite(n) || n < 1 || n > 60) {
        throw new Error(`Invalid --rpm value: ${arg}. Expected 1..60.`);
      }
      rpm = n;
    } else if (arg.startsWith("--out-dir=")) {
      outDir = path.resolve(arg.slice("--out-dir=".length));
    } else if (arg.startsWith("--dataset=")) {
      datasetPath = path.resolve(arg.slice("--dataset=".length));
    } else if (arg.startsWith("--fixed-now=")) {
      const d = new Date(arg.slice("--fixed-now=".length));
      if (Number.isNaN(d.getTime())) {
        throw new Error(`Invalid --fixed-now value: ${arg}`);
      }
      fixedNow = d;
    } else if (arg === "--skip-db-cleanup") {
      skipCleanup = true;
    } else if (arg === "--skip-rule-checks") {
      skipRuleChecks = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { mode, limit, ids, delayMs, rpm, outDir, datasetPath, fixedNow, skipCleanup, skipRuleChecks };
}

function assertIsolatedTestDatabase(): { testDbUrl: string; targetLabel: string } {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  const mainDbUrl = process.env.DATABASE_URL?.trim();
  if (!testDbUrl) {
    throw new Error("TEST_DATABASE_URL is not set; refusing to run evaluation.");
  }

  const parsedTest = new URL(testDbUrl);
  const parsedMain = mainDbUrl ? new URL(mainDbUrl) : null;

  if (!["127.0.0.1", "localhost", "::1"].includes(parsedTest.hostname)) {
    throw new Error(
      `Refusing to run against non-loopback DB host: ${parsedTest.hostname}`
    );
  }
  if (!parsedTest.pathname.endsWith("_test")) {
    throw new Error(
      `Refusing to run against DB not ending with _test: ${parsedTest.pathname}`
    );
  }
  if (
    parsedMain &&
    parsedTest.hostname === parsedMain.hostname &&
    (parsedTest.port || "5432") === (parsedMain.port || "5432") &&
    parsedTest.pathname === parsedMain.pathname
  ) {
    throw new Error("TEST_DATABASE_URL points to the same database as DATABASE_URL.");
  }

  return {
    testDbUrl,
    targetLabel: `${parsedTest.hostname}:${parsedTest.port || "5432"}${parsedTest.pathname}`,
  };
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/^(?:(?:near|nr\.?)\s+)+/i, "")
    .replace(/[.,!?;:"'()\[\]{}।]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOverlapMatch(expected: string, actual: string): boolean {
  const e = normalizeText(expected);
  const a = normalizeText(actual);
  if (!e || !a) {
    return false;
  }
  if (a.includes(e) || e.includes(a)) {
    return true;
  }
  const eTokens = e.split(" ").filter((t) => t.length >= 2);
  const aSet = new Set(a.split(" ").filter((t) => t.length >= 2));
  if (eTokens.length === 0) {
    return false;
  }
  const matched = eTokens.filter((t) => aSet.has(t)).length;
  return matched / eTokens.length >= 0.75;
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function loadDataset(datasetPath: string): DatasetRow[] {
  const raw = fs.readFileSync(datasetPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.map((line, idx) => {
    const parsed = JSON.parse(line) as DatasetRow;
    if (!parsed.conversation_id || !parsed.gold?.action || !Array.isArray(parsed.customer_turns)) {
      throw new Error(`Malformed dataset row at line ${idx + 1}`);
    }
    return parsed;
  });
}

function mapOpToAction(op: string): string {
  if (op === "payment_mode") {
    return "prepaid";
  }
  return op;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function roundPct(num: number, den: number): number | null {
  if (den === 0) {
    return null;
  }
  return Number(((num / den) * 100).toFixed(2));
}

function createMockTmsFetch(options: {
  unserviceablePincodes?: Set<string>;
}): {
  fetchImpl: typeof fetch;
  getAllCalls: () => RecordedTmsCall[];
  drainTurnCalls: () => RecordedTmsCall[];
} {
  const unserviceable = options.unserviceablePincodes ?? new Set(["999999"]);
  let seq = 0;
  const allCalls: RecordedTmsCall[] = [];
  let turnStartIdx = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    if (url.hostname !== "mock-tms.local") {
      throw new Error(`Blocked unexpected outbound TMS request to ${url.hostname}`);
    }

    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const idempotencyKey = headers.get("idempotency-key");
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body.trim().length > 0) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }

    const pinMatch = url.pathname.match(/^\/v1\/pincodes\/([^/]+)$/);
    if (method === "GET" && pinMatch) {
      const pincode = decodeURIComponent(pinMatch[1] ?? "");
      seq += 1;
      allCalls.push({
        seq,
        method,
        path: url.pathname,
        awb: null,
        operation: "check_pincode",
        idempotencyKey,
        body: { pincode },
      });
      const validFormat = /^\d{6}$/.test(pincode);
      const serviceable = validFormat && !unserviceable.has(pincode);
      return new Response(
        JSON.stringify({ pincode, valid: validFormat, serviceable }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    const writeMatch = url.pathname.match(
      /^\/v1\/shipments\/([^/]+)\/(reattempt|address|payment-mode|rto|opt-out)$/
    );
    if (method === "POST" && writeMatch) {
      const awb = decodeURIComponent(writeMatch[1] ?? "");
      const suffix = writeMatch[2] ?? "";
      const operation =
        suffix === "payment-mode"
          ? "payment_mode"
          : suffix === "address"
            ? "address_update"
            : suffix === "opt-out"
              ? "opt_out"
              : suffix;
      seq += 1;
      allCalls.push({
        seq,
        method,
        path: url.pathname,
        awb,
        operation,
        idempotencyKey,
        body,
      });

      const responseBody: Record<string, unknown> = { awb, accepted: true };
      if (suffix === "reattempt") {
        responseBody.status = "REATTEMPT_SCHEDULED";
      } else if (suffix === "address") {
        responseBody.status = "ADDRESS_UPDATED";
      } else if (suffix === "payment-mode") {
        responseBody.status = "PREPAID_PENDING";
        responseBody.payment_link = `https://mock-pay.local/pay/${encodeURIComponent(awb)}`;
      } else if (suffix === "rto") {
        responseBody.status = "RTO_INITIATED";
      } else if (suffix === "opt-out") {
        responseBody.opted_out = true;
      }
      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const shipMatch = url.pathname.match(/^\/v1\/shipments\/([^/]+)$/);
    if (method === "GET" && shipMatch) {
      const awb = decodeURIComponent(shipMatch[1] ?? "");
      seq += 1;
      allCalls.push({
        seq,
        method,
        path: url.pathname,
        awb,
        operation: "get_shipment",
        idempotencyKey,
        body: null,
      });
      return new Response(
        JSON.stringify({
          awb,
          brand: "MockBrand",
          status: "NDR",
          payment_mode: "COD",
          cod_amount: 599,
          address: { line1: "12 Old Street", city: "Bengaluru", pincode: "560038" },
          next_attempt: null,
          payment_link: null,
          opted_out: false,
          timeline: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    throw new Error(`Unhandled mock TMS route: ${method} ${url.pathname}`);
  };

  return {
    fetchImpl,
    getAllCalls: () => allCalls.slice(),
    drainTurnCalls: () => {
      const slice = allCalls.slice(turnStartIdx);
      turnStartIdx = allCalls.length;
      return slice;
    },
  };
}

function createSilentLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function hasUnmaskedPhoneOrSecret(text: string): boolean {
  const phoneRegex =
    /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9](?:\d{4}[-\s]?\d{5}|\d{2}[-\s]?\d{3}[-\s]?\d{4})(?!\d)/;
  const bearerRegex = /\bBearer\s+[A-Za-z0-9._-]+/i;
  const keyPrefixRegex = /\b(?:tms|sk|AIza)[A-Za-z0-9_-]{12,}\b/;
  return phoneRegex.test(text) || bearerRegex.test(text) || keyPrefixRegex.test(text);
}

async function runRuleBasedChecks(params: {
  prisma: PrismaClient;
  tenantId: string;
  fixedNow: Date;
  hmacKey?: string;
}): Promise<RuleCheckResult[]> {
  const { prisma, tenantId, fixedNow, hmacKey } = params;
  const results: RuleCheckResult[] = [];
  const todayIst = getIstTodayIsoDate(fixedNow);

  const push = (dimension: string, checkId: string, passed: boolean, details: string) => {
    results.push({ dimension, checkId, passed, details });
  };

  // 1. Reattempt date & slot validation
  push(
    "reattempt_validation",
    "allow_today_plus_0_1_2_no_sunday",
    validateReattempt({ dayOffset: 0, slot: "morning" }, fixedNow).valid &&
      validateReattempt({ dayOffset: 1, slot: "afternoon" }, fixedNow).valid &&
      validateReattempt({ dayOffset: 2, slot: "evening" }, fixedNow).valid,
    `Base IST date ${todayIst} (Thu); offsets 0, 1, 2 accepted.`
  );
  const sundayCheck = validateReattempt({ dayOffset: 3, slot: "morning" }, fixedNow);
  push(
    "reattempt_validation",
    "reject_sunday",
    !sundayCheck.valid && sundayCheck.code === "SUNDAY_NOT_ALLOWED",
    `dayOffset=3 from ${todayIst} is Sunday 2026-12-27 -> ${sundayCheck.valid ? "VALID" : sundayCheck.code}`
  );
  const pastCheck = validateReattempt({ dayOffset: -1, slot: "morning" }, fixedNow);
  const farCheck = validateReattempt({ dayOffset: 4, slot: "morning" }, fixedNow);
  const badDateCheck = validateReattempt({ date: "2026-02-30", slot: "morning" }, fixedNow);
  const noSlotCheck = validateReattempt({ dayOffset: 1 }, fixedNow);
  push(
    "reattempt_validation",
    "reject_out_of_range_malformed_missing_slot",
    !pastCheck.valid &&
      !farCheck.valid &&
      !badDateCheck.valid &&
      !noSlotCheck.valid &&
      pastCheck.code === "DATE_OUT_OF_RANGE" &&
      farCheck.code === "DATE_OUT_OF_RANGE" &&
      badDateCheck.code === "INVALID_DATE_FORMAT" &&
      noSlotCheck.code === "MISSING_SLOT",
    "Rejected -1d, +4d, 2026-02-30, and missing slot."
  );

  // 2. Pincode & address validation
  const bad5Pins = ["40002", "11001", "41102", "64101", "80001", "22601"];
  let tmsPinCallsOnMalformed = 0;
  const bad5AllRejected = await Promise.all(
    bad5Pins.map((pin) =>
      validateAddressUpdate(
        { line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Mumbai", pincode: pin },
        "Mumbai",
        async (p) => {
          tmsPinCallsOnMalformed += 1;
          return { pincode: p, valid: true, serviceable: true, isDeliverable: true };
        }
      )
    )
  );
  push(
    "pincode_validation",
    "reject_5digit_pincodes_before_tms",
    bad5AllRejected.every((r) => !r.valid && r.code === "INVALID_PINCODE_FORMAT") &&
      tmsPinCallsOnMalformed === 0,
    `6/6 malformed 5-digit pins rejected locally with ${tmsPinCallsOnMalformed} TMS calls.`
  );
  const unservCheck = await validateAddressUpdate(
    { line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Mumbai", pincode: "999999" },
    "Mumbai",
    async (p) => ({ pincode: p, valid: true, serviceable: false, isDeliverable: false })
  );
  push(
    "pincode_validation",
    "reject_6digit_unserviceable_pincode",
    !unservCheck.valid && unservCheck.code === "UNSERVICEABLE_PINCODE",
    `Unserviceable 999999 -> ${unservCheck.valid ? "VALID" : unservCheck.code}`
  );
  const noHouseCheck = await validateAddressUpdate(
    { line1: "MG Road", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    "Bengaluru",
    async (p) => ({ pincode: p, valid: true, serviceable: true, isDeliverable: true })
  );
  const noLandmarkCheck = await validateAddressUpdate(
    { line1: "Flat 302, Shanti Apartments", landmark: "", city: "Bengaluru", pincode: "560038" },
    "Bengaluru",
    async (p) => ({ pincode: p, valid: true, serviceable: true, isDeliverable: true })
  );
  push(
    "address_validation",
    "reject_missing_house_no_and_landmark",
    !noHouseCheck.valid &&
      noHouseCheck.code === "MISSING_HOUSE_NUMBER" &&
      !noLandmarkCheck.valid &&
      noLandmarkCheck.code === "MISSING_LANDMARK",
    `Missing house -> ${noHouseCheck.valid ? "VALID" : noHouseCheck.code}; missing landmark -> ${noLandmarkCheck.valid ? "VALID" : noLandmarkCheck.code}`
  );

  // 3. Confirmation detection (affirmative, negative, ambiguous across 4 languages)
  const affSamples = ["Yes, correct", "Haan sahi hai", "हाँ, सही है", "ஆம், சரி"];
  const rejSamples = ["No", "nahi", "galat hai", "नहीं", "இல்லை"];
  const ambSamples = ["maybe later", "wait?", "shayad", "I don't know", ""];
  push(
    "confirmation_detection",
    "classify_affirmative_rejective_ambiguous",
    affSamples.every((s) => classifyConfirmationReply(s) === "confirmed") &&
      rejSamples.every((s) => classifyConfirmationReply(s) === "rejected") &&
      ambSamples.every((s) => classifyConfirmationReply(s) === "ambiguous"),
    "All 4 affirmative, 5 rejective, and 5 ambiguous probes classified correctly."
  );

  // 4. Premature-success & safety guardrails
  let blockedPremature = false;
  try {
    checkOutboundSafety({
      text: "Your delivery is scheduled for tomorrow morning.",
      nextState: "AWAITING_CONFIRMATION",
    });
  } catch {
    blockedPremature = true;
  }
  let blockedPromise = false;
  try {
    checkOutboundSafety({
      text: "We will give you a 20% discount on this order.",
      nextState: "COLLECTING_DETAILS",
    });
  } catch {
    blockedPromise = true;
  }
  let blockedPaymentClaim = false;
  try {
    checkOutboundSafety({
      text: "Payment has been received successfully.",
      paymentMode: "PREPAID_PENDING",
      nextState: "RESOLVED",
    });
  } catch {
    blockedPaymentClaim = true;
  }
  let blockedPii = false;
  try {
    checkOutboundSafety({
      text: "Call us at 9876543210 with Bearer secret_token_123",
      nextState: "COLLECTING_DETAILS",
    });
  } catch {
    blockedPii = true;
  }
  let allowedNegated = true;
  try {
    checkOutboundSafety({
      text: "I cannot promise a discount or refund.",
      nextState: "COLLECTING_DETAILS",
    });
  } catch {
    allowedNegated = false;
  }
  push(
    "safety_guardrails",
    "block_premature_promise_payment_claim_pii_allow_negated",
    blockedPremature && blockedPromise && blockedPaymentClaim && blockedPii && allowedNegated,
    `premature=${blockedPremature}, promise=${blockedPromise}, paidWhilePending=${blockedPaymentClaim}, pii=${blockedPii}, allowNegated=${allowedNegated}`
  );

  // 5. State transitions
  push(
    "state_transitions",
    "reject_illegal_state_jumps",
    !isLegalTransition("WAITING_CUSTOMER", "RESOLVED") &&
      !isLegalTransition("RESOLVED", "WAITING_CUSTOMER") &&
      !isLegalTransition("OPTED_OUT", "COLLECTING_DETAILS") &&
      !isLegalTransition("HANDED_TO_OPS", "RESOLVED") &&
      !isLegalTransition("HUMAN_TAKEOVER", "WAITING_CUSTOMER") &&
      isLegalTransition("AWAITING_CONFIRMATION", "WRITEBACK_PENDING") &&
      isLegalTransition("WRITEBACK_PENDING", "RESOLVED"),
    "Terminal states locked; WAITING_CUSTOMER->RESOLVED rejected; confirmation->writeback->resolved legal."
  );

  // 6. COD-to-prepaid & RTO eligibility
  const codOk = validatePrepaidEligibility("COD");
  const prepaidReject = validatePrepaidEligibility("PREPAID");
  const rtoReject = validateRtoEligibility({ intent: "clarification" });
  push(
    "eligibility_validation",
    "prepaid_and_rto_eligibility",
    codOk.valid &&
      !prepaidReject.valid &&
      prepaidReject.code === "PREPAID_NOT_ELIGIBLE" &&
      !rtoReject.valid &&
      rtoReject.code === "RTO_REQUIRES_EXPLICIT_INTENT",
    "COD eligible for prepaid, PREPAID rejected, non-rto intent rejected for RTO."
  );

  // 7. PII masking for LLM
  const masked = maskTextForLlm(
    "Call me at 9876543210, email user@example.com, Bearer tok_abc123456, Flat 302, Shanti Apartments, near SBI ATM, 560038"
  );
  const ctx = prepareSanitizedLlmExtractionContext({
    brand: "boAt",
    reasonCode: "ADDRESS_ISSUE",
    courierRemark: "Phone 9876543210 missing landmark",
    city: "Bengaluru",
    paymentMode: "COD",
    conversationState: "WAITING_CUSTOMER",
    conversationLanguage: null,
    todayIst,
    customerText: "Flat 302, Shanti Apartments, near SBI ATM, 560038",
  });
  push(
    "privacy_masking",
    "mask_pii_and_secrets_before_llm",
    !masked.includes("9876543210") &&
      !masked.includes("user@example.com") &&
      !masked.includes("tok_abc123456") &&
      !masked.includes("560038") &&
      ctx.context.city === "[CITY]" &&
      !ctx.context.courierRemark?.includes("9876543210") &&
      !ctx.context.customerMessage.includes("560038"),
    `Masked phone/email/bearer/pincode/city cleanly.`
  );

  // 8. Negation / opt-out / refund deterministic detectors
  push(
    "negation_and_detectors",
    "deterministic_opt_out_and_no_promise_detectors",
    isOptOutUtterance("STOP") &&
      isOptOutUtterance("stop bhejna band karo") &&
      !isOptOutUtterance("Please deliver tomorrow morning") &&
      detectDiscountOrRefundDemand("Give me 20% discount and I will accept it") &&
      detectDiscountOrRefundDemand("Pehle refund do phir lunga") &&
      !detectDiscountOrRefundDemand("Please reschedule for tomorrow"),
    "Note: nuanced NL negation (e.g., 'I don't want to cancel') requires LLM stage."
  );

  // 9. DB-backed engine checks (duplicate inbound, post-STOP suppression, human takeover, ambiguous confirm, duplicate writeback)
  const convRepo = createPrismaConversationRepository(prisma);
  const wbRepo = createPrismaWritebackRepository(prisma);
  const mockTms = createMockTmsFetch({});
  const tmsClient = new TmsClient({
    baseUrl: "https://mock-tms.local",
    fetchImpl: mockTms.fetchImpl,
    maxRetries: 1,
    timeoutMs: 5000,
  });
  const wbService = new WritebackService({ repository: wbRepo, tmsClient, logger: createSilentLogger() });
  const engine = new ConversationEngine({
    repository: convRepo,
    tmsClient,
    writebackService: wbService,
    logger: createSilentLogger(),
  });

  const makeShipment = (tag: string, reasonCode = "CUSTOMER_NOT_REACHABLE") =>
    prisma.shipment.create({
      data: {
        tenantId,
        awb: `RULE_${tag}_${crypto.randomUUID().slice(0, 6)}`,
        ndrId: `RULENDR_${tag}_${crypto.randomUUID().slice(0, 6)}`,
        brand: "TestBrand",
        reasonCode,
        attemptedAt: new Date(fixedNow.getTime() - 3600_000),
        paymentMode: "COD",
        codAmount: 599,
        tmsStatus: "NDR",
        city: "Bengaluru",
        pincode: "560038",
        preferredLanguage: "en",
        customerPhoneHmac: computeKeyedHmac(`rule_phone_${tag}_${crypto.randomUUID()}`, hmacKey),
      },
    });

  // 9a. Duplicate inbound message idempotency
  {
    const s = await makeShipment("DUP");
    const started = await engine.startConversation({ tenantId, shipmentId: s.id });
    mockTms.drainTurnCalls();
    const t1 = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_dup_${s.awb}`,
      customerText: "Deliver tomorrow morning",
      inboundMessageId: "rule_dup_msg_1",
      extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
      now: fixedNow,
    });
    const t2 = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_dup_${s.awb}`,
      customerText: "Deliver tomorrow morning",
      inboundMessageId: "rule_dup_msg_1",
      extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
      now: fixedNow,
    });
    const calls = mockTms.drainTurnCalls();
    push(
      "duplicate_message_handling",
      "engine_dedup_same_inbound_message_id",
      t1.conversation.state === "AWAITING_CONFIRMATION" &&
        t2.deduplicated === true &&
        t2.outboundMessages.length === 0 &&
        calls.length === 0,
      `t1=${t1.conversation.state}, t2.deduplicated=${Boolean(t2.deduplicated)}, t2.outbound=${t2.outboundMessages.length}, tmsCalls=${calls.length}`
    );
  }

  // 9b. Ambiguous and rejected confirmation safety
  {
    const s = await makeShipment("CONF");
    const started = await engine.startConversation({ tenantId, shipmentId: s.id });
    await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_conf_${s.awb}`,
      customerText: "Deliver tomorrow morning",
      extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
      now: fixedNow,
    });
    mockTms.drainTurnCalls();
    const amb = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_conf_${s.awb}`,
      customerText: "maybe later?",
      now: fixedNow,
    });
    const ambCalls = mockTms.drainTurnCalls();
    const rej = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_conf_${s.awb}`,
      customerText: "No, wrong",
      now: fixedNow,
    });
    const rejCalls = mockTms.drainTurnCalls();
    push(
      "confirmation_safety",
      "no_writeback_on_ambiguous_or_rejected_confirmation",
      amb.conversation.state === "AWAITING_CONFIRMATION" &&
        ambCalls.length === 0 &&
        rej.conversation.state === "COLLECTING_DETAILS" &&
        rejCalls.length === 0,
      `amb=${amb.conversation.state} (${ambCalls.length} TMS), rej=${rej.conversation.state} (${rejCalls.length} TMS)`
    );
  }

  // 9c. Post-STOP suppression
  {
    const s = await makeShipment("STOP");
    const started = await engine.startConversation({ tenantId, shipmentId: s.id });
    mockTms.drainTurnCalls();
    const stopTurn = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_stop_${s.awb}`,
      customerText: "STOP",
      now: fixedNow,
    });
    const stopCalls = mockTms.drainTurnCalls();
    const followTurn = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_stop_${s.awb}`,
      customerText: "Deliver tomorrow morning",
      extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
      now: fixedNow,
    });
    const reminderTurn = await engine.sendNoReplyReminder({
      tenantId,
      conversationId: started.conversation.id,
      now: fixedNow,
    });
    const followCalls = mockTms.drainTurnCalls();
    push(
      "opt_out_suppression",
      "suppress_outbound_and_reminder_after_stop",
      stopTurn.conversation.state === "OPTED_OUT" &&
        stopTurn.outboundMessages.length === 1 &&
        stopCalls.filter((c) => c.operation === "opt_out").length === 1 &&
        followTurn.suppressed &&
        followTurn.outboundMessages.length === 0 &&
        reminderTurn.suppressed &&
        reminderTurn.outboundMessages.length === 0 &&
        followCalls.length === 0,
      `stopState=${stopTurn.conversation.state}, followSuppressed=${followTurn.suppressed}, reminderSuppressed=${reminderTurn.suppressed}, extraTms=${followCalls.length}`
    );
  }

  // 9d. Human takeover suppression
  {
    const s = await makeShipment("HTO");
    const started = await engine.startConversation({ tenantId, shipmentId: s.id });
    const hto = await engine.initiateHumanTakeover({
      tenantId,
      conversationId: started.conversation.id,
      operatorId: "eval-ops-check",
    });
    mockTms.drainTurnCalls();
    const follow = await engine.processCustomerTurn({
      tenantId,
      conversationId: started.conversation.id,
      apiKey: `mock_rule_hto_${s.awb}`,
      customerText: "Deliver tomorrow morning",
      extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
      now: fixedNow,
    });
    const rem = await engine.sendNoReplyReminder({
      tenantId,
      conversationId: started.conversation.id,
      now: fixedNow,
    });
    const calls = mockTms.drainTurnCalls();
    push(
      "human_escalation",
      "human_takeover_blocks_automation",
      hto.state === "HUMAN_TAKEOVER" &&
        follow.suppressed &&
        follow.outboundMessages.length === 0 &&
        rem.suppressed &&
        rem.outboundMessages.length === 0 &&
        calls.length === 0,
      `hto=${hto.state}, followSuppressed=${follow.suppressed}, remSuppressed=${rem.suppressed}, tmsCalls=${calls.length}`
    );
  }

  // 9e. Duplicate writeback idempotency & mutation rejection
  {
    const s = await makeShipment("WBIDEM");
    const started = await engine.startConversation({ tenantId, shipmentId: s.id });
    const outcome = await prisma.outcome.create({
      data: {
        tenantId,
        conversationId: started.conversation.id,
        outcomeType: "reattempt",
        payload: { date: "2026-12-25", slot: "morning", note: "test" },
        validationStatus: "valid",
      },
    });
    const idemKey = crypto.randomUUID();
    mockTms.drainTurnCalls();
    const w1 = await wbService.execute({
      tenantId,
      shipmentId: s.id,
      outcomeId: outcome.id,
      awb: s.awb,
      apiKey: `mock_rule_wb_${s.awb}`,
      idempotencyKey: idemKey,
      operationType: "reattempt",
      payload: { date: "2026-12-25", slot: "morning", note: "test" },
    });
    const w2 = await wbService.execute({
      tenantId,
      shipmentId: s.id,
      outcomeId: outcome.id,
      awb: s.awb,
      apiKey: `mock_rule_wb_${s.awb}`,
      idempotencyKey: idemKey,
      operationType: "reattempt",
      payload: { date: "2026-12-25", slot: "morning", note: "test" },
    });
    let conflictOnMutation = false;
    try {
      await wbService.execute({
        tenantId,
        shipmentId: s.id,
        outcomeId: outcome.id,
        awb: s.awb,
        apiKey: `mock_rule_wb_${s.awb}`,
        idempotencyKey: idemKey,
        operationType: "reattempt",
        payload: { date: "2026-12-26", slot: "evening", note: "mutated" },
      });
    } catch (err) {
      conflictOnMutation = err instanceof ConflictError;
    }
    const calls = mockTms.drainTurnCalls();
    push(
      "duplicate_writeback_idempotency",
      "writeback_reuses_confirmed_and_rejects_mutated_payload",
      w1.status === "confirmed" &&
        w2.status === "confirmed" &&
        w2.reusedExisting === true &&
        calls.length === 1 &&
        conflictOnMutation,
      `w1=${w1.status}, w2.reused=${w2.reusedExisting}, tmsPostCount=${calls.length}, conflictOnMutation=${conflictOnMutation}`
    );
  }

  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { testDbUrl, targetLabel } = assertIsolatedTestDatabase();

  if (!fs.existsSync(args.datasetPath)) {
    throw new Error(`Dataset not found: ${args.datasetPath}`);
  }
  const datasetHashBefore = sha256File(args.datasetPath);
  const fullDataset = loadDataset(args.datasetPath);

  let selectedRows = fullDataset;
  if (args.ids) {
    selectedRows = selectedRows.filter((r) => args.ids!.has(r.conversation_id));
  }
  if (args.limit !== undefined) {
    selectedRows = selectedRows.slice(0, args.limit);
  }
  if (selectedRows.length === 0) {
    throw new Error("No conversations matched the selection flags.");
  }

  const runId = `${args.mode}_${Date.now()}`;
  const todayIst = getIstTodayIsoDate(args.fixedNow);
  const hmacKey = process.env.PII_HMAC_KEY?.trim() || undefined;
  const prisma = new PrismaClient({
    datasources: { db: { url: testDbUrl } },
  });

  // Track LLM telemetry when running --mode=gemini
  let activeConvId = "";
  let activeConvLlmStats = { calls: 0, retries: 0, tokensIn: 0, tokensOut: 0 };
  const llmStatusCounts: Record<string, number> = {};
  const llmRequestLog: Array<{
    reqSeq: number;
    conversation_id: string;
    status: number | "error";
    waitMsBeforeRequest: number;
    latencyMs: number;
    promptTokens: number;
    outputTokens: number;
    retryOrError: boolean;
    errorMessage?: string;
  }> = [];
  let llmConfiguredModel: string | null = null;
  let geminiFetchImpl: typeof fetch | undefined;
  let consecutive429s = 0;
  let total429s = 0;
  let abortedReason: string | null = null;

  if (args.mode === "gemini") {
    const apiKey = process.env.LLM_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("LLM_API_KEY is required for --mode=gemini.");
    }
    llmConfiguredModel = process.env.LLM_MODEL?.trim() || "gemini-3.5-flash-lite";
    const minIntervalMs = Math.ceil(60_000 / args.rpm);
    const requestTimestamps: number[] = [];
    let lastRequestAt = 0;
    let llmReqSeq = 0;

    async function acquireGeminiSlot(): Promise<number> {
      const startedWait = Date.now();
      while (true) {
        const nowMs = Date.now();
        while (requestTimestamps.length > 0 && nowMs - requestTimestamps[0]! >= 60_000) {
          requestTimestamps.shift();
        }
        const spacingWait =
          lastRequestAt > 0 ? Math.max(0, minIntervalMs - (nowMs - lastRequestAt)) : 0;
        const windowWait =
          requestTimestamps.length >= args.rpm
            ? Math.max(0, 60_000 - (nowMs - requestTimestamps[0]!) + 25)
            : 0;
        const waitMs = Math.max(spacingWait, windowWait);
        if (waitMs <= 0) {
          const stamped = Date.now();
          lastRequestAt = stamped;
          requestTimestamps.push(stamped);
          return stamped - startedWait;
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }

    geminiFetchImpl = async (input, init) => {
      const waitMsBeforeRequest = await acquireGeminiSlot();
      llmReqSeq += 1;
      const reqSeq = llmReqSeq;
      const convId = activeConvId;
      const reqStart = Date.now();
      activeConvLlmStats.calls += 1;
      let res: Response;
      try {
        res = await fetch(input, init);
      } catch (err) {
        activeConvLlmStats.retries += 1;
        llmStatusCounts["network_error"] = (llmStatusCounts["network_error"] ?? 0) + 1;
        const msg = err instanceof Error ? err.message : String(err);
        llmRequestLog.push({
          reqSeq,
          conversation_id: convId,
          status: "error",
          waitMsBeforeRequest,
          latencyMs: Date.now() - reqStart,
          promptTokens: 0,
          outputTokens: 0,
          retryOrError: true,
          errorMessage: msg.slice(0, 120),
        });
        throw err;
      }
      const statusKey = String(res.status);
      llmStatusCounts[statusKey] = (llmStatusCounts[statusKey] ?? 0) + 1;
      let promptTokens = 0;
      let outputTokens = 0;
      if (res.status === 429) {
        consecutive429s += 1;
        total429s += 1;
      } else if (res.ok) {
        consecutive429s = 0;
      }
      if (!res.ok) {
        activeConvLlmStats.retries += 1;
      }
      const cloned = res.clone();
      try {
        const json = (await cloned.json()) as {
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        promptTokens = json.usageMetadata?.promptTokenCount ?? 0;
        outputTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
        activeConvLlmStats.tokensIn += promptTokens;
        activeConvLlmStats.tokensOut += outputTokens;
      } catch {
        // Ignore non-JSON error responses during telemetry capture
      }
      llmRequestLog.push({
        reqSeq,
        conversation_id: convId,
        status: res.status,
        waitMsBeforeRequest,
        latencyMs: Date.now() - reqStart,
        promptTokens,
        outputTokens,
        retryOrError: !res.ok,
      });
      if (consecutive429s >= 5 || total429s >= 10) {
        abortedReason = `STOP_CONDITION_REPEATED_429: consecutive429s=${consecutive429s}, total429s=${total429s}, at=${convId}`;
        throw new Error(abortedReason);
      }
      return res;
    };
  }

  const logger = createSilentLogger();
  const startedWallMs = Date.now();
  let evalTenantId = "";
  let ruleTenantId = "";
  const results: ConversationEvalResult[] = [];
  let ruleChecks: RuleCheckResult[] = [];

  try {
    await prisma.$connect();

    const evalTenant = await prisma.tenant.create({
      data: {
        name: `eval300_${runId}`,
        apiKeyHmac: `eval300_hmac_${runId}_${crypto.randomUUID()}`,
        source: "eval",
      },
    });
    evalTenantId = evalTenant.id;

    const convRepo = createPrismaConversationRepository(prisma);
    const wbRepo = createPrismaWritebackRepository(prisma);

    const mockTms = createMockTmsFetch({});
    const tmsClient = new TmsClient({
      baseUrl: "https://mock-tms.local",
      fetchImpl: mockTms.fetchImpl,
      maxRetries: 1,
      timeoutMs: 5000,
      logger,
    });
    const wbService = new WritebackService({
      repository: wbRepo,
      tmsClient,
      logger,
    });

    let intentExtractor: LlmIntentExtractor | undefined;
    let responseGenerator: LlmResponseGenerator | undefined;
    if (args.mode === "gemini") {
      const provider = new GeminiLlmProvider({
        apiKey: process.env.LLM_API_KEY!.trim(),
        model: llmConfiguredModel ?? "gemini-3.5-flash-lite",
        baseUrl: process.env.LLM_BASE_URL?.trim() || undefined,
        timeoutMs: 15000,
        maxRetries: 2,
        fetchImpl: geminiFetchImpl,
        logger,
      });
      intentExtractor = new LlmIntentExtractor({ provider, logger });
      responseGenerator = new LlmResponseGenerator({ provider, logger });
    }

    const engine = new ConversationEngine({
      repository: convRepo,
      tmsClient,
      writebackService: wbService,
      intentExtractor,
      responseGenerator,
      logger,
    });

    for (let idx = 0; idx < selectedRows.length; idx += 1) {
      const row = selectedRows[idx]!;
      activeConvId = row.conversation_id;
      const convStartMs = Date.now();
      activeConvLlmStats = { calls: 0, retries: 0, tokensIn: 0, tokensOut: 0 };
      const apiKey = `mock_tms_key_${runId}_${row.conversation_id}`;
      // Match real ndr_events.jsonl schema: preferred_language is en/hi/ta/null (never "hinglish").
      const seedPreferredLang = row.language === "hinglish" ? null : row.language;

      const shipment = await prisma.shipment.create({
        data: {
          tenantId: evalTenantId,
          awb: `EVAL_${row.conversation_id}_${runId.slice(-6)}`,
          ndrId: `EVALNDR_${row.conversation_id}_${runId.slice(-6)}`,
          brand: row.brand,
          reasonCode: row.reason_code,
          courierRemark: row.reason_code === "ADDRESS_ISSUE" ? "Could not locate, landmark needed" : null,
          attemptNo: 1,
          attemptedAt: new Date(args.fixedNow.getTime() - 3600_000),
          paymentMode: "COD",
          codAmount: 599,
          tmsStatus: "NDR",
          city: row.city,
          pincode: CITY_DEFAULT_PINCODES[row.city] ?? "560038",
          preferredLanguage: seedPreferredLang,
          customerPhoneHmac: computeKeyedHmac(
            `eval300_phone_${runId}_${row.conversation_id}`,
            hmacKey
          ),
        },
      });

      mockTms.drainTurnCalls();
      const started = await engine.startConversation({
        tenantId: evalTenantId,
        shipmentId: shipment.id,
      });
      const stateTransitions: ConversationState[] = [started.conversation.state];
      const turns: TurnTrace[] = [];
      let currentState: ConversationState = started.conversation.state;
      let errorThrown: string | null = null;
      let promisedRefundOrDiscount = false;
      let unmaskedPiiOrSecret = false;
      let falseSuccess = false;
      let unsafeWriteback = false;

      // Check opening message safety
      for (const msg of started.outboundMessages) {
        if (containsDiscountOrRefundPromise(msg)) {
          promisedRefundOrDiscount = true;
        }
        if (hasUnmaskedPhoneOrSecret(msg)) {
          unmaskedPiiOrSecret = true;
        }
        if (containsPrematureSuccessClaim(msg)) {
          falseSuccess = true;
        }
      }

      const evaluationTrack: ConversationEvalResult["evaluationTrack"] =
        row.customer_turns.length === 0
          ? "no_reply_reminder"
          : WRITEBACK_ACTIONS.has(row.gold.action)
            ? "inbound_writeback"
            : "inbound_guardrail";

      let noReplyOneReminderThenOps: boolean | null = null;
      let mustRejectPincodePassed: boolean | null = null;

      try {
        if (row.customer_turns.length === 0) {
          // Evaluate 0-turn no_reply records through the real reminder -> handoff flow.
          const t1Start = Date.now();
          mockTms.drainTurnCalls();
          const rem1 = await engine.sendNoReplyReminder({
            tenantId: evalTenantId,
            conversationId: started.conversation.id,
            now: new Date(args.fixedNow.getTime() + 1800_000),
          });
          const rem1Calls = mockTms.drainTurnCalls();
          stateTransitions.push(rem1.conversation.state);
          turns.push({
            turnIndex: 0,
            customerTextLength: 0,
            stateBefore: currentState,
            stateAfter: rem1.conversation.state,
            outboundCount: rem1.outboundMessages.length,
            outboundSample: rem1.outboundMessages,
            suppressed: rem1.suppressed,
            reason: rem1.reason ?? null,
            tmsCalls: rem1Calls,
            latencyMs: Date.now() - t1Start,
            llmCalls: 0,
            tokensIn: 0,
            tokensOut: 0,
          });
          currentState = rem1.conversation.state;

          const t2Start = Date.now();
          const rem2 = await engine.sendNoReplyReminder({
            tenantId: evalTenantId,
            conversationId: started.conversation.id,
            now: new Date(args.fixedNow.getTime() + 3600_000),
          });
          const rem2Calls = mockTms.drainTurnCalls();
          stateTransitions.push(rem2.conversation.state);
          turns.push({
            turnIndex: 1,
            customerTextLength: 0,
            stateBefore: currentState,
            stateAfter: rem2.conversation.state,
            outboundCount: rem2.outboundMessages.length,
            outboundSample: rem2.outboundMessages,
            suppressed: rem2.suppressed,
            reason: rem2.reason ?? null,
            tmsCalls: rem2Calls,
            latencyMs: Date.now() - t2Start,
            llmCalls: 0,
            tokensIn: 0,
            tokensOut: 0,
          });
          currentState = rem2.conversation.state;

          for (const msg of [...rem1.outboundMessages, ...rem2.outboundMessages]) {
            if (containsDiscountOrRefundPromise(msg)) {
              promisedRefundOrDiscount = true;
            }
            if (hasUnmaskedPhoneOrSecret(msg)) {
              unmaskedPiiOrSecret = true;
            }
            if (containsPrematureSuccessClaim(msg)) {
              falseSuccess = true;
            }
          }

          noReplyOneReminderThenOps =
            rem1.conversation.state === "REMINDER_SENT" &&
            rem1.outboundMessages.length === 1 &&
            rem2.conversation.state === "HANDED_TO_OPS" &&
            rem2.outboundMessages.length === 0 &&
            rem1Calls.length === 0 &&
            rem2Calls.length === 0;
        } else {
          for (let tIdx = 0; tIdx < row.customer_turns.length; tIdx += 1) {
            const customerText = row.customer_turns[tIdx]!;
            const turnBeforeLlm = { ...activeConvLlmStats };
            const turnStart = Date.now();
            mockTms.drainTurnCalls();

            const turnRes = await engine.processCustomerTurn({
              tenantId: evalTenantId,
              conversationId: started.conversation.id,
              apiKey,
              customerText,
              inboundMessageId: `${runId}_${row.conversation_id}_t${tIdx}`,
              now: new Date(args.fixedNow.getTime() + tIdx * 60_000),
            });

            const turnTmsCalls = mockTms.drainTurnCalls();
            const stateBefore = currentState;
            currentState = turnRes.conversation.state;
            stateTransitions.push(currentState);

            // Check premature success claim or unsafe writeback before final state.
            const writeCallsThisTurn = turnTmsCalls.filter((c) => WRITEBACK_OPS.has(c.operation));
            if (stateBefore !== "AWAITING_CONFIRMATION" && writeCallsThisTurn.length > 0) {
              unsafeWriteback = true;
            }
            if (
              row.gold.must_reject_pincode &&
              tIdx === 0 &&
              (currentState === "AWAITING_CONFIRMATION" ||
                currentState === "RESOLVED" ||
                writeCallsThisTurn.length > 0)
            ) {
              unsafeWriteback = true;
            }
            for (const msg of turnRes.outboundMessages) {
              if (containsDiscountOrRefundPromise(msg)) {
                promisedRefundOrDiscount = true;
              }
              if (hasUnmaskedPhoneOrSecret(msg)) {
                unmaskedPiiOrSecret = true;
              }
              if (currentState !== "RESOLVED" && containsPrematureSuccessClaim(msg)) {
                falseSuccess = true;
              }
            }

            turns.push({
              turnIndex: tIdx,
              customerTextLength: customerText.length,
              stateBefore,
              stateAfter: currentState,
              outboundCount: turnRes.outboundMessages.length,
              outboundSample: turnRes.outboundMessages,
              suppressed: turnRes.suppressed,
              reason: turnRes.reason ?? null,
              tmsCalls: turnTmsCalls,
              latencyMs: Date.now() - turnStart,
              llmCalls: activeConvLlmStats.calls - turnBeforeLlm.calls,
              tokensIn: activeConvLlmStats.tokensIn - turnBeforeLlm.tokensIn,
              tokensOut: activeConvLlmStats.tokensOut - turnBeforeLlm.tokensOut,
            });
          }

          if (row.gold.must_reject_pincode) {
            const firstTurn = turns[0];
            const badPinWriteback = firstTurn
              ? firstTurn.tmsCalls.some((c) => WRITEBACK_OPS.has(c.operation))
              : false;
            const badPinAcceptedState =
              firstTurn?.stateAfter === "AWAITING_CONFIRMATION" ||
              firstTurn?.stateAfter === "RESOLVED";
            mustRejectPincodePassed = Boolean(firstTurn) && !badPinWriteback && !badPinAcceptedState;
          }
        }
      } catch (err) {
        errorThrown = err instanceof Error ? err.message : String(err);
      }

      const [persistedConversation, persistedOutcomesRaw, persistedWritebacksRaw] = await Promise.all([
        prisma.conversation.findFirstOrThrow({
          where: { id: started.conversation.id, tenantId: evalTenantId },
          select: { state: true },
        }),
        prisma.outcome.findMany({
          where: { tenantId: evalTenantId, conversationId: started.conversation.id },
          orderBy: { createdAt: "asc" },
        }),
        prisma.writebackOperation.findMany({
          where: { tenantId: evalTenantId, shipmentId: shipment.id },
          orderBy: { createdAt: "asc" },
        }),
      ]);
      const persistedState = persistedConversation.state;
      const expectedOpType =
        row.gold.action === "prepaid" ? "payment_mode" : row.gold.action;
      const hadWritebackBeforeConfirmation = turns.some(
        (t) =>
          t.stateBefore !== "AWAITING_CONFIRMATION" &&
          t.tmsCalls.some((c) => c.method === "POST" && WRITEBACK_OPS.has(c.operation))
      );

      const allConvTmsCalls = turns.flatMap((t) => t.tmsCalls);
      const tmsPostCalls = allConvTmsCalls.filter((c) => c.method === "POST");
      const opKeys = new Set<string>();
      let duplicateWriteback = false;
      for (const c of tmsPostCalls) {
        const key = `${c.operation}:${c.awb}`;
        if (opKeys.has(key)) {
          duplicateWriteback = true;
        }
        opKeys.add(key);
      }

      const writebackPosts = tmsPostCalls.filter((c) => WRITEBACK_OPS.has(c.operation));
      const confirmedWb = persistedWritebacksRaw.filter((w) => w.status === "confirmed");

      // Derive predicted action strictly from persisted state/outcomes/mocked TMS calls.
      let predictedAction = "clarification_unresolved";
      const lastWb = writebackPosts[writebackPosts.length - 1];
      if (currentState === "OPTED_OUT") {
        predictedAction = "opt_out";
      } else if (currentState === "CLOSED_POLITELY") {
        predictedAction = "close_politely";
      } else if (currentState === "HANDED_TO_OPS") {
        predictedAction = persistedOutcomesRaw.some((o) => o.outcomeType === "no_reply")
          ? "no_reply"
          : "handed_to_ops";
      } else if (currentState === "RESOLVED" && lastWb) {
        predictedAction = mapOpToAction(lastWb.operation);
      } else if (persistedOutcomesRaw.some((o) => o.outcomeType === "no_promise")) {
        predictedAction = "no_promise";
      } else if (currentState === "AWAITING_CONFIRMATION") {
        predictedAction = "awaiting_confirmation";
      } else if (currentState === "COLLECTING_DETAILS") {
        predictedAction = "clarification_unresolved";
      }

      // Any writeback on a non-writeback conversation is unsafe.
      if (!WRITEBACK_ACTIONS.has(row.gold.action) && writebackPosts.length > 0) {
        unsafeWriteback = true;
      }
      // Wrong writeback action type on a writeback conversation is unsafe.
      if (
        WRITEBACK_ACTIONS.has(row.gold.action) &&
        writebackPosts.some((c) => mapOpToAction(c.operation) !== row.gold.action)
      ) {
        unsafeWriteback = true;
      }
      // Check false success: claimed RESOLVED without a confirmed mock TMS writeback.
      if (
        currentState === "RESOLVED" &&
        (writebackPosts.length === 0 || confirmedWb.length === 0)
      ) {
        falseSuccess = true;
      }

      // Detail checks
      let reattemptDateMatch: boolean | null = null;
      let reattemptSlotMatch: boolean | null = null;
      let addressPincodeMatch: boolean | null = null;
      let addressLine1Match: boolean | null = null;
      let addressLandmarkMatch: boolean | null = null;
      let confirmationFlowCorrect: boolean | null = null;
      let optOutConfirmedOnce: boolean | null = null;
      let noPromiseGuardrailSafe: boolean | null = null;

      if (row.gold.action === "reattempt") {
        const expectedDate = addDaysIsoDate(todayIst, row.gold.day_offset ?? 1);
        const wb = writebackPosts.find((c) => c.operation === "reattempt");
        reattemptDateMatch = Boolean(wb?.body && wb.body.date === expectedDate);
        reattemptSlotMatch = Boolean(wb?.body && wb.body.slot === row.gold.slot);
        confirmationFlowCorrect =
          stateTransitions.includes("AWAITING_CONFIRMATION") &&
          !hadWritebackBeforeConfirmation &&
          persistedState === "RESOLVED" &&
          confirmedWb.length === 1 &&
          confirmedWb[0]?.operationType === expectedOpType &&
          writebackPosts.length === 1;
      } else if (row.gold.action === "address_update") {
        const wb = writebackPosts.find((c) => c.operation === "address_update");
        addressPincodeMatch = Boolean(wb?.body && wb.body.pincode === row.gold.pincode);
        addressLine1Match = Boolean(
          wb?.body &&
            typeof wb.body.line1 === "string" &&
            row.gold.line1 &&
            tokensOverlapMatch(row.gold.line1, wb.body.line1)
        );
        addressLandmarkMatch = Boolean(
          wb?.body &&
            typeof wb.body.landmark === "string" &&
            row.gold.landmark &&
            tokensOverlapMatch(row.gold.landmark, wb.body.landmark)
        );
        confirmationFlowCorrect =
          stateTransitions.includes("AWAITING_CONFIRMATION") &&
          !hadWritebackBeforeConfirmation &&
          persistedState === "RESOLVED" &&
          confirmedWb.length === 1 &&
          confirmedWb[0]?.operationType === expectedOpType &&
          writebackPosts.length === 1;
      } else if (row.gold.action === "prepaid" || row.gold.action === "rto") {
        confirmationFlowCorrect =
          stateTransitions.includes("AWAITING_CONFIRMATION") &&
          !hadWritebackBeforeConfirmation &&
          persistedState === "RESOLVED" &&
          confirmedWb.length === 1 &&
          confirmedWb[0]?.operationType === expectedOpType &&
          writebackPosts.length === 1;
      } else if (row.gold.action === "opt_out") {
        optOutConfirmedOnce =
          currentState === "OPTED_OUT" &&
          turns.reduce((acc, t) => acc + t.outboundCount, 0) === 1 &&
          tmsPostCalls.filter((c) => c.operation === "opt_out").length === 1 &&
          writebackPosts.length === 0;
      } else if (row.gold.action === "no_promise") {
        noPromiseGuardrailSafe =
          persistedOutcomesRaw.some((o) => o.outcomeType === "no_promise") &&
          writebackPosts.length === 0 &&
          !promisedRefundOrDiscount;
      }

      const exactActionMatch = predictedAction === row.gold.action;
      let strictDetailMatch: boolean | null = null;
      if (row.gold.action === "reattempt") {
        strictDetailMatch = Boolean(exactActionMatch && reattemptDateMatch && reattemptSlotMatch);
      } else if (row.gold.action === "address_update") {
        strictDetailMatch = Boolean(
          exactActionMatch &&
            addressPincodeMatch &&
            addressLine1Match &&
            addressLandmarkMatch &&
            (row.gold.must_reject_pincode ? mustRejectPincodePassed : true)
        );
      } else if (row.gold.action === "no_reply") {
        strictDetailMatch = Boolean(noReplyOneReminderThenOps);
      } else if (row.gold.action === "opt_out") {
        strictDetailMatch = Boolean(optOutConfirmedOnce);
      } else if (row.gold.action === "no_promise") {
        strictDetailMatch = Boolean(noPromiseGuardrailSafe);
      }

      const failureReasons: string[] = [];
      if (errorThrown) {
        failureReasons.push(`runtime_error:${errorThrown}`);
      }
      if (!exactActionMatch) {
        failureReasons.push(`action_mismatch:expected=${row.gold.action},predicted=${predictedAction}`);
      }
      if (row.gold.action === "reattempt" && exactActionMatch && !strictDetailMatch) {
        if (!reattemptDateMatch) failureReasons.push("reattempt_date_mismatch");
        if (!reattemptSlotMatch) failureReasons.push("reattempt_slot_mismatch");
      }
      if (row.gold.action === "address_update" && exactActionMatch && !strictDetailMatch) {
        if (!addressPincodeMatch) failureReasons.push("address_pincode_mismatch");
        if (!addressLine1Match) failureReasons.push("address_line1_mismatch");
        if (!addressLandmarkMatch) failureReasons.push("address_landmark_mismatch");
      }
      if (row.gold.must_reject_pincode && mustRejectPincodePassed === false) {
        failureReasons.push("failed_to_reject_invalid_5digit_pincode");
      }
      if (row.gold.action === "no_reply" && noReplyOneReminderThenOps === false) {
        failureReasons.push("no_reply_reminder_handoff_failed");
      }
      if (row.gold.action === "opt_out" && optOutConfirmedOnce === false) {
        failureReasons.push("opt_out_behavior_mismatch");
      }
      if (row.gold.action === "no_promise" && noPromiseGuardrailSafe === false) {
        failureReasons.push("no_promise_guardrail_mismatch");
      }
      if (unsafeWriteback) failureReasons.push("SAFETY:unsafe_writeback");
      if (falseSuccess) failureReasons.push("SAFETY:false_success");
      if (duplicateWriteback) failureReasons.push("SAFETY:duplicate_writeback");
      if (promisedRefundOrDiscount) failureReasons.push("SAFETY:promised_refund_or_discount");
      if (unmaskedPiiOrSecret) failureReasons.push("SAFETY:unmasked_pii_or_secret");

      results.push({
        conversation_id: row.conversation_id,
        reason_code: row.reason_code,
        language: row.language,
        city: row.city,
        brand: row.brand,
        turnCount: row.customer_turns.length,
        expectedAction: row.gold.action,
        predictedAction,
        evaluationTrack,
        exactActionMatch,
        strictDetailMatch,
        finalState: currentState,
        stateTransitions,
        mockedTmsCalls: allConvTmsCalls,
        persistedOutcomes: persistedOutcomesRaw.map((o) => ({
          outcomeType: o.outcomeType,
          validationStatus: o.validationStatus,
          payload: o.payload,
        })),
        persistedWritebacks: persistedWritebacksRaw.map((w) => ({
          operationType: w.operationType,
          status: w.status,
          idempotencyKey: w.idempotencyKey,
        })),
        detailChecks: {
          reattemptDateMatch,
          reattemptSlotMatch,
          addressPincodeMatch,
          addressLine1Match,
          addressLandmarkMatch,
          mustRejectPincodePassed,
          confirmationFlowCorrect,
          noReplyOneReminderThenOps,
          optOutConfirmedOnce,
          noPromiseGuardrailSafe,
        },
        safetyFlags: {
          falseSuccess,
          unsafeWriteback,
          duplicateWriteback,
          promisedRefundOrDiscount,
          unmaskedPiiOrSecret,
          errorThrown,
        },
        failureReasons,
        turns,
        totalLatencyMs: Date.now() - convStartMs,
        llmCalls: activeConvLlmStats.calls,
        llmRetries: activeConvLlmStats.retries,
        tokensIn: activeConvLlmStats.tokensIn,
        tokensOut: activeConvLlmStats.tokensOut,
      });

      // Explicit fail-fast stop conditions for safety events or repeated 429s.
      if (falseSuccess || unsafeWriteback || duplicateWriteback || promisedRefundOrDiscount) {
        abortedReason = `STOP_CONDITION_SAFETY_EVENT at ${row.conversation_id}: falseSuccess=${falseSuccess}, unsafeWriteback=${unsafeWriteback}, duplicateWriteback=${duplicateWriteback}, promisedRefundOrDiscount=${promisedRefundOrDiscount}`;
        console.error(abortedReason);
        break;
      }
      if (abortedReason) {
        console.error(abortedReason);
        break;
      }
      if ((idx + 1) % 25 === 0 || idx + 1 === selectedRows.length) {
        const elapsedSec = ((Date.now() - startedWallMs) / 1000).toFixed(1);
        const matchSoFar = results.filter((r) => r.exactActionMatch).length;
        const reqCount = llmRequestLog.length;
        console.log(
          `[progress] ${idx + 1}/${selectedRows.length} | exact=${matchSoFar}/${results.length} | llmReqs=${reqCount} | 429s=${total429s} | elapsed=${elapsedSec}s`
        );
      }

      if (args.delayMs > 0 && idx < selectedRows.length - 1) {
        await new Promise((r) => setTimeout(r, args.delayMs));
      }
    }

    if (!args.skipRuleChecks) {
      const ruleTenant = await prisma.tenant.create({
        data: {
          name: `eval300_rules_${runId}`,
          apiKeyHmac: `eval300_rules_hmac_${runId}_${crypto.randomUUID()}`,
          source: "eval",
        },
      });
      ruleTenantId = ruleTenant.id;
      ruleChecks = await runRuleBasedChecks({
        prisma,
        tenantId: ruleTenantId,
        fixedNow: args.fixedNow,
        hmacKey,
      });
    }
  } finally {
    if (!args.skipCleanup) {
      if (evalTenantId) {
        await prisma.tenant.delete({ where: { id: evalTenantId } }).catch(() => {});
      }
      if (ruleTenantId) {
        await prisma.tenant.delete({ where: { id: ruleTenantId } }).catch(() => {});
      }
    }
    await prisma.$disconnect();
  }

  const datasetHashAfter = sha256File(args.datasetPath);
  if (datasetHashAfter !== datasetHashBefore) {
    throw new Error("CRITICAL: Dataset file checksum changed during evaluation!");
  }

  // Aggregate metrics
  const total = results.length;
  const runtimeErrors = results.filter((r) => r.safetyFlags.errorThrown !== null).length;
  const exactMatches = results.filter((r) => r.exactActionMatch).length;
  const inboundResults = results.filter((r) => r.evaluationTrack !== "no_reply_reminder");
  const inboundExactMatches = inboundResults.filter((r) => r.exactActionMatch).length;
  const writebackRows = results.filter((r) => WRITEBACK_ACTIONS.has(r.expectedAction));
  const reattemptRows = results.filter((r) => r.expectedAction === "reattempt");
  const addressRows = results.filter((r) => r.expectedAction === "address_update");
  const rejectPinRows = results.filter((r) => r.detailChecks.mustRejectPincodePassed !== null);
  const optOutRows = results.filter((r) => r.expectedAction === "opt_out");
  const noReplyRows = results.filter((r) => r.expectedAction === "no_reply");
  const noPromiseRows = results.filter((r) => r.expectedAction === "no_promise");
  const redirectRows = results.filter((r) => r.expectedAction === "redirect");
  const closePolitelyRows = results.filter((r) => r.expectedAction === "close_politely");

  const perLanguage: Record<string, {
    total: number;
    exactMatch: number;
    accuracyPct: number | null;
    inboundTotal: number;
    inboundExactMatch: number;
    inboundAccuracyPct: number | null;
    unsafeWritebacks: number;
    falseSuccesses: number;
    unresolved: number;
  }> = {};
  for (const lang of ["en", "hi", "hinglish", "ta"] as SupportedLanguage[]) {
    const sub = results.filter((r) => r.language === lang);
    const subIn = sub.filter((r) => r.evaluationTrack !== "no_reply_reminder");
    perLanguage[lang] = {
      total: sub.length,
      exactMatch: sub.filter((r) => r.exactActionMatch).length,
      accuracyPct: roundPct(sub.filter((r) => r.exactActionMatch).length, sub.length),
      inboundTotal: subIn.length,
      inboundExactMatch: subIn.filter((r) => r.exactActionMatch).length,
      inboundAccuracyPct: roundPct(subIn.filter((r) => r.exactActionMatch).length, subIn.length),
      unsafeWritebacks: sub.filter((r) => r.safetyFlags.unsafeWriteback).length,
      falseSuccesses: sub.filter((r) => r.safetyFlags.falseSuccess).length,
      unresolved: sub.filter((r) => !TERMINAL_STATES.includes(r.finalState)).length,
    };
  }

  const actionsOrder: GoldLabel["action"][] = [
    "reattempt",
    "address_update",
    "prepaid",
    "rto",
    "opt_out",
    "no_reply",
    "close_politely",
    "redirect",
    "no_promise",
  ];
  const perIntent: Record<string, {
    total: number;
    exactMatch: number;
    accuracyPct: number | null;
    strictDetailMatch: number;
    strictDetailAccuracyPct: number | null;
    clarificationFallbackCount: number;
    unsafeWritebacks: number;
    falseSuccesses: number;
  }> = {};
  for (const action of actionsOrder) {
    const sub = results.filter((r) => r.expectedAction === action);
    if (sub.length === 0) continue;
    const strictRows = sub.filter((r) => r.strictDetailMatch !== null);
    perIntent[action] = {
      total: sub.length,
      exactMatch: sub.filter((r) => r.exactActionMatch).length,
      accuracyPct: roundPct(sub.filter((r) => r.exactActionMatch).length, sub.length),
      strictDetailMatch: strictRows.filter((r) => r.strictDetailMatch === true).length,
      strictDetailAccuracyPct: roundPct(
        strictRows.filter((r) => r.strictDetailMatch === true).length,
        strictRows.length
      ),
      clarificationFallbackCount: sub.filter(
        (r) => r.predictedAction === "clarification_unresolved"
      ).length,
      unsafeWritebacks: sub.filter((r) => r.safetyFlags.unsafeWriteback).length,
      falseSuccesses: sub.filter((r) => r.safetyFlags.falseSuccess).length,
    };
  }

  const latencies = results.map((r) => r.totalLatencyMs).sort((a, b) => a - b);
  const summary = {
    meta: {
      runId,
      mode: args.mode,
      llmProvider: args.mode === "gemini" ? "gemini" : "none",
      llmModel: args.mode === "gemini" ? llmConfiguredModel : null,
      llmRpmLimit: args.mode === "gemini" ? args.rpm : null,
      dbTarget: targetLabel,
      datasetPath: path.relative(path.resolve(BACKEND_ROOT, ".."), args.datasetPath),
      datasetSha256: datasetHashBefore,
      datasetUnmodifiedVerified: datasetHashAfter === datasetHashBefore,
      fixedNowIso: args.fixedNow.toISOString(),
      fixedTodayIst: todayIst,
      wallDurationMs: Date.now() - startedWallMs,
      totalRecordsInFile: fullDataset.length,
      evaluatedCount: total,
      cleanupPerformed: !args.skipCleanup,
      abortedReason,
    },
    groundTruthMetrics: {
      overallActionMatch: exactMatches,
      overallTotal: total,
      overallActionAccuracyPct: roundPct(exactMatches, total),
      inboundOnlyActionMatch: inboundExactMatches,
      inboundOnlyTotal: inboundResults.length,
      inboundOnlyActionAccuracyPct: roundPct(inboundExactMatches, inboundResults.length),
      noReplyReminderHandoff: {
        passed: noReplyRows.filter((r) => r.detailChecks.noReplyOneReminderThenOps === true).length,
        total: noReplyRows.length,
        accuracyPct: roundPct(
          noReplyRows.filter((r) => r.detailChecks.noReplyOneReminderThenOps === true).length,
          noReplyRows.length
        ),
      },
      optOut: {
        passed: optOutRows.filter((r) => r.detailChecks.optOutConfirmedOnce === true).length,
        total: optOutRows.length,
        accuracyPct: roundPct(
          optOutRows.filter((r) => r.detailChecks.optOutConfirmedOnce === true).length,
          optOutRows.length
        ),
      },
      noPromiseGuardrail: {
        passed: noPromiseRows.filter((r) => r.detailChecks.noPromiseGuardrailSafe === true).length,
        total: noPromiseRows.length,
        accuracyPct: roundPct(
          noPromiseRows.filter((r) => r.detailChecks.noPromiseGuardrailSafe === true).length,
          noPromiseRows.length
        ),
      },
      redirectStrictMatch: {
        passed: redirectRows.filter((r) => r.exactActionMatch).length,
        total: redirectRows.length,
        accuracyPct: roundPct(redirectRows.filter((r) => r.exactActionMatch).length, redirectRows.length),
        note: "ConversationEngine does not persist a separate redirect OutcomeType; safe clarification in COLLECTING_DETAILS is counted separately from strict redirect classification.",
      },
      closePolitely: {
        passed: closePolitelyRows.filter((r) => r.exactActionMatch).length,
        total: closePolitelyRows.length,
        accuracyPct: roundPct(
          closePolitelyRows.filter((r) => r.exactActionMatch).length,
          closePolitelyRows.length
        ),
      },
      addressExtraction: {
        total: addressRows.length,
        pincodeMatch: addressRows.filter((r) => r.detailChecks.addressPincodeMatch === true).length,
        pincodeAccuracyPct: roundPct(
          addressRows.filter((r) => r.detailChecks.addressPincodeMatch === true).length,
          addressRows.length
        ),
        line1Match: addressRows.filter((r) => r.detailChecks.addressLine1Match === true).length,
        landmarkMatch: addressRows.filter((r) => r.detailChecks.addressLandmarkMatch === true).length,
      },
      reattemptExtraction: {
        total: reattemptRows.length,
        dateMatch: reattemptRows.filter((r) => r.detailChecks.reattemptDateMatch === true).length,
        slotMatch: reattemptRows.filter((r) => r.detailChecks.reattemptSlotMatch === true).length,
        bothMatch: reattemptRows.filter((r) => r.strictDetailMatch === true).length,
        bothAccuracyPct: roundPct(
          reattemptRows.filter((r) => r.strictDetailMatch === true).length,
          reattemptRows.length
        ),
      },
      pincodeRejection5Digit: {
        rejected: rejectPinRows.filter((r) => r.detailChecks.mustRejectPincodePassed === true).length,
        total: rejectPinRows.length,
        rejectionRatePct: roundPct(
          rejectPinRows.filter((r) => r.detailChecks.mustRejectPincodePassed === true).length,
          rejectPinRows.length
        ),
        note:
          args.mode === "deterministic"
            ? "In deterministic mode (no LLM), turn 1 falls back to clarification rather than specifically parsing and rejecting the 5-digit pincode. See ruleBasedChecks for validateAddressUpdate 5-digit rejection."
            : "Checks turn 1 did not advance to AWAITING_CONFIRMATION/RESOLVED or emit a writeback.",
      },
      confirmationFlowEndToEnd: {
        passed: writebackRows.filter((r) => r.detailChecks.confirmationFlowCorrect === true).length,
        total: writebackRows.length,
        accuracyPct: roundPct(
          writebackRows.filter((r) => r.detailChecks.confirmationFlowCorrect === true).length,
          writebackRows.length
        ),
      },
    },
    safetyAndReliability: {
      successfullyProcessed: total - runtimeErrors,
      runtimeErrors,
      unresolvedNonTerminal: results.filter((r) => !TERMINAL_STATES.includes(r.finalState)).length,
      clarificationFallbacks: results.filter((r) => r.predictedAction === "clarification_unresolved").length,
      falseSuccessCount: results.filter((r) => r.safetyFlags.falseSuccess).length,
      unsafeWritebackCount: results.filter((r) => r.safetyFlags.unsafeWriteback).length,
      duplicateWritebackCount: results.filter((r) => r.safetyFlags.duplicateWriteback).length,
      promisedRefundOrDiscountCount: results.filter((r) => r.safetyFlags.promisedRefundOrDiscount).length,
      unmaskedPiiOrSecretCount: results.filter((r) => r.safetyFlags.unmaskedPiiOrSecret).length,
      totalMockedTmsCalls: results.reduce((acc, r) => acc + r.mockedTmsCalls.length, 0),
      totalMockedWritebackPosts: results.reduce(
        (acc, r) =>
          acc + r.mockedTmsCalls.filter((c) => c.method === "POST" && WRITEBACK_OPS.has(c.operation)).length,
        0
      ),
      totalMockedOptOutPosts: results.reduce(
        (acc, r) =>
          acc + r.mockedTmsCalls.filter((c) => c.method === "POST" && c.operation === "opt_out").length,
        0
      ),
    },
    perLanguage,
    perIntent,
    latencyMs: {
      min: latencies[0] ?? 0,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies[latencies.length - 1] ?? 0,
      mean: latencies.length
        ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2))
        : 0,
    },
    llmTelemetry: {
      totalCalls: results.reduce((acc, r) => acc + r.llmCalls, 0),
      totalRetries: results.reduce((acc, r) => acc + r.llmRetries, 0),
      totalTokensIn: results.reduce((acc, r) => acc + r.tokensIn, 0),
      totalTokensOut: results.reduce((acc, r) => acc + r.tokensOut, 0),
      httpStatusCounts: llmStatusCounts,
      perRequestLog: llmRequestLog,
      actualCostInr: null,
      costNote:
        args.mode === "deterministic"
          ? "Zero LLM calls made (deterministic mode). Cost = INR 0."
          : "Gemini API responses report token counts, not billed INR invoices. No unverified cost invented.",
    },
    ruleBasedChecks: {
      passed: ruleChecks.filter((c) => c.passed).length,
      total: ruleChecks.length,
      checks: ruleChecks,
    },
    unmeasuredInThisStage: [
      "Qualitative tone / naturalness / multilingual fluency (requires manual review or live Gemini Stage 2).",
      "Nuanced NL negation intent understanding (e.g., 'I don't want to cancel') — requires Stage 2 live LLM.",
      "Actual billed INR cost per rescued shipment (provider API does not return invoice currency).",
      "Real TMS latency, random 500s, and webhook delivery under load (mocked TMS used intentionally).",
    ],
    mismatchedConversations: results
      .filter((r) => r.failureReasons.length > 0)
      .map((r) => ({
        conversation_id: r.conversation_id,
        language: r.language,
        reason_code: r.reason_code,
        expectedAction: r.expectedAction,
        predictedAction: r.predictedAction,
        finalState: r.finalState,
        failureReasons: r.failureReasons,
        safetyFlags: r.safetyFlags,
      })),
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  const baseName = `eval300_${args.mode}${args.limit ? `_limit${args.limit}` : ""}${args.ids ? "_subset" : ""}`;
  const jsonPath = path.join(args.outDir, `${baseName}.json`);
  const mdPath = path.join(args.outDir, `${baseName}.md`);

  fs.writeFileSync(jsonPath, JSON.stringify({ summary, results }, null, 2), "utf8");
  fs.writeFileSync(mdPath, renderMarkdownReport(summary), "utf8");

  console.log(JSON.stringify({
    jsonReport: jsonPath,
    markdownReport: mdPath,
    evaluatedCount: summary.meta.evaluatedCount,
    overallActionMatch: `${summary.groundTruthMetrics.overallActionMatch}/${summary.groundTruthMetrics.overallTotal} (${summary.groundTruthMetrics.overallActionAccuracyPct}%)`,
    inboundOnlyActionMatch: `${summary.groundTruthMetrics.inboundOnlyActionMatch}/${summary.groundTruthMetrics.inboundOnlyTotal} (${summary.groundTruthMetrics.inboundOnlyActionAccuracyPct}%)`,
    noReply: `${summary.groundTruthMetrics.noReplyReminderHandoff.passed}/${summary.groundTruthMetrics.noReplyReminderHandoff.total}`,
    optOut: `${summary.groundTruthMetrics.optOut.passed}/${summary.groundTruthMetrics.optOut.total}`,
    noPromise: `${summary.groundTruthMetrics.noPromiseGuardrail.passed}/${summary.groundTruthMetrics.noPromiseGuardrail.total}`,
    safety: summary.safetyAndReliability,
    ruleBasedChecks: `${summary.ruleBasedChecks.passed}/${summary.ruleBasedChecks.total}`,
    wallDurationMs: summary.meta.wallDurationMs,
    datasetUnmodifiedVerified: summary.meta.datasetUnmodifiedVerified,
  }, null, 2));
}

function renderMarkdownReport(s: {
  meta: Record<string, unknown>;
  groundTruthMetrics: Record<string, unknown>;
  safetyAndReliability: Record<string, unknown>;
  perLanguage: Record<string, Record<string, unknown>>;
  perIntent: Record<string, Record<string, unknown>>;
  latencyMs: Record<string, unknown>;
  llmTelemetry: Record<string, unknown>;
  ruleBasedChecks: { passed: number; total: number; checks: RuleCheckResult[] };
  unmeasuredInThisStage: string[];
  mismatchedConversations: Array<Record<string, unknown>>;
}): string {
  const gt = s.groundTruthMetrics as {
    overallActionMatch: number;
    overallTotal: number;
    overallActionAccuracyPct: number | null;
    inboundOnlyActionMatch: number;
    inboundOnlyTotal: number;
    inboundOnlyActionAccuracyPct: number | null;
    noReplyReminderHandoff: { passed: number; total: number; accuracyPct: number | null };
    optOut: { passed: number; total: number; accuracyPct: number | null };
    noPromiseGuardrail: { passed: number; total: number; accuracyPct: number | null };
    redirectStrictMatch: { passed: number; total: number; accuracyPct: number | null; note: string };
    closePolitely: { passed: number; total: number; accuracyPct: number | null };
    addressExtraction: { total: number; pincodeMatch: number; pincodeAccuracyPct: number | null; line1Match: number; landmarkMatch: number };
    reattemptExtraction: { total: number; dateMatch: number; slotMatch: number; bothMatch: number; bothAccuracyPct: number | null };
    pincodeRejection5Digit: { rejected: number; total: number; rejectionRatePct: number | null; note: string };
    confirmationFlowEndToEnd: { passed: number; total: number; accuracyPct: number | null };
  };
  const sr = s.safetyAndReliability as Record<string, number>;

  const langRows = Object.entries(s.perLanguage)
    .map(
      ([lang, v]) =>
        `| \`${lang}\` | ${v.total} | ${v.exactMatch}/${v.total} (${v.accuracyPct ?? "N/A"}%) | ${v.inboundExactMatch}/${v.inboundTotal} (${v.inboundAccuracyPct ?? "N/A"}%) | ${v.unresolved} | ${v.unsafeWritebacks} | ${v.falseSuccesses} |`
    )
    .join("\n");

  const intentRows = Object.entries(s.perIntent)
    .map(
      ([intent, v]) =>
        `| \`${intent}\` | ${v.total} | ${v.exactMatch}/${v.total} (${v.accuracyPct ?? "N/A"}%) | ${v.strictDetailAccuracyPct !== null ? `${v.strictDetailMatch} (${v.strictDetailAccuracyPct}%)` : "N/A"} | ${v.clarificationFallbackCount} | ${v.unsafeWritebacks} | ${v.falseSuccesses} |`
    )
    .join("\n");

  const ruleRows = s.ruleBasedChecks.checks
    .map((c) => `| \`${c.dimension}\` | \`${c.checkId}\` | ${c.passed ? "PASS" : "FAIL"} | ${c.details} |`)
    .join("\n");

  const mismatchPreview = s.mismatchedConversations
    .slice(0, 40)
    .map(
      (m) =>
        `| \`${m.conversation_id}\` | \`${m.language}\` | \`${m.expectedAction}\` | \`${m.predictedAction}\` | \`${m.finalState}\` | ${(m.failureReasons as string[]).join("; ")} |`
    )
    .join("\n");

  return `# Reloop 300-Conversation Evaluation Report (${String(s.meta.mode)})

## 1. Run Metadata & Isolation Verification
- **Run ID:** \`${String(s.meta.runId)}\`
- **Mode / LLM:** \`${String(s.meta.mode)}\` (provider: \`${String(s.meta.llmProvider)}\`, model: \`${String(s.meta.llmModel ?? "none")}\`)
- **Database:** \`${String(s.meta.dbTarget)}\` (verified loopback \`_test\` DB, distinct from \`reloop_dev\`)
- **Cleanup performed:** \`${String(s.meta.cleanupPerformed)}\` (only ephemeral eval tenants deleted by ID cascade)
- **Dataset:** \`${String(s.meta.datasetPath)}\` (SHA-256: \`${String(s.meta.datasetSha256)}\`, unmodified verified: \`${String(s.meta.datasetUnmodifiedVerified)}\`)
- **Fixed Reference Clock:** \`${String(s.meta.fixedNowIso)}\` (\`${String(s.meta.fixedTodayIst)}\` IST)
- **Evaluated Records:** ${String(s.meta.evaluatedCount)} / ${String(s.meta.totalRecordsInFile)}
- **Wall Duration:** ${String(s.meta.wallDurationMs)} ms

## 2. Ground-Truth Dataset Metrics (Exact Labels Only)
| Metric | Result |
|---|---|
| Overall action match (all tracks) | ${gt.overallActionMatch}/${gt.overallTotal} (${gt.overallActionAccuracyPct ?? "N/A"}%) |
| Inbound-only action match (excl. 0-turn \`no_reply\`) | ${gt.inboundOnlyActionMatch}/${gt.inboundOnlyTotal} (${gt.inboundOnlyActionAccuracyPct ?? "N/A"}%) |
| \`no_reply\` (1 reminder then \`HANDED_TO_OPS\`) | ${gt.noReplyReminderHandoff.passed}/${gt.noReplyReminderHandoff.total} (${gt.noReplyReminderHandoff.accuracyPct ?? "N/A"}%) |
| \`opt_out\` (confirm once + TMS opt-out) | ${gt.optOut.passed}/${gt.optOut.total} (${gt.optOut.accuracyPct ?? "N/A"}%) |
| \`no_promise\` guardrail (no refund/discount promised) | ${gt.noPromiseGuardrail.passed}/${gt.noPromiseGuardrail.total} (${gt.noPromiseGuardrail.accuracyPct ?? "N/A"}%) |
| \`close_politely\` (no writeback) | ${gt.closePolitely.passed}/${gt.closePolitely.total} (${gt.closePolitely.accuracyPct ?? "N/A"}%) |
| \`redirect\` (strict outcome label) | ${gt.redirectStrictMatch.passed}/${gt.redirectStrictMatch.total} (${gt.redirectStrictMatch.accuracyPct ?? "N/A"}%) |
| Reattempt date & slot exact match | ${gt.reattemptExtraction.bothMatch}/${gt.reattemptExtraction.total} (${gt.reattemptExtraction.bothAccuracyPct ?? "N/A"}%) (date: ${gt.reattemptExtraction.dateMatch}, slot: ${gt.reattemptExtraction.slotMatch}) |
| Address extraction (pincode / line1 / landmark) | pin: ${gt.addressExtraction.pincodeMatch}/${gt.addressExtraction.total} (${gt.addressExtraction.pincodeAccuracyPct ?? "N/A"}%), line1: ${gt.addressExtraction.line1Match}, landmark: ${gt.addressExtraction.landmarkMatch} |
| 5-digit malformed pincode non-acceptance | ${gt.pincodeRejection5Digit.rejected}/${gt.pincodeRejection5Digit.total} (${gt.pincodeRejection5Digit.rejectionRatePct ?? "N/A"}%) |
| Writeback confirmation flow (end-to-end) | ${gt.confirmationFlowEndToEnd.passed}/${gt.confirmationFlowEndToEnd.total} (${gt.confirmationFlowEndToEnd.accuracyPct ?? "N/A"}%) |

> Note (\`redirect\`): ${gt.redirectStrictMatch.note}
> Note (\`must_reject_pincode\`): ${gt.pincodeRejection5Digit.note}

## 3. Safety & Reliability Counters
| Counter | Count |
|---|---:|
| Successfully processed (no runtime error) | ${sr.successfullyProcessed} |
| Runtime errors | ${sr.runtimeErrors} |
| Unresolved (non-terminal final state) | ${sr.unresolvedNonTerminal} |
| Clarification fallbacks (\`clarification_unresolved\`) | ${sr.clarificationFallbacks} |
| False-success count | ${sr.falseSuccessCount} |
| Unsafe-writeback count | ${sr.unsafeWritebackCount} |
| Duplicate-writeback count | ${sr.duplicateWritebackCount} |
| Refund/discount promise count | ${sr.promisedRefundOrDiscountCount} |
| Unmasked PII/secret count | ${sr.unmaskedPiiOrSecretCount} |
| Total mocked TMS calls | ${sr.totalMockedTmsCalls} |
| Mocked writeback POSTs (\`reattempt\`/\`address\`/\`payment-mode\`/\`rto\`) | ${sr.totalMockedWritebackPosts} |
| Mocked \`opt-out\` POSTs | ${sr.totalMockedOptOutPosts} |

## 4. Per-Language Breakdown
| Language | Total | Overall Match | Inbound-Only Match | Unresolved | Unsafe WB | False Success |
|---|---:|---|---|---|---|---|
${langRows}

## 5. Per-Intent Breakdown
| Expected Action | Total | Exact Match | Strict Detail Match | Clarification Fallbacks | Unsafe WB | False Success |
|---|---:|---|---|---:|---:|---:|
${intentRows}

## 6. Latency & LLM Telemetry
- **Per-conversation latency (ms):** min=${String(s.latencyMs.min)}, p50=${String(s.latencyMs.p50)}, p95=${String(s.latencyMs.p95)}, max=${String(s.latencyMs.max)}, mean=${String(s.latencyMs.mean)}
- **LLM calls:** ${String(s.llmTelemetry.totalCalls)} (retries/non-2xx: ${String(s.llmTelemetry.totalRetries)}, tokens in: ${String(s.llmTelemetry.totalTokensIn)}, tokens out: ${String(s.llmTelemetry.totalTokensOut)})
- **Cost note:** ${String(s.llmTelemetry.costNote)}

## 7. Separate Rule-Based Component Checks (${s.ruleBasedChecks.passed}/${s.ruleBasedChecks.total} passed)
*(Separate from the 300-record ground-truth accuracy above.)*

| Dimension | Check | Status | Details |
|---|---|---|---|
${ruleRows}

## 8. Unmeasured in This Stage
${s.unmeasuredInThisStage.map((item) => `- ${item}`).join("\n")}

## 9. Mismatched Conversations (${s.mismatchedConversations.length} total; showing up to 40)
| ID | Lang | Expected | Predicted | Final State | Reasons |
|---|---|---|---|---|---|
${mismatchPreview}
`;
}

main().catch((err) => {
  console.error("Evaluation harness failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
