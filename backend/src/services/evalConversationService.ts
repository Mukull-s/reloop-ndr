import { TERMINAL_STATES } from "../domain/stateMachine.js";
import type { ConversationRepository } from "../repositories/conversationRepository.js";
import type { EvalRepository } from "../repositories/evalRepository.js";
import type { NdrIngestionRepository } from "../repositories/ndrIngestionRepository.js";
import type { TmsClient } from "../tms/client.js";
import { TmsError } from "../tms/errors.js";
import type { TmsNdrItem, TmsShipmentResponse } from "../tms/schemas.js";
import {
  AppError,
  ConflictError,
  ExternalServiceError,
  NotFoundError,
  RateLimitError,
  UnauthorizedError,
} from "../utils/errors.js";
import { sanitizeString, type Logger } from "../utils/logger.js";
import {
  computeKeyedHmac,
  encryptPiiIfConfigured,
  normalizePhoneForHmac,
} from "../utils/pii.js";
import type { ConversationEngine } from "./conversationEngine.js";
import type { EvalApiKeyVault } from "./evalApiKeyVault.js";

const TERMINAL_TMS_STATUSES = new Set([
  "DELIVERED",
  "RTO_CONFIRMED",
  "RTO",
  "CANCELLED",
  "CLOSED",
  "REATTEMPT_SCHEDULED",
]);

function isTerminalTmsStatus(status: string | undefined | null): boolean {
  if (!status) {
    return false;
  }
  return TERMINAL_TMS_STATUSES.has(status.trim().toUpperCase());
}

function mapTmsStatus(
  itemStatus: string | undefined,
  shipmentLookup: TmsShipmentResponse
): string {
  if (shipmentLookup.status && shipmentLookup.status.trim()) {
    return shipmentLookup.status.trim();
  }
  if (!itemStatus) {
    return "NDR";
  }
  const normalized = itemStatus.trim().toUpperCase();
  return normalized === "OPEN" ? "NDR" : normalized;
}

function parseAttemptedAtOrDefault(raw: string): Date {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError("TMS returned an invalid NDR timestamp", 502, "TMS_INVALID_RESPONSE");
  }
  return parsed;
}

function mapTmsErrorToAppError(err: TmsError): {
  appError: AppError;
  retryAfterSeconds?: number;
} {
  if (err.kind === "auth") {
    return {
      appError: new UnauthorizedError("Invalid or unauthorized TMS API key"),
    };
  }
  if (err.kind === "not_found") {
    return {
      appError: new NotFoundError("Shipment or NDR not found in TMS"),
    };
  }
  if (err.kind === "rate_limit") {
    return {
      appError: new RateLimitError("TMS rate limit exceeded; please retry shortly"),
      retryAfterSeconds: err.retryAfterSeconds,
    };
  }
  if (err.kind === "timeout") {
    return {
      appError: new ExternalServiceError("TMS request timed out", 504),
    };
  }
  if (err.kind === "validation") {
    return {
      appError: new AppError("TMS rejected the request", 422, "TMS_VALIDATION_ERROR"),
    };
  }
  return {
    appError: new ExternalServiceError("TMS upstream service error", 502),
  };
}

function isNdrIneligibleForEval(
  ndr: TmsNdrItem,
  shipment: TmsShipmentResponse
): { ineligible: true; code: string; message: string } | { ineligible: false } {
  if (ndr.opted_out || shipment.opted_out) {
    return {
      ineligible: true,
      code: "CUSTOMER_OPTED_OUT",
      message: "Customer has opted out of automated delivery messages",
    };
  }
  if (ndr.status && ndr.status.trim().toLowerCase() === "closed") {
    return {
      ineligible: true,
      code: "SHIPMENT_NOT_ELIGIBLE",
      message: "NDR is already closed in TMS",
    };
  }
  if (isTerminalTmsStatus(shipment.status)) {
    return {
      ineligible: true,
      code: "SHIPMENT_NOT_ELIGIBLE",
      message: `Shipment status ${shipment.status} is not eligible for NDR outreach`,
    };
  }
  if (shipment.next_attempt !== null) {
    return {
      ineligible: true,
      code: "SHIPMENT_NOT_ELIGIBLE",
      message: "Shipment already has a scheduled reattempt in TMS",
    };
  }
  return { ineligible: false };
}

