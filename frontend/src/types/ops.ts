export type OpsWritebackStatus = "pending" | "confirmed" | "failed" | "unknown";

export interface OpsMetrics {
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

export interface OpsShipmentListItem {
  id: string;
  awb: string;
  ndrId: string | null;
  brand: string;
  reasonCode: string;
  courierRemark: string | null;
  attemptNo: number;
  attemptedAt: string;
  paymentMode: string;
  codAmount: number;
  tmsStatus: string;
  city: string;
  pincode: string;
  preferredLanguage: string | null;
  optedOut: boolean;
  latestConversation: {
    id: string;
    state: string;
    language: string | null;
    startedAt: string;
    resolvedAt: string | null;
    humanTakeoverAt: string | null;
    takenOverBy: string | null;
  } | null;
  latestWriteback: {
    id: string;
    operationType: string;
    status: OpsWritebackStatus;
    attemptCount: number;
    lastErrorCode: string | null;
  } | null;
  resolutionStatus: string;
  lastActivityAt: string;
}

export interface OpsShipmentListResponse {
  items: OpsShipmentListItem[];
  pagination: {
    page: number;
    perPage: number;
    total: number;
    totalPages: number;
  };
}

export interface OpsShipmentQueryParams {
  search?: string;
  reasonCode?: string;
  paymentMode?: string;
  status?: string;
  sortBy: "lastActivity" | "attemptedAt" | "awb" | "codAmount";
  sortDir: "asc" | "desc";
  page: number;
  perPage: number;
}

export interface OpsConversationDetail {
  conversation: {
    id: string;
    shipmentId: string;
    ndrId: string | null;
    attemptNo: number | null;
    state: string;
    language: string | null;
    pendingAction: Record<string, unknown> | null;
    reminderSentAt: string | null;
    humanTakeoverAt: string | null;
    takenOverBy: string | null;
    startedAt: string;
    resolvedAt: string | null;
    updatedAt: string;
    version: number;
  };
  shipment: {
    id: string;
    awb: string;
    ndrId: string | null;
    brand: string;
    reasonCode: string;
    courierRemark: string | null;
    attemptNo: number;
    attemptedAt: string;
    paymentMode: string;
    codAmount: number;
    tmsStatus: string;
    city: string;
    pincode: string;
    preferredLanguage: string | null;
    optedOut: boolean;
  };
  messages: Array<{
    id: string;
    seq: number;
    direction: "inbound" | "outbound";
    senderType: "bot" | "customer" | "operator" | "system";
    text: string;
    language: string | null;
    llmTokensIn: number | null;
    llmTokensOut: number | null;
    llmCostInr: number | null;
    createdAt: string;
  }>;
  outcomes: Array<{
    id: string;
    outcomeType: string;
    payload: Record<string, unknown>;
    validationStatus: string;
    confirmedAt: string | null;
    createdAt: string;
  }>;
  writebacks: Array<{
    id: string;
    outcomeId: string;
    operationType: string;
    status: OpsWritebackStatus;
    attemptCount: number;
    lastErrorCode: string | null;
    externalRef: Record<string, unknown> | null;
    createdAt: string;
    updatedAt: string;
  }>;
  events: Array<{
    id: string;
    eventType: string;
    source: string;
    description: string;
    metadata: Record<string, unknown> | null;
    createdAt: string;
  }>;
}

export interface OpsTakeoverResponse {
  conversation: {
    id: string;
    shipmentId: string;
    state: string;
    humanTakeoverAt: string | null;
    takenOverBy: string | null;
    resolvedAt: string | null;
    version: number;
    updatedAt: string;
  };
}
