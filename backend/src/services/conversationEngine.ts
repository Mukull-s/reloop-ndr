import crypto from "node:crypto";
import type { Conversation, ConversationState, Shipment } from "@prisma/client";
import {
  assertSafeConversationLeaseMs,
  computeConversationLeaseFromEnv,
  computeConversationLeaseMs,
  type EnvConfig,
} from "../config/env.js";
import {
  buildConfirmationPrompt,
  classifyConfirmationReply,
} from "../domain/confirmation.js";
import { checkOutboundSafety } from "../domain/guardrails.js";
import {
  ExtractedIntentSchema,
  PendingActionSchema,
  PendingAddressDraftSchema,
  type ExtractedIntent,
  type PendingAction,
  type PendingAddressDraft,
  type SupportedLanguage,
} from "../domain/intents.js";
import { hasMeaningfulHouseOrPlotInfo, normalizeIndianDigits, normalizePincode } from "../domain/address.js";
import {
  TERMINAL_STATES,
  assertLegalTransition,
  canAutomateConversation,
} from "../domain/stateMachine.js";
import {
  buildClosePolitelyMessage,
  buildEscalationMessage,
  buildLanguageClarificationMessage,
  buildNoPromiseMessage,
  buildOpeningMessage,
  buildOptOutConfirmation,
  buildRedirectMessage,
  buildReminderMessage,
  buildWritebackConfirmedMessage,
  normalizeInitialLanguage,
} from "../domain/templates.js";
import {
  isOptOutUtterance,
  validateAddressUpdate,
  validatePrepaidEligibility,
  validateReattempt,
  validateRtoEligibility,
} from "../domain/validators.js";
import {
  type ConversationRepository,
  type NewMessageRecord,
  type NewOutcomeRecord,
  type NewShipmentEventRecord,
  type PendingClaimInput,
  type PollFenceInput,
} from "../repositories/conversationRepository.js";
import type { TmsClient } from "../tms/client.js";
import type { WritebackService } from "./writebackService.js";
import {
  detectDiscountOrRefundDemand,
  type IntentExtractor,
} from "../llm/extractor.js";
import type { ReplyScenario, ResponseGenerator } from "../llm/responder.js";
import type { LlmTokenUsage } from "../llm/types.js";
import {
  ConflictError,
  NotFoundError,
  PendingClaimLostError,
  PendingIdentityMismatchError,
  PollLockLostError,
  ShutdownRequestedError,
} from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";

export interface TurnResult {
  conversation: Conversation;
  outboundMessages: string[];
  suppressed: boolean;
  deduplicated?: boolean;
  reason?: string;
}