export class EvalHttpError extends AppError {
  public readonly retryAfterSeconds?: number;

  constructor(base: AppError, retryAfterSeconds?: number) {
    super(base.message, base.statusCode, base.code, base.details);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface EvalConversationServiceDeps {
  evalRepo: EvalRepository;
  ingestionRepo: NdrIngestionRepository;
  conversationRepo: ConversationRepository;
  conversationEngine: ConversationEngine;
  tmsClient: TmsClient;
  keyVault: EvalApiKeyVault;
  piiEncryptionKey?: string;
  piiHmacKey?: string;
  fallbackOpsApiKey?: string;
  logger?: Logger;
  now?: () => Date;
}

export interface EvalStartResult {
  conversationId: string;
  messages: Array<{ text: string }>;
  reusedExisting: boolean;
}

export interface EvalMessageResult {
  messages: Array<{ text: string }>;
  deduplicated: boolean;
}

export class EvalConversationService {
  private readonly evalRepo: EvalRepository;
  private readonly ingestionRepo: NdrIngestionRepository;
  private readonly conversationRepo: ConversationRepository;
  private readonly conversationEngine: ConversationEngine;
  private readonly tmsClient: TmsClient;
  private readonly keyVault: EvalApiKeyVault;
  private readonly piiEncryptionKey?: string;
  private readonly piiHmacKey?: string;
  private readonly fallbackOpsApiKey?: string;
  private readonly logger?: Logger;
  private readonly nowFn: () => Date;

  constructor(deps: EvalConversationServiceDeps) {
    this.evalRepo = deps.evalRepo;
    this.ingestionRepo = deps.ingestionRepo;
    this.conversationRepo = deps.conversationRepo;
    this.conversationEngine = deps.conversationEngine;
    this.tmsClient = deps.tmsClient;
    this.keyVault = deps.keyVault;
    this.piiEncryptionKey = deps.piiEncryptionKey;
    this.piiHmacKey = deps.piiHmacKey;
    this.fallbackOpsApiKey = deps.fallbackOpsApiKey;
    this.logger = deps.logger;
    this.nowFn = deps.now ?? (() => new Date());
  }

  private async startOrAwaitConversation(params: {
    tenantId: string;
    shipmentId: string;
  }) {
    const maxAttempts = 25;
    const delayMs = 30;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const turn = await this.conversationEngine.startConversation(params);
        if (
          turn.suppressed &&
          turn.reason === "active_conversation_exists" &&
          turn.conversation.state === "NDR_RECEIVED" &&
          attempt < maxAttempts - 1
        ) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        return turn;
      } catch (err) {
        if (!(err instanceof ConflictError) || attempt >= maxAttempts - 1) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const active = await this.conversationRepo.findActiveByShipment(
          params.tenantId,
          params.shipmentId
        );
        if (active && active.state !== "NDR_RECEIVED") {
          return {
            conversation: active,
            outboundMessages: [] as string[],
            suppressed: true,
            reason: "active_conversation_exists",
          };
        }
      }
    }
    throw new ConflictError(
      "Conversation initialization is already in progress; please retry"
    );
  }

