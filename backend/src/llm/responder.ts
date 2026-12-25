import type { ConversationState } from "@prisma/client";
import {
  checkOutboundSafety,
  containsPaymentCompletedClaim,
  containsPrematureSuccessClaim,
} from "../domain/guardrails.js";
import type { PendingAction, SupportedLanguage } from "../domain/intents.js";
import type { Logger } from "../utils/logger.js";
import { maskReplyReferenceForLlm } from "./privacy.js";
import { LlmReplyGenerationSchema, parseJsonFromLlm } from "./schemas.js";
import type { LlmProvider, LlmTokenUsage } from "./types.js";

export type ReplyScenario =
  | "opening"
  | "reminder"
  | "clarify"
  | "confirm_prompt"
  | "redirect"
  | "no_promise"
  | "close_politely"
  | "opt_out"
  | "writeback_confirmed"
  | "escalate";

export interface ResponseGenerationInput {
  scenario: ReplyScenario;
  language: SupportedLanguage;
  brand: string;
  reasonCode: string;
  nextState: ConversationState;
  paymentMode: string;
  pendingAction?: PendingAction | null;
  externalRef?: Record<string, unknown> | null;
  validationReason?: string;
  deterministicFallback: string;
  /**
   * Explicit marker for address-originated turns so response generation never
   * forwards address-related content to a third-party provider.
   */
  addressOriginated?: boolean;
}

export interface ResponseGenerationResult {
  text: string;
  fallbackUsed: boolean;
  usage?: LlmTokenUsage;
}

export interface ResponseGenerator {
  generateReply(input: ResponseGenerationInput): Promise<ResponseGenerationResult>;
}

const ADDRESS_VALIDATION_REASON_REGEX =
  /^(?:MISSING_ADDRESS_LINE|MISSING_HOUSE_NUMBER|MISSING_LANDMARK|MISSING_CITY|INVALID_PINCODE_FORMAT|UNSERVICEABLE_PINCODE|ADDRESS_)/;

function verifyGeneratedReplyFacts(
  reply: string,
  input: ResponseGenerationInput
): boolean {
  if (
    input.nextState !== "RESOLVED" &&
    containsPrematureSuccessClaim(reply)
  ) {
    return false;
  }

  // Payment-completion claims are prohibited for PREPAID_PENDING even when
  // nextState === RESOLVED (link generated != payment completed).
  if (
    input.paymentMode.toUpperCase() === "PREPAID_PENDING" &&
    containsPaymentCompletedClaim(reply)
  ) {
    return false;
  }

  if (
    input.scenario === "writeback_confirmed" &&
    input.pendingAction?.action === "prepaid"
  ) {
    const paymentLink =
      input.externalRef && typeof input.externalRef.payment_link === "string"
        ? input.externalRef.payment_link
        : null;
    if (paymentLink && !reply.includes(paymentLink)) {
      return false;
    }
  }

  return true;
}

function responseSystemPrompt(): string {
  return [
    "You draft concise, polite customer chat replies for Dellivery NDR Rescue.",
    'Return ONLY JSON: {"reply": "..."}.',
    "Rules:",
    "- Respond strictly in the requested language (en, hi in Devanagari, hinglish in Roman script, or ta in Tamil script).",
    "- Never promise refunds, discounts, cashback, or free delivery.",
    "- Never claim a delivery slot, address update, RTO, or payment is completed unless nextState is RESOLVED and explicitly stated in facts.",
    "- If paymentMode is PREPAID_PENDING, explicitly state payment is pending and include the exact payment_link.",
    "- Keep replies concise (1-3 sentences) and free of phone numbers or internal IDs.",
  ].join("\n");
}

export class LlmResponseGenerator implements ResponseGenerator {
  private readonly provider: LlmProvider;
  private readonly logger?: Logger;

  constructor(deps: { provider: LlmProvider; logger?: Logger }) {
    this.provider = deps.provider;
    this.logger = deps.logger;
  }

  public async generateReply(
    input: ResponseGenerationInput
  ): Promise<ResponseGenerationResult> {
    if (!this.provider.isConfigured) {
      return {
        text: input.deterministicFallback,
        fallbackUsed: true,
      };
    }

    const isAddressOriginated =
      input.addressOriginated === true ||
      input.pendingAction?.action === "address_update" ||
      (typeof input.validationReason === "string" &&
        ADDRESS_VALIDATION_REASON_REGEX.test(input.validationReason));

    if (isAddressOriginated) {
      return {
        text: input.deterministicFallback,
        fallbackUsed: false,
      };
    }

    // Confirmation prompts must always use the deterministic template so the LLM
    // cannot hallucinate premature completion or drift from the pending action.
    if (input.scenario === "confirm_prompt") {
      return {
        text: input.deterministicFallback,
        fallbackUsed: false,
      };
    }

    // Sensitive payment claims must always come from the deterministic template
    // (pending status + exact payment link), never from a generated paraphrase.
    if (
      input.scenario === "writeback_confirmed" &&
      (input.pendingAction?.action === "prepaid" ||
        input.paymentMode.toUpperCase() === "PREPAID_PENDING")
    ) {
      return {
        text: input.deterministicFallback,
        fallbackUsed: true,
      };
    }

    const effectivePaymentMode =
      input.pendingAction?.action === "prepaid" ||
      input.paymentMode.toUpperCase() === "PREPAID_PENDING"
        ? "PREPAID_PENDING"
        : input.paymentMode;

    const facts = {
      scenario: input.scenario,
      language: input.language,
      brand: input.brand,
      reasonCode: input.reasonCode,
      nextState: input.nextState,
      paymentMode: effectivePaymentMode,
      pendingAction: input.pendingAction ?? null,
      paymentLink:
        input.externalRef && typeof input.externalRef.payment_link === "string"
          ? input.externalRef.payment_link
          : null,
      validationReason: input.validationReason ?? null,
      referenceMessage: maskReplyReferenceForLlm(input.deterministicFallback),
    };

    let usage: LlmTokenUsage | undefined;
    try {
      const response = await this.provider.generate({
        systemPrompt: responseSystemPrompt(),
        userPrompt: JSON.stringify(facts),
        jsonMode: true,
        temperature: 0.2,
        maxTokens: 250,
      });
      usage = response.usage;

      const parsedJson = parseJsonFromLlm(response.content);
      const validated = LlmReplyGenerationSchema.safeParse(parsedJson);
      if (!validated.success) {
        return {
          text: input.deterministicFallback,
          fallbackUsed: true,
          usage,
        };
      }

      const candidate = validated.data.reply;
      checkOutboundSafety({
        text: candidate,
        paymentMode: effectivePaymentMode,
        nextState: input.nextState,
      });

      if (!verifyGeneratedReplyFacts(candidate, input)) {
        this.logger?.warn("LLM reply failed factual guardrail; using fallback", {
          scenario: input.scenario,
          nextState: input.nextState,
        });
        return {
          text: input.deterministicFallback,
          fallbackUsed: true,
          usage,
        };
      }

      return {
        text: candidate,
        fallbackUsed: false,
        usage,
      };
    } catch (err) {
      this.logger?.warn("LLM response generation failed or blocked; using deterministic fallback", {
        scenario: input.scenario,
        error: err instanceof Error ? err : new Error("LLM response generation failure"),
      });
      return {
        text: input.deterministicFallback,
        fallbackUsed: true,
        ...(usage ? { usage } : {}),
      };
    }
  }
}