export function deterministicUuid(seed: string): string {
  const bytes = crypto.createHash("sha256").update(seed).digest().subarray(0, 16);
  // Set RFC 4122 version 4 & variant bits for PostgreSQL UUID compatibility.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseAddressDraft(raw: unknown): PendingAddressDraft | null {
  const parsed = PendingAddressDraftSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function extractStandalonePincodeCandidate(text: string): string | undefined {
  const normalized = normalizeIndianDigits(text).trim();
  if (!normalized || normalized.length > 80) {
    return undefined;
  }
  const matches = normalized.match(/(?<!\d)(?:\d[\s-]?){4,7}\d(?!\d)|(?<!\d)\d{4,7}(?!\d)/g);
  if (!matches || matches.length !== 1) {
    return undefined;
  }
  const compact = matches[0].replace(/[\s-]+/g, "");
  return /^\d{4,7}$/.test(compact) ? compact : undefined;
}

function buildValidatedAddressDraft(
  candidate: {
    line1?: string;
    landmark?: string;
    city?: string;
    pincode?: string;
  },
  validationCode: string
): PendingAddressDraft | null {
  const draft: PendingAddressDraft = { action: "address_update_draft" };

  const line1 = candidate.line1?.trim() ?? "";
  if (
    validationCode !== "MISSING_ADDRESS_LINE" &&
    validationCode !== "MISSING_HOUSE_NUMBER" &&
    line1.length >= 3 &&
    hasMeaningfulHouseOrPlotInfo(line1)
  ) {
    draft.line1 = line1;
  }

  const landmark = candidate.landmark?.trim() ?? "";
  if (
    validationCode !== "MISSING_LANDMARK" &&
    landmark.length >= 2 &&
    !/^\d{6}$/.test(normalizePincode(landmark) ?? landmark)
  ) {
    draft.landmark = landmark;
  }

  const city = candidate.city?.trim() ?? "";
  if (
    validationCode !== "MISSING_CITY" &&
    city.length >= 2 &&
    !/^\d+$/.test(city.replace(/[\s-]+/g, ""))
  ) {
    draft.city = city;
  }

  if (
    validationCode !== "INVALID_PINCODE_FORMAT" &&
    validationCode !== "UNSERVICEABLE_PINCODE"
  ) {
    const validSixPin = normalizePincode(candidate.pincode);
    if (validSixPin) {
      draft.pincode = validSixPin;
    }
  }

  const hasAnyField = Boolean(
    draft.line1 || draft.landmark || draft.city || draft.pincode
  );
  return hasAnyField ? draft : null;
}

export class ConversationEngine {
  private readonly repo: ConversationRepository;
  private readonly tmsClient: TmsClient;
  private readonly writebackService: WritebackService;
  private readonly intentExtractor?: IntentExtractor;
  private readonly responseGenerator?: ResponseGenerator;
  private readonly logger?: Logger;
  private readonly leaseMs: number;

  constructor(deps: {
    repository: ConversationRepository;
    tmsClient: TmsClient;
    writebackService: WritebackService;
    intentExtractor?: IntentExtractor;
    responseGenerator?: ResponseGenerator;
    logger?: Logger;
    leaseMs?: number;
    env?: Pick<
      EnvConfig,
      "LLM_TIMEOUT_MS" | "LLM_MAX_RETRIES" | "TMS_TIMEOUT_MS" | "TMS_MAX_RETRIES"
    >;
  }) {
    this.repo = deps.repository;
    this.tmsClient = deps.tmsClient;
    this.writebackService = deps.writebackService;
    this.intentExtractor = deps.intentExtractor;
    this.responseGenerator = deps.responseGenerator;
    this.logger = deps.logger;
    const computedLeaseMs = deps.env
      ? computeConversationLeaseFromEnv(deps.env)
      : computeConversationLeaseMs({});
    this.leaseMs = assertSafeConversationLeaseMs(deps.leaseMs ?? computedLeaseMs);
  }

  private toTurnResult(
    committed: { conversation: Conversation; outboundSuppressed?: boolean },
    outboundMessages: string[]
  ): TurnResult {
    if (committed.outboundSuppressed) {
      return {
        conversation: committed.conversation,
        outboundMessages: [],
        suppressed: true,
        reason: "opted_out",
      };
    }
    return {
      conversation: committed.conversation,
      outboundMessages,
      suppressed: false,
    };
  }

  public getProcessingLeaseMs(): number {
    return this.leaseMs;
  }

  private startClaimHeartbeat(
    tenantId: string,
    conversationId: string,
    claimToken: string
  ): { stop: () => void; assertActive: () => void } {
    const renew = this.repo.renewClaim?.bind(this.repo);
    if (!renew) {
      return { stop: () => {}, assertActive: () => {} };
    }
    const intervalMs = Math.max(50, Math.floor(this.leaseMs / 3));
    let stopped = false;
    let lostError: Error | null = null;
    const timer = setInterval(() => {
      if (stopped) {
        return;
      }
      void renew(tenantId, conversationId, claimToken).catch((err: unknown) => {
        lostError =
          err instanceof Error
            ? err
            : new ConflictError("Processing lease lost; aborting turn");
        stopped = true;
        clearInterval(timer);
      });
    }, intervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    return {
      stop: () => {
        stopped = true;
        clearInterval(timer);
      },
      assertActive: () => {
        if (lostError) {
          throw lostError;
        }
      },
    };
  }

  private async verifyActiveClaim(
    tenantId: string,
    conversationId: string,
    claimToken: string,
    heartbeat: { assertActive: () => void }
  ): Promise<void> {
    heartbeat.assertActive();
    if (this.repo.renewClaim) {
      await this.repo.renewClaim(tenantId, conversationId, claimToken);
    }
  }

  private async isShipmentOptedOut(
    tenantId: string,
    shipment: Shipment
  ): Promise<boolean> {
    if (shipment.optedOut) {
      return true;
    }
    if (shipment.customerPhoneHmac) {
      return this.repo.isOptedOut(tenantId, shipment.customerPhoneHmac);
    }
    return false;
  }

  private prepareSafeOutbound(
    text: string,
    language: SupportedLanguage,
    paymentMode?: string,
    usage?: LlmTokenUsage,
    nextState?: ConversationState
  ): NewMessageRecord {
    checkOutboundSafety({ text, paymentMode, nextState });
    return {
      direction: "outbound",
      senderType: "bot",
      redactedText: text,
      language,
      ...(usage
        ? {
            llmTokensIn: usage.inputTokens,
            llmTokensOut: usage.outputTokens,
            ...(usage.estimatedCostInr !== undefined
              ? { llmCostInr: usage.estimatedCostInr }
              : {}),
          }
        : {}),
    };
  }

  private async prepareGeneratedOutbound(params: {
    scenario: ReplyScenario;
    language: SupportedLanguage;
    shipment: Shipment;
    nextState: ConversationState;
    deterministicFallback: string;
    pendingAction?: PendingAction | null;
    externalRef?: Record<string, unknown> | null;
    validationReason?: string;
    paymentModeOverride?: string;
    extractionUsage?: LlmTokenUsage;
    bypassResponseGeneration?: boolean;
    addressOriginated?: boolean;
  }): Promise<{ text: string; record: NewMessageRecord }> {
    let text = params.deterministicFallback;
    let totalIn = params.extractionUsage?.inputTokens ?? 0;
    let totalOut = params.extractionUsage?.outputTokens ?? 0;
    let hasUsage = Boolean(params.extractionUsage);
    let totalCostInr = params.extractionUsage?.estimatedCostInr ?? 0;
    let costComplete = params.extractionUsage
      ? params.extractionUsage.estimatedCostInr !== undefined ||
        (params.extractionUsage.inputTokens === 0 &&
          params.extractionUsage.outputTokens === 0)
      : true;

    const addressOriginated =
      params.addressOriginated === true ||
      params.pendingAction?.action === "address_update";
    const skipThirdPartyLlm =
      params.bypassResponseGeneration === true || addressOriginated;

    if (this.responseGenerator && !skipThirdPartyLlm) {
      const gen = await this.responseGenerator.generateReply({
        scenario: params.scenario,
        language: params.language,
        brand: params.shipment.brand,
        reasonCode: params.shipment.reasonCode,
        nextState: params.nextState,
        paymentMode: params.paymentModeOverride ?? params.shipment.paymentMode,
        pendingAction: params.pendingAction,
        externalRef: params.externalRef,
        validationReason: params.validationReason,
        deterministicFallback: params.deterministicFallback,
        addressOriginated,
      });
      text = gen.text;
      if (gen.usage) {
        hasUsage = true;
        totalIn += gen.usage.inputTokens;
        totalOut += gen.usage.outputTokens;
        if (gen.usage.estimatedCostInr !== undefined) {
          totalCostInr += gen.usage.estimatedCostInr;
        } else if (gen.usage.inputTokens > 0 || gen.usage.outputTokens > 0) {
          costComplete = false;
        }
      }
    }

    const usage: LlmTokenUsage | undefined = hasUsage
      ? {
          inputTokens: totalIn,
          outputTokens: totalOut,
          ...(costComplete && (totalIn > 0 || totalOut > 0)
            ? { estimatedCostInr: Number(totalCostInr.toFixed(6)) }
            : {}),
        }
      : undefined;

    return {
      text,
      record: this.prepareSafeOutbound(
        text,
        params.language,
        params.paymentModeOverride ?? params.shipment.paymentMode,
        usage,
        params.nextState
      ),
    };
  }

  public async startConversation(params: {
    tenantId: string;
    shipmentId: string;
    pollFence?: PollFenceInput;
    pendingClaim?: PendingClaimInput;
    shouldStop?: () => boolean;
  }): Promise<TurnResult> {
    const assertNotStopped = (): void => {
      if (params.shouldStop?.()) {
        throw new ShutdownRequestedError();
      }
    };

    assertNotStopped();
    const resolveNow = () =>
      params.pollFence?.nowFn
        ? params.pollFence.nowFn()
        : (params.pollFence?.now ?? new Date());
    const now = resolveNow();
    const pollFence = params.pollFence
      ? { ...params.pollFence, now }
      : undefined;
    if (params.pendingClaim && !pollFence) {
      throw new PendingClaimLostError(
        "Pending conversation claim requires poll ownership fencing"
      );
    }

    const shipment = await this.repo.getShipment(params.tenantId, params.shipmentId);
    if (!shipment) {
      throw new NotFoundError("Shipment not found");
    }
    if (params.pendingClaim) {
      const claim = params.pendingClaim;
      if (
        shipment.id !== claim.shipmentId ||
        shipment.ndrId !== claim.ndrId ||
        shipment.attemptNo !== claim.attemptNo
      ) {
        throw new PendingIdentityMismatchError(
          "Shipment snapshot no longer matches the pending NDR attempt"
        );
      }
    }

    const existingActive = await this.repo.findActiveByShipment(
      params.tenantId,
      params.shipmentId
    );
    if (existingActive && existingActive.state !== "NDR_RECEIVED") {
      return {
        conversation: existingActive,
        outboundMessages: [],
        suppressed: true,
        reason: "active_conversation_exists",
      };
    }

    const attemptConv =
      !existingActive && shipment.ndrId && this.repo.findConversationByNdrAttempt
        ? await this.repo.findConversationByNdrAttempt(
            params.tenantId,
            params.shipmentId,
            shipment.ndrId,
            shipment.attemptNo
          )
        : null;
    if (attemptConv && attemptConv.state !== "NDR_RECEIVED") {
      return {
        conversation: attemptConv,
        outboundMessages: [],
        suppressed: true,
        reason: TERMINAL_STATES.includes(attemptConv.state)
          ? "terminal_conversation_exists"
          : "active_conversation_exists",
      };
    }

    const language = normalizeInitialLanguage(shipment.preferredLanguage);
    let targetConv: Conversation;
    if (existingActive && existingActive.state === "NDR_RECEIVED") {
      targetConv = existingActive;
    } else if (attemptConv && attemptConv.state === "NDR_RECEIVED") {
      targetConv = attemptConv;
    } else {
      assertNotStopped();
      try {
        targetConv = await this.repo.createConversation({
          tenantId: params.tenantId,
          shipmentId: params.shipmentId,
          ndrId: shipment.ndrId ?? null,
          attemptNo: shipment.attemptNo,
          state: "NDR_RECEIVED",
          language,
          pollFence,
          pendingClaim: params.pendingClaim,
        });
      } catch (err) {
        if (
          err instanceof PollLockLostError ||
          err instanceof PendingClaimLostError ||
          err instanceof PendingIdentityMismatchError ||
          err instanceof ShutdownRequestedError
        ) {
          throw err;
        }
        if (err instanceof ConflictError) {
          const racedActive = await this.repo.findActiveByShipment(
            params.tenantId,
            params.shipmentId
          );
          if (racedActive) {
            return {
              conversation: racedActive,
              outboundMessages: [],
              suppressed: true,
              reason: "active_conversation_exists",
            };
          }
          if (shipment.ndrId && this.repo.findConversationByNdrAttempt) {
            const racedAttempt = await this.repo.findConversationByNdrAttempt(
              params.tenantId,
              params.shipmentId,
              shipment.ndrId,
              shipment.attemptNo
            );
            if (racedAttempt) {
              return {
                conversation: racedAttempt,
                outboundMessages: [],
                suppressed: true,
                reason: TERMINAL_STATES.includes(racedAttempt.state)
                  ? "terminal_conversation_exists"
                  : "active_conversation_exists",
              };
            }
          }
        }
        throw err;
      }
    }

    const claimOptions =
      pollFence || params.pendingClaim
        ? {
            pollFence,
            pendingClaim: params.pendingClaim,
            now: resolveNow(),
          }
        : undefined;
    const { conversation: claimed, claimToken } = await this.repo.claimProcessing(
      params.tenantId,
      targetConv.id,
      undefined,
      this.leaseMs,
      claimOptions
    );

    if (claimed.state !== "NDR_RECEIVED") {
      await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
      return {
        conversation: claimed,
        outboundMessages: [],
        suppressed: true,
        reason: TERMINAL_STATES.includes(claimed.state)
          ? "terminal_conversation_exists"
          : "active_conversation_exists",
      };
    }

    try {
      assertNotStopped();
      const optedOut = await this.isShipmentOptedOut(params.tenantId, shipment);
      if (optedOut) {
        assertLegalTransition(claimed.state, "OPTED_OUT");
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "OPTED_OUT",
          resolvedAt: new Date(),
          messages: [],
          events: [
            {
              eventType: "CONVERSATION_SUPPRESSED_OPT_OUT",
              source: "orchestrator",
              description: "Outbound contact suppressed due to existing opt-out",
            },
          ],
          pollFence,
        });
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }

      assertLegalTransition("NDR_RECEIVED", "CONTACTED");
      assertLegalTransition("CONTACTED", "WAITING_CUSTOMER");

      const opening = buildOpeningMessage({
        reasonCode: shipment.reasonCode,
        courierRemark: shipment.courierRemark,
        brand: shipment.brand,
        language,
      });
      const outbound = this.prepareSafeOutbound(
        opening,
        language,
        shipment.paymentMode,
        undefined,
        "WAITING_CUSTOMER"
      );

      assertNotStopped();
      const committed = await this.repo.commitTurn({
        tenantId: params.tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "WAITING_CUSTOMER",
        language,
        messages: [outbound],
        events: [
          {
            eventType: "CONVERSATION_STARTED",
            source: "orchestrator",
            description: `Initiated NDR conversation for ${shipment.reasonCode}`,
            metadata: { language },
          },
        ],
        openingMessageCommit: true,
        pollFence,
        pendingCompletion:
          params.pendingClaim && pollFence
            ? {
                ...params.pendingClaim,
                leaseMs: pollFence.leaseMs,
                now: resolveNow(),
              }
            : undefined,
      });

      if (committed.outboundSuppressed) {
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }
      return {
        conversation: committed.conversation,
        outboundMessages: [opening],
        suppressed: false,
      };
    } catch (err) {
      await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
      throw err;
    }
  }

  public async initiateHumanTakeover(params: {
    tenantId: string;
    conversationId: string;
    operatorId: string;
  }): Promise<Conversation> {
    const { conversation: claimed, claimToken } = await this.repo.claimProcessing(
      params.tenantId,
      params.conversationId,
      undefined,
      this.leaseMs
    );

    try {
      if (claimed.state === "HUMAN_TAKEOVER") {
        await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
        return claimed;
      }

      assertLegalTransition(claimed.state, "HUMAN_TAKEOVER");
      const now = new Date();

      const committed = await this.repo.commitTurn({
        tenantId: params.tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "HUMAN_TAKEOVER",
        humanTakeoverAt: now,
        takenOverBy: params.operatorId,
        resolvedAt: now,
        messages: [],
        events: [
          {
            eventType: "HUMAN_TAKEOVER",
            source: "operator",
            description: "Operator took over conversation",
            metadata: { operatorId: params.operatorId },
          },
        ],
      });

      return committed.conversation;
    } catch (err) {
      await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
      throw err;
    }
  }

  public async sendNoReplyReminder(params: {
    tenantId: string;
    conversationId: string;
    now?: Date;
  }): Promise<TurnResult> {
    const now = params.now ?? new Date();
    const { conversation: claimed, claimToken } = await this.repo.claimProcessing(
      params.tenantId,
      params.conversationId,
      undefined,
      this.leaseMs
    );

    try {
      if (!canAutomateConversation(claimed.state)) {
        await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
        return {
          conversation: claimed,
          outboundMessages: [],
          suppressed: true,
          reason: `blocked_in_state_${claimed.state}`,
        };
      }

      const shipment = await this.repo.getShipment(params.tenantId, claimed.shipmentId);
      if (!shipment) {
        throw new NotFoundError("Shipment not found");
      }

      if (await this.isShipmentOptedOut(params.tenantId, shipment)) {
        assertLegalTransition(claimed.state, "OPTED_OUT");
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "OPTED_OUT",
          resolvedAt: now,
          messages: [],
        });
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }

      const language = normalizeInitialLanguage(claimed.language ?? shipment.preferredLanguage);

      // Enforce at most one reminder; silence never triggers RTO.
      if (claimed.reminderSentAt !== null) {
        assertLegalTransition(claimed.state, "HANDED_TO_OPS");
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "HANDED_TO_OPS",
          resolvedAt: now,
          messages: [],
          outcome: {
            outcomeType: "no_reply",
            payload: { reason: "no_reply_after_one_reminder" },
            validationStatus: "completed",
            confirmedAt: now,
          },
          events: [
            {
              eventType: "NO_REPLY_HANDED_TO_OPS",
              source: "orchestrator",
              description: "Customer did not reply after one reminder; handed to ops",
            },
          ],
        });
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "handed_to_ops_after_reminder",
        };
      }

      assertLegalTransition(claimed.state, "REMINDER_SENT");
      const reminderText = buildReminderMessage(language, shipment.brand);
      const outbound = this.prepareSafeOutbound(
        reminderText,
        language,
        shipment.paymentMode,
        undefined,
        "REMINDER_SENT"
      );

      const committed = await this.repo.commitTurn({
        tenantId: params.tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "REMINDER_SENT",
        reminderSentAt: now,
        messages: [outbound],
        events: [
          {
            eventType: "REMINDER_SENT",
            source: "orchestrator",
            description: "Sent single no-reply reminder",
          },
        ],
      });

      if (committed.outboundSuppressed) {
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }
      return {
        conversation: committed.conversation,
        outboundMessages: [reminderText],
        suppressed: false,
      };
    } catch (err) {
      await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
      throw err;
    }
  }

  public async processCustomerTurn(params: {
    tenantId: string;
    conversationId: string;
    apiKey: string;
    customerText: string;
    inboundMessageId?: string;
    extractedIntent?: ExtractedIntent;
    now?: Date;
  }): Promise<TurnResult> {
    const now = params.now ?? new Date();

    if (params.inboundMessageId) {
      const alreadySeen = await this.repo.hasInboundMessage(
        params.conversationId,
        params.inboundMessageId
      );
      if (alreadySeen) {
        const existing = await this.repo.getConversation(
          params.tenantId,
          params.conversationId
        );
        if (!existing) {
          throw new NotFoundError("Conversation not found");
        }
        return {
          conversation: existing,
          outboundMessages: [],
          suppressed: true,
          deduplicated: true,
          reason: "duplicate_inbound_message",
        };
      }
    }

    const { conversation: claimed, claimToken } = await this.repo.claimProcessing(
      params.tenantId,
      params.conversationId,
      undefined,
      this.leaseMs
    );
    const heartbeat = this.startClaimHeartbeat(params.tenantId, claimed.id, claimToken);

    try {
      const shipment = await this.repo.getShipment(params.tenantId, claimed.shipmentId);
      if (!shipment) {
        throw new NotFoundError("Shipment not found");
      }

      const activeLang = normalizeInitialLanguage(
        params.extractedIntent?.language ?? claimed.language ?? shipment.preferredLanguage
      );

      const inboundRecord: NewMessageRecord = {
        inboundMessageId: params.inboundMessageId ?? null,
        direction: "inbound",
        senderType: "customer",
        redactedText: params.customerText,
        language: activeLang,
      };

      // 1. Terminal / Human Takeover / Opt-Out suppression guard
      if (!canAutomateConversation(claimed.state)) {
        const terminalOptOutRequested =
          isOptOutUtterance(params.customerText) ||
          params.extractedIntent?.intent === "opt_out";
        // STOP remains a global phone-identity opt-out even when this particular
        // conversation is already terminal. Preserve the terminal conversation
        // state while recording OptOut so other conversations cannot emit.
        if (terminalOptOutRequested && shipment.customerPhoneHmac) {
          await this.repo.recordOptOut({
            tenantId: params.tenantId,
            phoneHmac: shipment.customerPhoneHmac,
            shipmentId: shipment.id,
            conversationId: claimed.id,
            source: "customer_stop",
          });
        }
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: claimed.state,
          messages: [inboundRecord],
          events: [
            {
              eventType: "INBOUND_WHILE_AUTOMATION_BLOCKED",
              source: "orchestrator",
              description: `Recorded inbound message in terminal/takeover state ${claimed.state}`,
            },
            ...(terminalOptOutRequested
              ? [
                  {
                    eventType: "CUSTOMER_OPTED_OUT_WHILE_TERMINAL",
                    source: "orchestrator" as const,
                    description: `Recorded global phone opt-out while preserving terminal state ${claimed.state}`,
                  },
                ]
              : []),
          ],
        });
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: terminalOptOutRequested
            ? "opted_out"
            : `automation_blocked_${claimed.state}`,
        };
      }

      if (await this.isShipmentOptedOut(params.tenantId, shipment)) {
        assertLegalTransition(claimed.state, "OPTED_OUT");
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "OPTED_OUT",
          resolvedAt: now,
          messages: [inboundRecord],
        });
        return {
          conversation: committed.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }

      let parsedIntent = params.extractedIntent
        ? ExtractedIntentSchema.parse(params.extractedIntent)
        : undefined;
      let extractionUsage: LlmTokenUsage | undefined;

      // 2. Deterministic STOP / Opt-Out check (always preempts before LLM)
      if (!isOptOutUtterance(params.customerText) && !parsedIntent && this.intentExtractor) {
        const shouldExtract =
          claimed.state !== "AWAITING_CONFIRMATION" ||
          classifyConfirmationReply(params.customerText) === "ambiguous";
        if (shouldExtract) {
          const extraction = await this.intentExtractor.extract({
            brand: shipment.brand,
            reasonCode: shipment.reasonCode,
            courierRemark: shipment.courierRemark,
            city: shipment.city,
            paymentMode: shipment.paymentMode,
            conversationState: claimed.state,
            conversationLanguage: claimed.language as SupportedLanguage | null,
            fallbackLanguage: activeLang,
            customerText: params.customerText,
            now,
          });
          parsedIntent = extraction.extracted;
          extractionUsage = extraction.usage;
        }
      }

      const resolvedLang = parsedIntent?.language ?? activeLang;
      inboundRecord.language = resolvedLang;

      // 2b. STOP / Opt-Out check (deterministic or extracted)
      if (isOptOutUtterance(params.customerText) || parsedIntent?.intent === "opt_out") {
        assertLegalTransition(claimed.state, "OPTED_OUT");
        await this.verifyActiveClaim(params.tenantId, claimed.id, claimToken, heartbeat);
        if (shipment.customerPhoneHmac) {
          await this.repo.recordOptOut({
            tenantId: params.tenantId,
            phoneHmac: shipment.customerPhoneHmac,
            shipmentId: shipment.id,
            conversationId: claimed.id,
            source: "customer_stop",
          });
        }

        const outcomeId = deterministicUuid(
          `${params.tenantId}:${claimed.id}:opt_out:${claimed.version}`
        );
        const idempotencyKey = deterministicUuid(
          `${params.tenantId}:${claimed.id}:wb:opt_out`
        );

        const optOutReply = buildOptOutConfirmation(resolvedLang);
        const outbound = this.prepareSafeOutbound(
          optOutReply,
          resolvedLang,
          shipment.paymentMode,
          extractionUsage,
          "OPTED_OUT"
        );

        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "OPTED_OUT",
          language: resolvedLang,
          pendingAction: null,
          resolvedAt: now,
          allowOptOutConfirmation: true,
          messages: [inboundRecord, outbound],
          outcome: {
            id: outcomeId,
            outcomeType: "opt_out",
            payload: { source: "customer_stop" },
            validationStatus: "valid",
            confirmedAt: now,
          },
          events: [
            {
              eventType: "CUSTOMER_OPTED_OUT",
              source: "orchestrator",
              description: "Customer requested STOP / opt-out",
            },
          ],
        });

        // Execute TMS opt-out writeback after persisting opt-out suppression.
        await this.writebackService.execute({
          tenantId: params.tenantId,
          shipmentId: shipment.id,
          outcomeId,
          awb: shipment.awb,
          apiKey: params.apiKey,
          idempotencyKey,
          operationType: "opt_out",
          payload: {},
        });

        return this.toTurnResult(committed, [optOutReply]);
      }

      // 2c. Deterministic refund/discount demand classification cannot be
      // overridden by LLM output or caller-supplied extracted intent.
      if (detectDiscountOrRefundDemand(params.customerText)) {
        parsedIntent = { intent: "no_promise", language: resolvedLang };
      }

      // 3. Reject concurrent turn if a TMS writeback is currently in flight
      if (claimed.state === "WRITEBACK_PENDING") {
        throw new ConflictError("Writeback is already in progress for this conversation");
      }

      // 4. Handle AWAITING_CONFIRMATION state
      if (claimed.state === "AWAITING_CONFIRMATION") {
        return this.handleConfirmationTurn({
          tenantId: params.tenantId,
          claimed,
          claimToken,
          stopHeartbeat: heartbeat.stop,
          shipment,
          apiKey: params.apiKey,
          customerText: params.customerText,
          inboundRecord,
          parsedIntent,
          language: resolvedLang,
          extractionUsage,
          now,
        });
      }

      // 5. Handle intent extraction & deterministic validation
      if (!parsedIntent) {
        heartbeat.assertActive();
        const clarifyText = buildLanguageClarificationMessage();
        const outbound = this.prepareSafeOutbound(
          clarifyText,
          resolvedLang,
          shipment.paymentMode,
          extractionUsage,
          "COLLECTING_DETAILS"
        );
        assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
        const committed = await this.repo.commitTurn({
          tenantId: params.tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "COLLECTING_DETAILS",
          language: resolvedLang,
          messages: [inboundRecord, outbound],
        });
        return this.toTurnResult(committed, [clarifyText]);
      }

      return await this.handleIntentTurn({
        tenantId: params.tenantId,
        claimed,
        claimToken,
        heartbeat,
        shipment,
        apiKey: params.apiKey,
        customerText: params.customerText,
        inboundRecord,
        intent: parsedIntent,
        extractionUsage,
        now,
      });
    } catch (err) {
      await this.repo.releaseClaim(params.tenantId, claimed.id, claimToken);
      throw err;
    } finally {
      heartbeat.stop();
    }
  }

  private async handleConfirmationTurn(params: {
    tenantId: string;
    claimed: Conversation;
    claimToken: string;
    stopHeartbeat?: () => void;
    shipment: Shipment;
    apiKey: string;
    customerText: string;
    inboundRecord: NewMessageRecord;
    parsedIntent?: ExtractedIntent;
    language: SupportedLanguage;
    extractionUsage?: LlmTokenUsage;
    now: Date;
  }): Promise<TurnResult> {
    const {
      tenantId,
      claimed,
      claimToken,
      stopHeartbeat,
      shipment,
      apiKey,
      customerText,
      inboundRecord,
      parsedIntent,
      language,
      extractionUsage,
      now,
    } = params;

    const pendingParsed = PendingActionSchema.safeParse(claimed.pendingAction);
    if (!pendingParsed.success) {
      assertLegalTransition(claimed.state, "HANDED_TO_OPS");
      const esc = buildEscalationMessage(language);
      const outbound = this.prepareSafeOutbound(
        esc,
        language,
        shipment.paymentMode,
        extractionUsage,
        "HANDED_TO_OPS"
      );
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "HANDED_TO_OPS",
        pendingAction: null,
        resolvedAt: now,
        messages: [inboundRecord, outbound],
      });
      return this.toTurnResult(committed, [esc]);
    }

    const pending = pendingParsed.data;
    const confirmation = classifyConfirmationReply(customerText);

    if (confirmation === "rejected") {
      assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
      const retryPrompt = buildOpeningMessage({
        reasonCode: shipment.reasonCode,
        courierRemark: shipment.courierRemark,
        brand: shipment.brand,
        language,
      });
      const outbound = this.prepareSafeOutbound(
        retryPrompt,
        language,
        shipment.paymentMode,
        extractionUsage,
        "COLLECTING_DETAILS"
      );
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "COLLECTING_DETAILS",
        language,
        pendingAction: null,
        messages: [inboundRecord, outbound],
        events: [
          {
            eventType: "CONFIRMATION_REJECTED",
            source: "orchestrator",
            description: "Customer rejected confirmation summary; re-collecting details",
          },
        ],
      });
      return this.toTurnResult(committed, [retryPrompt]);
    }

    if (confirmation === "ambiguous") {
      if (parsedIntent?.intent === "close_politely") {
        return this.commitTerminalGuardrail({
          tenantId,
          claimed,
          claimToken,
          shipment,
          inboundRecord,
          nextState: "CLOSED_POLITELY",
          outcomeType: "close_politely",
          replyText: buildClosePolitelyMessage(language),
          language,
          extractionUsage,
          now,
        });
      }
      if (parsedIntent?.intent === "no_promise") {
        const msg = buildNoPromiseMessage(language);
        const outbound = this.prepareSafeOutbound(
          msg,
          language,
          shipment.paymentMode,
          extractionUsage,
          "COLLECTING_DETAILS"
        );
        assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
        const committed = await this.repo.commitTurn({
          tenantId,
          conversationId: claimed.id,
          claimToken,
          expectedVersion: claimed.version,
          nextState: "COLLECTING_DETAILS",
          language,
          pendingAction: null,
          messages: [inboundRecord, outbound],
        });
        return this.toTurnResult(committed, [msg]);
      }

      // Never treat ambiguous replies as confirmation: re-ask explicitly.
      assertLegalTransition(claimed.state, "AWAITING_CONFIRMATION");
      const reask = buildConfirmationPrompt(pending, language);
      const outbound = this.prepareSafeOutbound(
        reask,
        language,
        shipment.paymentMode,
        extractionUsage,
        "AWAITING_CONFIRMATION"
      );
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "AWAITING_CONFIRMATION",
        language,
        messages: [inboundRecord, outbound],
      });
      return this.toTurnResult(committed, [reask]);
    }

    // Confirmed! Transition AWAITING_CONFIRMATION -> WRITEBACK_PENDING in DB first.
    assertLegalTransition(claimed.state, "WRITEBACK_PENDING");
    const outcomeId = deterministicUuid(
      `${tenantId}:${claimed.id}:${pending.action}:${claimed.version}`
    );
    const idempotencyKey = deterministicUuid(
      `${tenantId}:${claimed.id}:wb:${outcomeId}`
    );

    stopHeartbeat?.();
    const pendingWriteCommit = await this.repo.commitTurn({
      tenantId,
      conversationId: claimed.id,
      claimToken,
      expectedVersion: claimed.version,
      nextState: "WRITEBACK_PENDING",
      language,
      messages: [inboundRecord],
      outcome: {
        id: outcomeId,
        outcomeType: pending.action,
        payload: pending,
        validationStatus: "valid",
      },
    });

    // Release DB claim during TMS I/O; re-claim afterwards and revalidate state before committing.
    const wbResult = await this.executePendingActionWriteback({
      tenantId,
      shipment,
      outcomeId,
      apiKey,
      idempotencyKey,
      pending,
    });

    let writeOutcome: "confirmed" | "failed" | "unknown" = wbResult.status;
    let resolvedExternalRef: Record<string, unknown> | null = wbResult.externalRef ?? null;
    let unknownReason = wbResult.errorCode ?? "unknown";

    if (writeOutcome === "unknown") {
      const reconciled = await this.reconcilePendingAction({
        tenantId,
        shipment,
        apiKey,
        idempotencyKey,
        pending,
      });
      if (reconciled.status === "confirmed") {
        writeOutcome = "confirmed";
        resolvedExternalRef = reconciled.externalRef ?? null;
      } else {
        unknownReason = reconciled.reason;
      }
    }

    const { conversation: reclaimed, claimToken: claimToken2 } =
      await this.repo.claimProcessing(
        tenantId,
        pendingWriteCommit.conversation.id,
        undefined,
        this.leaseMs
      );
    const heartbeat2 = this.startClaimHeartbeat(tenantId, reclaimed.id, claimToken2);

    try {
      const freshShipment = (await this.repo.getShipment(tenantId, shipment.id)) ?? shipment;
      const optedOutNow = await this.isShipmentOptedOut(tenantId, freshShipment);

      // Protect terminal / takeover / opted-out states entered while TMS writeback was in flight.
      if (!canAutomateConversation(reclaimed.state) || optedOutNow) {
        const preservedState =
          optedOutNow && canAutomateConversation(reclaimed.state)
            ? (assertLegalTransition(reclaimed.state, "OPTED_OUT"), ("OPTED_OUT" as const))
            : reclaimed.state;

        const terminalEvents: NewShipmentEventRecord[] = [
          {
            eventType: `WRITEBACK_${writeOutcome.toUpperCase()}_WHILE_TERMINAL`,
            source: "orchestrator",
            description: `Recorded TMS ${pending.action} outcome (${writeOutcome}) while conversation in ${preservedState}; outbound reply suppressed`,
            metadata: {
              action: pending.action,
              writeOutcome,
              preservedState,
              idempotencyKey,
              ...(resolvedExternalRef ? { externalRef: resolvedExternalRef } : {}),
            },
          },
        ];

        heartbeat2.assertActive();
        const suppressedCommit = await this.repo.commitTurn({
          tenantId,
          conversationId: reclaimed.id,
          claimToken: claimToken2,
          expectedVersion: reclaimed.version,
          nextState: preservedState,
          pendingAction: null,
          messages: [],
          events: terminalEvents,
        });

        this.logger?.info("Writeback completed after terminal transition; suppressed reply", {
          conversationId: suppressedCommit.conversation.id,
          preservedState,
          action: pending.action,
          writeOutcome,
        });

        return {
          conversation: suppressedCommit.conversation,
          outboundMessages: [],
          suppressed: true,
          reason: `suppressed_terminal_${preservedState}`,
        };
      }

      let finalState: ConversationState;
      let replyScenario: ReplyScenario;
      let fallbackReplyText: string;
      let paymentModeForGuard = freshShipment.paymentMode;
      let resolvedAt: Date | null = null;
      const events: NewShipmentEventRecord[] = [];

      if (writeOutcome === "confirmed") {
        assertLegalTransition(reclaimed.state, "RESOLVED");
        finalState = "RESOLVED";
        replyScenario = "writeback_confirmed";
        resolvedAt = new Date();
        if (pending.action === "prepaid") {
          paymentModeForGuard = "PREPAID_PENDING";
        }
        fallbackReplyText = buildWritebackConfirmedMessage(
          pending,
          language,
          resolvedExternalRef
        );
      } else if (writeOutcome === "failed") {
        assertLegalTransition(reclaimed.state, "COLLECTING_DETAILS");
        finalState = "COLLECTING_DETAILS";
        replyScenario = "clarify";
        fallbackReplyText = buildOpeningMessage({
          reasonCode: freshShipment.reasonCode,
          courierRemark: freshShipment.courierRemark,
          brand: freshShipment.brand,
          language,
        });
        events.push({
          eventType: "WRITEBACK_REJECTED_RECOLLECT",
          source: "orchestrator",
          description: `TMS rejected writeback (${wbResult.errorCode ?? "4xx"}); re-collecting`,
        });
      } else {
        assertLegalTransition(reclaimed.state, "HANDED_TO_OPS");
        finalState = "HANDED_TO_OPS";
        replyScenario = "escalate";
        resolvedAt = new Date();
        fallbackReplyText = buildEscalationMessage(language);
        events.push({
          eventType: "WRITEBACK_ESCALATED_UNKNOWN",
          source: "orchestrator",
          description: `Ambiguous writeback escalated (${unknownReason})`,
        });
      }

      const { text: replyText, record: outbound } =
        await this.prepareGeneratedOutbound({
          scenario: replyScenario,
          language,
          shipment: freshShipment,
          nextState: finalState,
          deterministicFallback: fallbackReplyText,
          pendingAction: pending,
          externalRef: resolvedExternalRef,
          paymentModeOverride: paymentModeForGuard,
          extractionUsage,
          addressOriginated: pending.action === "address_update",
        });

      heartbeat2.assertActive();
      const finalCommit = await this.repo.commitTurn({
        tenantId,
        conversationId: reclaimed.id,
        claimToken: claimToken2,
        expectedVersion: reclaimed.version,
        nextState: finalState,
        pendingAction: finalState === "RESOLVED" ? pending : null,
        resolvedAt,
        messages: [outbound],
        events,
      });

      this.logger?.info("Writeback turn completed", {
        conversationId: finalCommit.conversation.id,
        finalState: finalCommit.conversation.state,
        requestedState: finalState,
        outboundSuppressed: Boolean(finalCommit.outboundSuppressed),
        action: pending.action,
      });

      return this.toTurnResult(finalCommit, [replyText]);
    } catch (err) {
      await this.repo.releaseClaim(tenantId, reclaimed.id, claimToken2);
      throw err;
    } finally {
      heartbeat2.stop();
    }
  }

  private async executePendingActionWriteback(params: {
    tenantId: string;
    shipment: Shipment;
    outcomeId: string;
    apiKey: string;
    idempotencyKey: string;
    pending: PendingAction;
  }): Promise<{
    status: "confirmed" | "failed" | "unknown";
    externalRef?: Record<string, unknown> | null;
    errorCode?: string;
  }> {
    const { tenantId, shipment, outcomeId, apiKey, idempotencyKey, pending } = params;

    switch (pending.action) {
      case "reattempt": {
        const res = await this.writebackService.execute({
          tenantId,
          shipmentId: shipment.id,
          outcomeId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "reattempt",
          payload: {
            date: pending.date,
            slot: pending.slot,
            note: pending.note,
          },
        });
        return {
          status: res.status,
          externalRef: res.writeResult?.externalRef ?? null,
          errorCode: res.errorCode,
        };
      }
      case "address_update": {
        const res = await this.writebackService.execute({
          tenantId,
          shipmentId: shipment.id,
          outcomeId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "address_update",
          payload: {
            line1: pending.line1,
            landmark: pending.landmark,
            city: pending.city,
            pincode: pending.pincode,
          },
        });
        return {
          status: res.status,
          externalRef: res.writeResult?.externalRef ?? null,
          errorCode: res.errorCode,
        };
      }
      case "prepaid": {
        const res = await this.writebackService.execute({
          tenantId,
          shipmentId: shipment.id,
          outcomeId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "payment_mode",
          payload: { mode: "prepaid" },
        });
        return {
          status: res.status,
          externalRef: res.writeResult?.externalRef ?? null,
          errorCode: res.errorCode,
        };
      }
      case "rto": {
        const res = await this.writebackService.execute({
          tenantId,
          shipmentId: shipment.id,
          outcomeId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "rto",
          payload: { reason: pending.reason },
        });
        return {
          status: res.status,
          externalRef: res.writeResult?.externalRef ?? null,
          errorCode: res.errorCode,
        };
      }
    }
  }

  private async reconcilePendingAction(params: {
    tenantId: string;
    shipment: Shipment;
    apiKey: string;
    idempotencyKey: string;
    pending: PendingAction;
  }): Promise<{
    status: "confirmed" | "failed" | "unknown";
    reason: string;
    externalRef?: Record<string, unknown> | null;
  }> {
    const { tenantId, shipment, apiKey, idempotencyKey, pending } = params;

    switch (pending.action) {
      case "reattempt": {
        const res = await this.writebackService.reconcile({
          tenantId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "reattempt",
          payload: {
            date: pending.date,
            slot: pending.slot,
            note: pending.note,
          },
        });
        return { status: res.status, reason: res.reason };
      }
      case "address_update": {
        const res = await this.writebackService.reconcile({
          tenantId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "address_update",
          payload: {
            line1: pending.line1,
            landmark: pending.landmark,
            city: pending.city,
            pincode: pending.pincode,
          },
        });
        return { status: res.status, reason: res.reason };
      }
      case "prepaid": {
        const res = await this.writebackService.reconcile({
          tenantId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "payment_mode",
          payload: { mode: "prepaid" },
          requirePaymentLink: true,
        });
        const externalRef =
          res.operation.externalRef &&
          typeof res.operation.externalRef === "object" &&
          !Array.isArray(res.operation.externalRef)
            ? (res.operation.externalRef as Record<string, unknown>)
            : null;
        return { status: res.status, reason: res.reason, externalRef };
      }
      case "rto": {
        const res = await this.writebackService.reconcile({
          tenantId,
          awb: shipment.awb,
          apiKey,
          idempotencyKey,
          operationType: "rto",
          payload: { reason: pending.reason },
        });
        return { status: res.status, reason: res.reason };
      }
    }
  }

  private async handleIntentTurn(params: {
    tenantId: string;
    claimed: Conversation;
    claimToken: string;
    heartbeat?: { assertActive: () => void };
    shipment: Shipment;
    apiKey: string;
    customerText: string;
    inboundRecord: NewMessageRecord;
    intent: ExtractedIntent;
    extractionUsage?: LlmTokenUsage;
    now: Date;
  }): Promise<TurnResult> {
    const {
      tenantId,
      claimed,
      claimToken,
      heartbeat,
      shipment,
      apiKey,
      customerText,
      inboundRecord,
      extractionUsage,
      now,
    } = params;
    let intent = params.intent;
    const lang = intent.language;
    const existingAddressDraft =
      claimed.state === "COLLECTING_DETAILS"
        ? parseAddressDraft(claimed.pendingAction)
        : null;

    // If an address draft is already in progress in COLLECTING_DETAILS and the
    // customer replies with a standalone pincode correction (e.g. "Sorry, 411021 hai"),
    // merge it back into address_update so deterministic validation re-runs cleanly.
    if (
      existingAddressDraft &&
      intent.intent === "clarification"
    ) {
      const pinCandidate = extractStandalonePincodeCandidate(customerText);
      if (pinCandidate) {
        intent = {
          intent: "address_update",
          language: lang,
          pincode: pinCandidate,
        };
      }
    }

    if (intent.intent === "close_politely") {
      return this.commitTerminalGuardrail({
        tenantId,
        claimed,
        claimToken,
        shipment,
        inboundRecord,
        nextState: "CLOSED_POLITELY",
        outcomeType: "close_politely",
        replyText: buildClosePolitelyMessage(lang),
        language: lang,
        extractionUsage,
        now,
      });
    }

    if (intent.intent === "no_promise") {
      assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
      const { text: replyText, record: outbound } =
        await this.prepareGeneratedOutbound({
          scenario: "no_promise",
          language: lang,
          shipment,
          nextState: "COLLECTING_DETAILS",
          deterministicFallback: buildNoPromiseMessage(lang),
          extractionUsage,
        });
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "COLLECTING_DETAILS",
        language: lang,
        messages: [inboundRecord, outbound],
        outcome: {
          outcomeType: "no_promise",
          payload: { handled: "declined_discount_or_refund" },
          validationStatus: "valid",
          confirmedAt: now,
        },
      });
      return this.toTurnResult(committed, [replyText]);
    }

    if (intent.intent === "redirect") {
      assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
      const { text: replyText, record: outbound } =
        await this.prepareGeneratedOutbound({
          scenario: "redirect",
          language: lang,
          shipment,
          nextState: "COLLECTING_DETAILS",
          deterministicFallback: buildRedirectMessage(lang),
          extractionUsage,
        });
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "COLLECTING_DETAILS",
        language: lang,
        messages: [inboundRecord, outbound],
      });
      return this.toTurnResult(committed, [replyText]);
    }

    if (intent.intent === "clarification") {
      assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
      const fallbackClarify =
        intent.reason === "ambiguous_language"
          ? buildLanguageClarificationMessage()
          : buildOpeningMessage({
              reasonCode: shipment.reasonCode,
              courierRemark: shipment.courierRemark,
              brand: shipment.brand,
              language: lang,
            });
      const { text: replyText, record: outbound } =
        await this.prepareGeneratedOutbound({
          scenario: "clarify",
          language: lang,
          shipment,
          nextState: "COLLECTING_DETAILS",
          deterministicFallback: fallbackClarify,
          validationReason: intent.reason,
          extractionUsage,
        });
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "COLLECTING_DETAILS",
        language: lang,
        messages: [inboundRecord, outbound],
      });
      return this.toTurnResult(committed, [replyText]);
    }

    if (intent.intent === "no_reply") {
      assertLegalTransition(claimed.state, "HANDED_TO_OPS");
      const esc = buildEscalationMessage(lang);
      const outbound = this.prepareSafeOutbound(
        esc,
        lang,
        shipment.paymentMode,
        extractionUsage,
        "HANDED_TO_OPS"
      );
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "HANDED_TO_OPS",
        language: lang,
        pendingAction: null,
        resolvedAt: now,
        messages: [inboundRecord, outbound],
        outcome: {
          outcomeType: "no_reply",
          payload: { reason: "no_reply" },
          validationStatus: "completed",
          confirmedAt: now,
        },
      });
      return this.toTurnResult(committed, [esc]);
    }

    // Validate actionable intents deterministically before moving to AWAITING_CONFIRMATION
    let validation;
    let mergedAddressCandidate:
      | { line1?: string; landmark?: string; city?: string; pincode?: string }
      | null = null;
    if (intent.intent === "reattempt") {
      validation = validateReattempt(
        {
          date: intent.date,
          dayOffset: intent.dayOffset,
          slot: intent.slot,
          note: intent.note,
        },
        now
      );
    } else if (intent.intent === "address_update") {
      if (heartbeat) {
        await this.verifyActiveClaim(tenantId, claimed.id, claimToken, heartbeat);
      }
      const fallbackPinCandidate = !intent.pincode
        ? extractStandalonePincodeCandidate(customerText)
        : undefined;
      // Treat a turn supplying both line1 and pincode as a replacement address so
      // a stale landmark from an earlier rejected attempt is never silently spliced in.
      const isReplacementAddress = Boolean(intent.line1 && intent.pincode);
      mergedAddressCandidate = isReplacementAddress
        ? {
            line1: intent.line1,
            landmark: intent.landmark,
            city: intent.city ?? existingAddressDraft?.city,
            pincode: intent.pincode,
          }
        : {
            line1: intent.line1 ?? existingAddressDraft?.line1,
            landmark: intent.landmark ?? existingAddressDraft?.landmark,
            city: intent.city ?? existingAddressDraft?.city,
            pincode: intent.pincode ?? fallbackPinCandidate ?? existingAddressDraft?.pincode,
          };
      validation = await validateAddressUpdate(
        mergedAddressCandidate,
        shipment.city,
        (pincode) => this.tmsClient.checkPincode({ apiKey, pincode })
      );
    } else if (intent.intent === "prepaid") {
      validation = validatePrepaidEligibility(shipment.paymentMode);
    } else if (intent.intent === "rto") {
      validation = validateRtoEligibility({
        intent: intent.intent,
        reason: intent.reason,
      });
    } else {
      validation = validateRtoEligibility({ intent: intent.intent });
    }

    if (!validation.valid) {
      assertLegalTransition(claimed.state, "COLLECTING_DETAILS");
      const nextDraft =
        intent.intent === "address_update" && mergedAddressCandidate
          ? buildValidatedAddressDraft(mergedAddressCandidate, validation.code)
          : null;
      const { text: replyText, record: outbound } =
        await this.prepareGeneratedOutbound({
          scenario: "clarify",
          language: lang,
          shipment,
          nextState: "COLLECTING_DETAILS",
          deterministicFallback: validation.message,
          validationReason: validation.code,
          extractionUsage,
          bypassResponseGeneration: intent.intent === "address_update",
          addressOriginated: intent.intent === "address_update",
        });
      const committed = await this.repo.commitTurn({
        tenantId,
        conversationId: claimed.id,
        claimToken,
        expectedVersion: claimed.version,
        nextState: "COLLECTING_DETAILS",
        language: lang,
        pendingAction: nextDraft
          ? (nextDraft as unknown as Record<string, unknown>)
          : null,
        messages: [inboundRecord, outbound],
        events: [
          {
            eventType: "VALIDATION_FAILED_CLARIFY",
            source: "orchestrator",
            description: `Clarifying after validation failure: ${validation.code}`,
          },
        ],
      });
      return this.toTurnResult(committed, [replyText]);
    }

    // Valid! Ask explicit confirmation and persist pendingAction.
    assertLegalTransition(claimed.state, "AWAITING_CONFIRMATION");
    const { text: confirmPrompt, record: outbound } =
      await this.prepareGeneratedOutbound({
        scenario: "confirm_prompt",
        language: lang,
        shipment,
        nextState: "AWAITING_CONFIRMATION",
        deterministicFallback: buildConfirmationPrompt(validation.action, lang),
        pendingAction: validation.action,
        extractionUsage,
        bypassResponseGeneration: intent.intent === "address_update",
        addressOriginated: intent.intent === "address_update",
      });
    const committed = await this.repo.commitTurn({
      tenantId,
      conversationId: claimed.id,
      claimToken,
      expectedVersion: claimed.version,
      nextState: "AWAITING_CONFIRMATION",
      language: lang,
      pendingAction: validation.action as unknown as Record<string, unknown>,
      messages: [inboundRecord, outbound],
      events: [
        {
          eventType: "AWAITING_CONFIRMATION",
          source: "orchestrator",
          description: `Validated ${validation.action.action}; awaiting customer confirmation`,
        },
      ],
    });

    return this.toTurnResult(committed, [confirmPrompt]);
  }

  private async commitTerminalGuardrail(params: {
    tenantId: string;
    claimed: Conversation;
    claimToken: string;
    shipment: Shipment;
    inboundRecord: NewMessageRecord;
    nextState: "CLOSED_POLITELY";
    outcomeType: NewOutcomeRecord["outcomeType"];
    replyText: string;
    language: SupportedLanguage;
    extractionUsage?: LlmTokenUsage;
    now: Date;
  }): Promise<TurnResult> {
    assertLegalTransition(params.claimed.state, params.nextState);
    const outbound = this.prepareSafeOutbound(
      params.replyText,
      params.language,
      params.shipment.paymentMode,
      params.extractionUsage,
      params.nextState
    );
    const committed = await this.repo.commitTurn({
      tenantId: params.tenantId,
      conversationId: params.claimed.id,
      claimToken: params.claimToken,
      expectedVersion: params.claimed.version,
      nextState: params.nextState,
      language: params.language,
      pendingAction: null,
      resolvedAt: params.now,
      messages: [params.inboundRecord, outbound],
      outcome: {
        outcomeType: params.outcomeType,
        payload: { closedPolitely: true },
        validationStatus: "completed",
        confirmedAt: params.now,
      },
      events: [
        {
          eventType: "CONVERSATION_CLOSED_POLITELY",
          source: "orchestrator",
          description: "Closed politely without TMS writeback",
        },
      ],
    });

    return this.toTurnResult(committed, [params.replyText]);
  }
}