  public async startEvalConversation(params: {
    awb: string;
    tmsApiKey: string;
    requestId?: string;
  }): Promise<EvalStartResult> {
    const awb = params.awb.trim();
    const apiKey = params.tmsApiKey.trim();

    // 1. Authenticate against Dellivery TMS before creating any tenant record.
    let ndr: TmsNdrItem | null;
    let tmsShipment: TmsShipmentResponse;
    try {
      ndr = await this.tmsClient.getNdrByAwb({ apiKey, awb });
      tmsShipment = await this.tmsClient.getShipment({ apiKey, awb });
    } catch (err) {
      if (err instanceof TmsError) {
        const mapped = mapTmsErrorToAppError(err);
        throw new EvalHttpError(mapped.appError, mapped.retryAfterSeconds);
      }
      throw err;
    }

    if (!ndr) {
      throw new NotFoundError("No NDR record found for the specified AWB");
    }

    const eligibility = isNdrIneligibleForEval(ndr, tmsShipment);
    if (eligibility.ineligible) {
      throw new AppError(eligibility.message, 409, eligibility.code);
    }

    const brand = ndr.brand?.trim() || tmsShipment.brand?.trim() || "";
    const paymentMode =
      ndr.payment_mode?.trim() || tmsShipment.payment_mode?.trim() || "";
    const city =
      ndr.address?.city?.trim() || tmsShipment.address?.city?.trim() || "";
    const pincode =
      ndr.address?.pincode?.trim() || tmsShipment.address?.pincode?.trim() || "";
    if (!brand || !paymentMode || !city || !pincode) {
      throw new AppError(
        "TMS returned incomplete shipment metadata for NDR conversation",
        422,
        "INCOMPLETE_SHIPMENT_METADATA"
      );
    }

    // 2. Resolve or create tenant using keyed HMAC of the API key only.
    const apiKeyHmac = computeKeyedHmac(apiKey, this.piiHmacKey);
    const tenant = await this.ingestionRepo.ensureTenant({
      name: "Eval Tenant",
      apiKeyHmac,
      source: "eval",
    });

    const normalizedPhone = normalizePhoneForHmac(ndr.customer?.phone);
    const customerPhoneHmac = normalizedPhone
      ? computeKeyedHmac(normalizedPhone, this.piiHmacKey)
      : null;
    const customerPhoneEnc = normalizedPhone
      ? encryptPiiIfConfigured(normalizedPhone, this.piiEncryptionKey)
      : null;
    const rawAddressLine =
      ndr.address?.line1?.trim() || tmsShipment.address?.line1?.trim() || "";
    const addressEnc = rawAddressLine
      ? encryptPiiIfConfigured(rawAddressLine, this.piiEncryptionKey)
      : null;

    const ingestResult = await this.ingestionRepo.ingestNdrRecord({
      tenantId: tenant.id,
      ndrId: ndr.ndr_id,
      awb: ndr.awb,
      brand,
      reasonCode: ndr.reason_code,
      courierRemark: ndr.courier_remark ?? null,
      attemptNo: ndr.attempt_no,
      attemptedAt: parseAttemptedAtOrDefault(ndr.attempted_at),
      paymentMode,
      codAmount: Math.trunc(ndr.cod_amount ?? tmsShipment.cod_amount ?? 0),
      tmsStatus: mapTmsStatus(ndr.status, tmsShipment),
      customerName: ndr.customer?.name?.trim() || null,
      customerPhoneEnc,
      customerPhoneHmac,
      addressEnc,
      city,
      pincode,
      preferredLanguage: ndr.customer?.preferred_language ?? null,
      optedOut: Boolean(ndr.opted_out || tmsShipment.opted_out),
    });

    if (ingestResult.eligibleForConversation) {
      const turn = await this.startOrAwaitConversation({
        tenantId: tenant.id,
        shipmentId: ingestResult.shipment.id,
      });

      if (turn.suppressed) {
        if (
          turn.reason === "active_conversation_exists" &&
          turn.conversation.state !== "NDR_RECEIVED"
        ) {
          const initial = await this.evalRepo.listInitialBotMessages(
            tenant.id,
            turn.conversation.id
          );
          this.keyVault.set(turn.conversation.id, tenant.id, apiKey);
          return {
            conversationId: turn.conversation.id,
            messages: initial.map((text) => ({ text })),
            reusedExisting: true,
          };
        }
        throw new AppError(
          "Shipment is not eligible for outbound NDR contact",
          409,
          turn.reason === "opted_out"
            ? "CUSTOMER_OPTED_OUT"
            : "SHIPMENT_NOT_ELIGIBLE"
        );
      }

      this.keyVault.set(turn.conversation.id, tenant.id, apiKey);
      this.logger?.info("Eval conversation started", {
        requestId: params.requestId,
        tenantId: tenant.id,
        conversationId: turn.conversation.id,
        awb: ndr.awb,
        reasonCode: ndr.reason_code,
      });

      return {
        conversationId: turn.conversation.id,
        messages: turn.outboundMessages.map((text) => ({ text })),
        reusedExisting: false,
      };
    }

    // Handle idempotent duplicate starts and ineligible states.
    const activeConv = await this.conversationRepo.findActiveByShipment(
      tenant.id,
      ingestResult.shipment.id
    );
    if (activeConv) {
      if (activeConv.state === "NDR_RECEIVED") {
        const turn = await this.startOrAwaitConversation({
          tenantId: tenant.id,
          shipmentId: ingestResult.shipment.id,
        });
        if (turn.suppressed && turn.reason === "opted_out") {
          throw new AppError(
            "Customer has opted out of automated delivery messages",
            409,
            "CUSTOMER_OPTED_OUT"
          );
        }
        this.keyVault.set(turn.conversation.id, tenant.id, apiKey);
        const texts =
          turn.outboundMessages.length > 0
            ? turn.outboundMessages
            : await this.evalRepo.listInitialBotMessages(
                tenant.id,
                turn.conversation.id
              );
        return {
          conversationId: turn.conversation.id,
          messages: texts.map((text) => ({ text })),
          reusedExisting: turn.suppressed,
        };
      }

      const initial = await this.evalRepo.listInitialBotMessages(
        tenant.id,
        activeConv.id
      );
      this.keyVault.set(activeConv.id, tenant.id, apiKey);
      this.logger?.info("Eval conversation duplicate request served idempotently", {
        requestId: params.requestId,
        tenantId: tenant.id,
        conversationId: activeConv.id,
        awb: ndr.awb,
      });
      return {
        conversationId: activeConv.id,
        messages: initial.map((text) => ({ text })),
        reusedExisting: true,
      };
    }

    const attemptConv = this.conversationRepo.findConversationByNdrAttempt
      ? await this.conversationRepo.findConversationByNdrAttempt(
          tenant.id,
          ingestResult.shipment.id,
          ndr.ndr_id,
          ndr.attempt_no
        )
      : null;
    if (attemptConv && attemptConv.state === "NDR_RECEIVED") {
      const turn = await this.startOrAwaitConversation({
        tenantId: tenant.id,
        shipmentId: ingestResult.shipment.id,
      });
      if (turn.suppressed) {
        throw new AppError(
          "Customer is not eligible for outbound NDR contact",
          409,
          turn.reason === "opted_out"
            ? "CUSTOMER_OPTED_OUT"
            : "SHIPMENT_NOT_ELIGIBLE"
        );
      }
      this.keyVault.set(turn.conversation.id, tenant.id, apiKey);
      return {
        conversationId: turn.conversation.id,
        messages: turn.outboundMessages.map((text) => ({ text })),
        reusedExisting: false,
      };
    }
    if (attemptConv && TERMINAL_STATES.includes(attemptConv.state)) {
      throw new AppError(
        attemptConv.state === "OPTED_OUT"
          ? "Customer has opted out of automated delivery messages"
          : `Conversation for this NDR attempt is already finalized (${attemptConv.state})`,
        409,
        attemptConv.state === "OPTED_OUT"
          ? "CUSTOMER_OPTED_OUT"
          : "CONVERSATION_ALREADY_FINALIZED"
      );
    }

    const skipReason = ingestResult.skipReason ?? "shipment_not_eligible";
    if (skipReason === "pending_conversation_in_progress") {
      const turn = await this.startOrAwaitConversation({
        tenantId: tenant.id,
        shipmentId: ingestResult.shipment.id,
      });
      if (turn.suppressed && turn.reason === "opted_out") {
        throw new AppError(
          "Customer has opted out of automated delivery messages",
          409,
          "CUSTOMER_OPTED_OUT"
        );
      }
      if (
        turn.suppressed &&
        turn.reason !== "active_conversation_exists"
      ) {
        throw new AppError(
          "Shipment is not eligible for outbound NDR contact",
          409,
          "SHIPMENT_NOT_ELIGIBLE"
        );
      }
      const texts =
        turn.outboundMessages.length > 0
          ? turn.outboundMessages
          : await this.evalRepo.listInitialBotMessages(
              tenant.id,
              turn.conversation.id
            );
      this.keyVault.set(turn.conversation.id, tenant.id, apiKey);
      return {
        conversationId: turn.conversation.id,
        messages: texts.map((text) => ({ text })),
        reusedExisting: Boolean(turn.suppressed),
      };
    }
    if (
      skipReason === "opted_out" ||
      skipReason === "terminal_conversation_OPTED_OUT"
    ) {
      throw new AppError(
        "Customer has opted out of automated delivery messages",
        409,
        "CUSTOMER_OPTED_OUT"
      );
    }
    throw new ConflictError("Shipment is not eligible for a new NDR conversation");
  }

