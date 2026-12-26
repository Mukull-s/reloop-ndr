import type { ConversationState } from "@prisma/client";
import type {
  OpsRepository,
  OpsSafeShipmentRow,
  OpsShipmentListQuery,
} from "../repositories/opsRepository.js";
import type { ConversationEngine } from "./conversationEngine.js";
import { NotFoundError } from "../utils/errors.js";

const RECOVERY_WRITEBACK_TYPES = new Set([
  "reattempt",
  "address_update",
  "payment_mode",
]);

const ACTIVE_STATES = new Set<ConversationState>([
  "NDR_RECEIVED",
  "CONTACTED",
  "WAITING_CUSTOMER",
  "REMINDER_SENT",
  "COLLECTING_DETAILS",
  "AWAITING_CONFIRMATION",
  "WRITEBACK_PENDING",
]);

const ESCALATED_STATES = new Set<ConversationState>([
  "HUMAN_TAKEOVER",
  "HANDED_TO_OPS",
]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return round2(sorted[mid]!);
  }
  return round2((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function scrubRemark(remark: string | null): string | null {
  if (!remark) return null;
  return remark
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(
      /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9]\d{9}(?!\d)/g,
      "[phone]"
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
}

function sanitizePendingAction(
  raw: unknown
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const action = typeof rec.action === "string" ? rec.action : null;
  if (!action) return null;

  if (action === "address_update") {
    return {
      action,
      city: typeof rec.city === "string" ? rec.city : null,
      pincode: typeof rec.pincode === "string" ? rec.pincode : null,
      addressRedacted: true,
    };
  }
  if (action === "reattempt") {
    return {
      action,
      date: typeof rec.date === "string" ? rec.date : null,
      slot: typeof rec.slot === "string" ? rec.slot : null,
    };
  }
  if (action === "prepaid") {
    return {
      action,
      mode: typeof rec.mode === "string" ? rec.mode : "prepaid",
    };
  }
  if (action === "rto") {
    return {
      action,
      reason: typeof rec.reason === "string" ? scrubRemark(rec.reason) : null,
    };
  }
  return { action };
}

function sanitizeOutcomePayload(
  outcomeType: string,
  raw: unknown
): Record<string, unknown> {
  if (outcomeType === "address_update") {
    const rec =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    return {
      action: "address_update",
      city: typeof rec.city === "string" ? rec.city : null,
      pincode: typeof rec.pincode === "string" ? rec.pincode : null,
      addressRedacted: true,
    };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return sanitizePendingAction(raw) ?? { type: outcomeType };
  }
  return { type: outcomeType };
}

function sanitizeExternalRef(
  raw: unknown
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of ["status", "payment_mode", "payment_link", "next_attempt", "opted_out"]) {
    if (key in rec && rec[key] !== undefined) {
      safe[key] = rec[key];
    }
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

const SAFE_EVENT_METADATA_KEYS = new Set([
  "action",
  "writeOutcome",
  "preservedState",
  "operationId",
  "errorCode",
  "reason",
  "operatorId",
  "ndrId",
  "attemptNo",
]);

function sanitizeEventMetadata(
  raw: unknown
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (SAFE_EVENT_METADATA_KEYS.has(k)) {
      safe[k] = v;
    }
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

function deriveResolutionStatus(row: OpsSafeShipmentRow): string {
  const conv = row.conversations[0];
  const wb = row.writebackOperations[0];
  if (row.optedOut || conv?.state === "OPTED_OUT") {
    return "opted_out";
  }
  if (conv && ESCALATED_STATES.has(conv.state)) {
    return "escalated";
  }
  if (wb?.status === "unknown") {
    return "writeback_unknown";
  }
  if (wb?.status === "failed") {
    return "writeback_failed";
  }
  if (wb?.status === "confirmed" && RECOVERY_WRITEBACK_TYPES.has(wb.operationType)) {
    return "rescued";
  }
  if (conv?.state === "RESOLVED" && wb?.operationType === "rto" && wb.status === "confirmed") {
    return "rto_confirmed";
  }
  if (conv?.state === "RESOLVED") {
    return "resolved";
  }
  if (conv?.state === "CLOSED_POLITELY") {
    return "closed_politely";
  }
  return "pending";
}

export interface OpsMetricsResponse {
  totalNdrShipments: number;
  contactedConversations: number;
  contactedShipments: number;
  resolvedConversations: number;
  confirmedRescuedShipments: number;
  rescueRatePct: number | null;
  avgResolutionMinutes: number | null;
  medianResolutionMinutes: number | null;
  avgTimeFromNdrIngestionMinutes: number | null;
  medianTimeFromNdrIngestionMinutes: number | null;
  rtoConfirmedShipments: number;
  rtoRatePct: number | null;
  reattemptScheduledShipments: number;
  deliveredAfterReattemptShipments: number;
  reattemptSuccessPct: number | null;
  pendingCases: number;
  escalatedCases: number;
  aiCost: {
    isEstimated: true;
    totalTokensIn: number;
    totalTokensOut: number;
    pricedMessageCount: number;
    unpricedMessageCount: number;
    totalEstimatedCostInr: number | null;
    avgEstimatedCostPerConversationInr: number | null;
    estimatedCostPerRescuedShipmentInr: number | null;
    note: string;
  };
  savings: {
    rtoCostAssumedRangeInr: [number, number];
    grossAvoidedRtoLowInr: number;
    grossAvoidedRtoHighInr: number;
    netSavingsLowInr: number | null;
    netSavingsHighInr: number | null;
    note: string;
  };
  breakdown: {
    humanTakeover: number;
    handedToOps: number;
    optedOut: number;
    closedPolitely: number;
    awaitingConfirmation: number;
    writebacksConfirmed: number;
    writebacksUnknown: number;
    writebacksFailed: number;
    writebacksPending: number;
  };
  definitions: {
    contacted: string;
    rescued: string;
    rescueRate: string;
    resolutionTime: string;
    timeFromNdrIngestion: string;
    rtoRate: string;
    reattemptSuccess: string;
    aiCost: string;
    savings: string;
    pending: string;
    escalated: string;
  };
}

export class OpsService {
  private readonly opsRepo: OpsRepository;
  private readonly conversationEngine: Pick<
    ConversationEngine,
    "initiateHumanTakeover"
  >;

  constructor(deps: {
    opsRepo: OpsRepository;
    conversationEngine: Pick<ConversationEngine, "initiateHumanTakeover">;
  }) {
    this.opsRepo = deps.opsRepo;
    this.conversationEngine = deps.conversationEngine;
  }

  public async getMetrics(tenantId: string): Promise<OpsMetricsResponse> {
    const raw = await this.opsRepo.getMetricsRawData(tenantId);

    const contactedConvs = raw.conversations.filter(
      (c) => c.state !== "NDR_RECEIVED"
    );
    const contactedShipmentIds = new Set(contactedConvs.map((c) => c.shipmentId));

    const resolvedConvs = raw.conversations.filter((c) => c.state === "RESOLVED");

    const rescuedShipmentIds = new Set<string>();
    const rtoConfirmedShipmentIds = new Set<string>();
    const reattemptScheduledShipmentIds = new Set<string>();
    let writebacksConfirmed = 0;
    let writebacksUnknown = 0;
    let writebacksFailed = 0;
    let writebacksPending = 0;

    for (const wb of raw.writebacks) {
      if (wb.status === "confirmed") {
        writebacksConfirmed += 1;
        if (RECOVERY_WRITEBACK_TYPES.has(wb.operationType)) {
          rescuedShipmentIds.add(wb.shipmentId);
        }
        if (wb.operationType === "rto") {
          rtoConfirmedShipmentIds.add(wb.shipmentId);
        }
        if (wb.operationType === "reattempt") {
          reattemptScheduledShipmentIds.add(wb.shipmentId);
        }
      } else if (wb.status === "unknown") {
        writebacksUnknown += 1;
      } else if (wb.status === "failed") {
        writebacksFailed += 1;
      } else if (wb.status === "pending") {
        writebacksPending += 1;
      }
    }

    const shipmentById = new Map(
      (raw.shipments ?? []).map((s) => [s.id, s])
    );

    // Never count REATTEMPT_SCHEDULED as a completed successful delivery.
    let deliveredAfterReattemptShipments = 0;
    let completedReattemptShipments = 0;
    for (const shipmentId of reattemptScheduledShipmentIds) {
      const s = shipmentById.get(shipmentId);
      const status = s?.tmsStatus?.trim().toUpperCase() ?? "";
      if (status === "DELIVERED") {
        deliveredAfterReattemptShipments += 1;
        completedReattemptShipments += 1;
      } else if (
        status === "RTO_CONFIRMED" ||
        status === "RTO_DELIVERED" ||
        status === "FAILED_FINAL" ||
        status === "DELIVERY_FAILED_FINAL"
      ) {
        completedReattemptShipments += 1;
      }
    }

    const reattemptSuccessPct =
      completedReattemptShipments > 0
        ? round2(
            (deliveredAfterReattemptShipments / completedReattemptShipments) * 100
          )
        : null;

    const rtoConfirmedShipments = rtoConfirmedShipmentIds.size;
    const rtoRatePct =
      raw.totalNdrShipments > 0
        ? round2((rtoConfirmedShipments / raw.totalNdrShipments) * 100)
        : null;

    const contactedShipments = contactedShipmentIds.size;
    const confirmedRescuedShipments = rescuedShipmentIds.size;
    const rescueRatePct =
      contactedShipments > 0
        ? round2((confirmedRescuedShipments / contactedShipments) * 100)
        : null;

    const resolutionMinutes: number[] = [];
    const ingestionResolutionMinutes: number[] = [];
    for (const conv of resolvedConvs) {
      if (conv.resolvedAt) {
        const deltaMs = conv.resolvedAt.getTime() - conv.startedAt.getTime();
        if (deltaMs >= 0) {
          resolutionMinutes.push(deltaMs / 60_000);
        }
        const shipment = shipmentById.get(conv.shipmentId);
        if (shipment) {
          const fromIngestMs =
            conv.resolvedAt.getTime() - shipment.createdAt.getTime();
          if (fromIngestMs >= 0) {
            ingestionResolutionMinutes.push(fromIngestMs / 60_000);
          }
        }
      }
    }
    const avgResolutionMinutes =
      resolutionMinutes.length > 0
        ? round2(
            resolutionMinutes.reduce((sum, v) => sum + v, 0) /
              resolutionMinutes.length
          )
        : null;
    const medianResolutionMinutes = computeMedian(resolutionMinutes);
    const avgTimeFromNdrIngestionMinutes =
      ingestionResolutionMinutes.length > 0
        ? round2(
            ingestionResolutionMinutes.reduce((sum, v) => sum + v, 0) /
              ingestionResolutionMinutes.length
          )
        : null;
    const medianTimeFromNdrIngestionMinutes = computeMedian(
      ingestionResolutionMinutes
    );

    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let pricedMessageCount = 0;
    let unpricedMessageCount = 0;
    let totalCostInrSum = 0;
    const pricedConversationIds = new Set<string>();

    for (const msg of raw.messages ?? []) {
      totalTokensIn += msg.llmTokensIn ?? 0;
      totalTokensOut += msg.llmTokensOut ?? 0;
      if (msg.llmCostInr !== null && msg.llmCostInr !== undefined) {
        totalCostInrSum += Number(msg.llmCostInr);
        pricedMessageCount += 1;
        pricedConversationIds.add(msg.conversationId);
      } else if ((msg.llmTokensIn ?? 0) > 0 || (msg.llmTokensOut ?? 0) > 0) {
        unpricedMessageCount += 1;
      }
    }

    const totalEstimatedCostInr =
      pricedMessageCount > 0 ? round2(totalCostInrSum) : null;
    const avgEstimatedCostPerConversationInr =
      totalEstimatedCostInr !== null && pricedConversationIds.size > 0
        ? round2(totalCostInrSum / pricedConversationIds.size)
        : null;
    const estimatedCostPerRescuedShipmentInr =
      totalEstimatedCostInr !== null && confirmedRescuedShipments > 0
        ? round2(totalCostInrSum / confirmedRescuedShipments)
        : null;

    const grossAvoidedRtoLowInr = confirmedRescuedShipments * 150;
    const grossAvoidedRtoHighInr = confirmedRescuedShipments * 200;
    const netSavingsLowInr =
      totalEstimatedCostInr !== null
        ? round2(grossAvoidedRtoLowInr - totalEstimatedCostInr)
        : null;
    const netSavingsHighInr =
      totalEstimatedCostInr !== null
        ? round2(grossAvoidedRtoHighInr - totalEstimatedCostInr)
        : null;

    const pendingCases = raw.conversations.filter((c) =>
      ACTIVE_STATES.has(c.state)
    ).length;
    const humanTakeover = raw.conversations.filter(
      (c) => c.state === "HUMAN_TAKEOVER"
    ).length;
    const handedToOps = raw.conversations.filter(
      (c) => c.state === "HANDED_TO_OPS"
    ).length;
    const optedOut = raw.conversations.filter(
      (c) => c.state === "OPTED_OUT"
    ).length;
    const closedPolitely = raw.conversations.filter(
      (c) => c.state === "CLOSED_POLITELY"
    ).length;
    const awaitingConfirmation = raw.conversations.filter(
      (c) => c.state === "AWAITING_CONFIRMATION"
    ).length;

    return {
      totalNdrShipments: raw.totalNdrShipments,
      contactedConversations: contactedConvs.length,
      contactedShipments,
      resolvedConversations: resolvedConvs.length,
      confirmedRescuedShipments,
      rescueRatePct,
      avgResolutionMinutes,
      medianResolutionMinutes,
      avgTimeFromNdrIngestionMinutes,
      medianTimeFromNdrIngestionMinutes,
      rtoConfirmedShipments,
      rtoRatePct,
      reattemptScheduledShipments: reattemptScheduledShipmentIds.size,
      deliveredAfterReattemptShipments,
      reattemptSuccessPct,
      pendingCases,
      escalatedCases: humanTakeover + handedToOps,
      aiCost: {
        isEstimated: true,
        totalTokensIn,
        totalTokensOut,
        pricedMessageCount,
        unpricedMessageCount,
        totalEstimatedCostInr,
        avgEstimatedCostPerConversationInr,
        estimatedCostPerRescuedShipmentInr,
        note: "Estimated from successful 2xx token usage and verified model pricing (not billed invoice). Null when pricing or token records are unavailable.",
      },
      savings: {
        rtoCostAssumedRangeInr: [150, 200],
        grossAvoidedRtoLowInr,
        grossAvoidedRtoHighInr,
        netSavingsLowInr,
        netSavingsHighInr,
        note: "Uses challenge-stated INR 150-200 RTO cost range per confirmed rescued shipment. Net savings subtracts estimated AI cost only (infra/ops excluded).",
      },
      breakdown: {
        humanTakeover,
        handedToOps,
        optedOut,
        closedPolitely,
        awaitingConfirmation,
        writebacksConfirmed,
        writebacksUnknown,
        writebacksFailed,
        writebacksPending,
      },
      definitions: {
        contacted:
          "Conversations where outbound contact was initiated (state != NDR_RECEIVED).",
        rescued:
          "Distinct shipments with at least one confirmed recovery writeback (reattempt, address_update, or payment_mode). Excludes RTO, opt-out, failed, pending, and unknown writebacks.",
        rescueRate:
          "confirmedRescuedShipments / contactedShipments × 100 (null when contactedShipments is 0).",
        resolutionTime:
          "Minutes from conversation startedAt to resolvedAt across RESOLVED conversations.",
        timeFromNdrIngestion:
          "Minutes from shipment NDR ingestion (createdAt) to conversation resolvedAt across RESOLVED conversations.",
        rtoRate:
          "rtoConfirmedShipments / totalNdrShipments × 100 (null when totalNdrShipments is 0).",
        reattemptSuccess:
          "Delivered shipments after confirmed reattempt / completed reattempt outcomes (DELIVERED or final RTO/failure) × 100. Scheduled reattempts are never counted as delivered; null when no final outcomes exist.",
        aiCost:
          "Estimated INR cost from verified model token pricing applied to persisted successful-call tokens (retries excluded; not invoice billing).",
        savings:
          "Gross avoided RTO = confirmedRescuedShipments × INR 150-200; net savings subtracts estimated AI cost only when priced token data exists.",
        pending:
          "Conversations in active non-terminal states (NDR_RECEIVED through WRITEBACK_PENDING).",
        escalated:
          "Conversations in HUMAN_TAKEOVER or HANDED_TO_OPS.",
      },
    };
  }

  public async listShipments(query: OpsShipmentListQuery) {
    const { rows, total } = await this.opsRepo.listShipments(query);
    const items = rows.map((row) => {
      const conv = row.conversations[0] ?? null;
      const wb = row.writebackOperations[0] ?? null;
      const activityCandidates = [row.updatedAt.getTime()];
      if (conv) activityCandidates.push(conv.updatedAt.getTime());
      if (wb) activityCandidates.push(wb.updatedAt.getTime());

      return {
        id: row.id,
        awb: row.awb,
        ndrId: row.ndrId,
        brand: row.brand,
        reasonCode: row.reasonCode,
        courierRemark: scrubRemark(row.courierRemark),
        attemptNo: row.attemptNo,
        attemptedAt: row.attemptedAt.toISOString(),
        paymentMode: row.paymentMode,
        codAmount: row.codAmount,
        tmsStatus: row.tmsStatus,
        city: row.city,
        pincode: row.pincode,
        preferredLanguage: row.preferredLanguage,
        optedOut: row.optedOut,
        latestConversation: conv
          ? {
              id: conv.id,
              state: conv.state,
              language: conv.language,
              startedAt: conv.startedAt.toISOString(),
              resolvedAt: conv.resolvedAt ? conv.resolvedAt.toISOString() : null,
              humanTakeoverAt: conv.humanTakeoverAt
                ? conv.humanTakeoverAt.toISOString()
                : null,
              takenOverBy: conv.takenOverBy,
            }
          : null,
        latestWriteback: wb
          ? {
              id: wb.id,
              operationType: wb.operationType,
              status: wb.status,
              attemptCount: wb.attemptCount,
              lastErrorCode: wb.lastErrorCode,
            }
          : null,
        resolutionStatus: deriveResolutionStatus(row),
        lastActivityAt: new Date(Math.max(...activityCandidates)).toISOString(),
      };
    });

    return {
      items,
      pagination: {
        page: query.page,
        perPage: query.perPage,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.perPage)),
      },
    };
  }

  public async getConversationDetail(tenantId: string, conversationId: string) {
    const raw = await this.opsRepo.getConversationDetail(tenantId, conversationId);
    if (!raw) {
      throw new NotFoundError("Conversation not found");
    }

    return {
      conversation: {
        id: raw.conversation.id,
        shipmentId: raw.conversation.shipmentId,
        ndrId: raw.conversation.ndrId,
        attemptNo: raw.conversation.attemptNo,
        state: raw.conversation.state,
        language: raw.conversation.language,
        pendingAction: sanitizePendingAction(raw.conversation.pendingAction),
        reminderSentAt: raw.conversation.reminderSentAt
          ? raw.conversation.reminderSentAt.toISOString()
          : null,
        humanTakeoverAt: raw.conversation.humanTakeoverAt
          ? raw.conversation.humanTakeoverAt.toISOString()
          : null,
        takenOverBy: raw.conversation.takenOverBy,
        startedAt: raw.conversation.startedAt.toISOString(),
        resolvedAt: raw.conversation.resolvedAt
          ? raw.conversation.resolvedAt.toISOString()
          : null,
        updatedAt: raw.conversation.updatedAt.toISOString(),
        version: raw.conversation.version,
      },
      shipment: {
        id: raw.shipment.id,
        awb: raw.shipment.awb,
        ndrId: raw.shipment.ndrId,
        brand: raw.shipment.brand,
        reasonCode: raw.shipment.reasonCode,
        courierRemark: scrubRemark(raw.shipment.courierRemark),
        attemptNo: raw.shipment.attemptNo,
        attemptedAt: raw.shipment.attemptedAt.toISOString(),
        paymentMode: raw.shipment.paymentMode,
        codAmount: raw.shipment.codAmount,
        tmsStatus: raw.shipment.tmsStatus,
        city: raw.shipment.city,
        pincode: raw.shipment.pincode,
        preferredLanguage: raw.shipment.preferredLanguage,
        optedOut: raw.shipment.optedOut,
      },
      messages: raw.messages.map((m) => ({
        id: m.id,
        seq: m.seq,
        direction: m.direction,
        senderType: m.senderType,
        text: m.redactedText,
        language: m.language,
        llmTokensIn: m.llmTokensIn,
        llmTokensOut: m.llmTokensOut,
        llmCostInr: m.llmCostInr !== null ? Number(m.llmCostInr) : null,
        createdAt: m.createdAt.toISOString(),
      })),
      outcomes: raw.outcomes.map((o) => ({
        id: o.id,
        outcomeType: o.outcomeType,
        payload: sanitizeOutcomePayload(o.outcomeType, o.payload),
        validationStatus: o.validationStatus,
        confirmedAt: o.confirmedAt ? o.confirmedAt.toISOString() : null,
        createdAt: o.createdAt.toISOString(),
      })),
      writebacks: raw.writebackOperations.map((w) => ({
        id: w.id,
        outcomeId: w.outcomeId,
        operationType: w.operationType,
        status: w.status,
        attemptCount: w.attemptCount,
        lastErrorCode: w.lastErrorCode,
        externalRef: sanitizeExternalRef(w.externalRef),
        createdAt: w.createdAt.toISOString(),
        updatedAt: w.updatedAt.toISOString(),
      })),
      events: raw.shipmentEvents.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        source: e.source,
        description: scrubRemark(e.description) ?? "",
        metadata: sanitizeEventMetadata(e.metadata),
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  public async takeoverConversation(params: {
    tenantId: string;
    conversationId: string;
    operatorId: string;
  }) {
    // Verify tenant ownership before invoking the state machine.
    const existing = await this.opsRepo.getConversationDetail(
      params.tenantId,
      params.conversationId
    );
    if (!existing) {
      throw new NotFoundError("Conversation not found");
    }

    const updated = await this.conversationEngine.initiateHumanTakeover({
      tenantId: params.tenantId,
      conversationId: params.conversationId,
      operatorId: params.operatorId,
    });

    return {
      conversation: {
        id: updated.id,
        shipmentId: updated.shipmentId,
        state: updated.state,
        humanTakeoverAt: updated.humanTakeoverAt
          ? updated.humanTakeoverAt.toISOString()
          : null,
        takenOverBy: updated.takenOverBy,
        resolvedAt: updated.resolvedAt ? updated.resolvedAt.toISOString() : null,
        version: updated.version,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }
}