  public async sendEvalMessage(params: {
    conversationId: string;
    text: string;
    inboundMessageId?: string;
    requestId?: string;
  }): Promise<EvalMessageResult> {
    const owner = await this.evalRepo.findConversationOwner(params.conversationId);
    if (!owner) {
      throw new NotFoundError("Conversation not found");
    }

    const tenant = await this.evalRepo.findTenantById(owner.tenantId);
    if (!tenant) {
      throw new NotFoundError("Conversation tenant not found");
    }

    let apiKey: string | null = null;
    const vaultEntry = this.keyVault.get(params.conversationId);
    if (vaultEntry) {
      if (vaultEntry.tenantId !== owner.tenantId) {
        this.logger?.error("Eval API key vault tenant mismatch detected", {
          requestId: params.requestId,
          conversationId: params.conversationId,
        });
        throw new UnauthorizedError("Conversation credentials do not match tenant");
      }
      if (computeKeyedHmac(vaultEntry.apiKey, this.piiHmacKey) !== tenant.apiKeyHmac) {
        this.keyVault.delete(params.conversationId);
        throw new UnauthorizedError("Conversation credentials do not match tenant");
      }
      apiKey = vaultEntry.apiKey;
    } else if (
      this.fallbackOpsApiKey &&
      computeKeyedHmac(this.fallbackOpsApiKey, this.piiHmacKey) === tenant.apiKeyHmac
    ) {
      apiKey = this.fallbackOpsApiKey;
    }

    if (!apiKey) {
      throw new UnauthorizedError(
        "Evaluation session TMS credentials expired or unavailable; start a new conversation"
      );
    }

    const sanitizedText = sanitizeString(params.text);
    if (params.inboundMessageId) {
      const existingInbound = await this.evalRepo.findInboundByMessageId(
        owner.tenantId,
        owner.id,
        params.inboundMessageId
      );
      if (existingInbound) {
        if (existingInbound.redactedText !== sanitizedText) {
          throw new ConflictError(
            "Idempotency-Key reused with a different message text"
          );
        }
        const replayed = await this.evalRepo.listRepliesForInboundMessageId(
          owner.tenantId,
          owner.id,
          params.inboundMessageId
        );
        this.logger?.info("Eval message duplicate request served idempotently", {
          requestId: params.requestId,
          tenantId: owner.tenantId,
          conversationId: owner.id,
          state: owner.state,
        });
        return {
          messages: replayed.map((text) => ({ text })),
          deduplicated: true,
        };
      }
    }

    let turn;
    try {
      turn = await this.conversationEngine.processCustomerTurn({
        tenantId: owner.tenantId,
        conversationId: owner.id,
        apiKey,
        customerText: params.text,
        inboundMessageId: params.inboundMessageId,
        now: this.nowFn(),
      });
    } catch (err) {
      if (err instanceof TmsError) {
        const mapped = mapTmsErrorToAppError(err);
        throw new EvalHttpError(mapped.appError, mapped.retryAfterSeconds);
      }
      throw err;
    }

    if (turn.deduplicated && params.inboundMessageId) {
      const existingInbound = await this.evalRepo.findInboundByMessageId(
        owner.tenantId,
        owner.id,
        params.inboundMessageId
      );
      if (existingInbound && existingInbound.redactedText !== sanitizedText) {
        throw new ConflictError(
          "Idempotency-Key reused with a different message text"
        );
      }
      const replayed = await this.evalRepo.listRepliesForInboundMessageId(
        owner.tenantId,
        owner.id,
        params.inboundMessageId
      );
      this.logger?.info("Eval message duplicate request served idempotently", {
        requestId: params.requestId,
        tenantId: owner.tenantId,
        conversationId: owner.id,
        state: turn.conversation.state,
      });
      return {
        messages: replayed.map((text) => ({ text })),
        deduplicated: true,
      };
    }

    this.logger?.info("Eval message processed", {
      requestId: params.requestId,
      tenantId: owner.tenantId,
      conversationId: owner.id,
      state: turn.conversation.state,
      outboundCount: turn.outboundMessages.length,
      suppressed: Boolean(turn.suppressed),
    });

    return {
      messages: turn.outboundMessages.map((text) => ({ text })),
      deduplicated: false,
    };
  }
}
