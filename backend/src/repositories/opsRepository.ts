import type {
  Conversation,
  ConversationState,
  Message,
  Outcome,
  Prisma,
  PrismaClient,
  ShipmentEvent,
  WritebackOperation,
} from "@prisma/client";

export interface OpsShipmentListQuery {
  tenantId: string;
  search?: string;
  reasonCode?: string;
  paymentMode?: string;
  statusFilter?: string;
  sortBy: "lastActivity" | "attemptedAt" | "awb" | "codAmount";
  sortDir: "asc" | "desc";
  page: number;
  perPage: number;
}

export interface OpsSafeShipmentRow {
  id: string;
  awb: string;
  ndrId: string | null;
  brand: string;
  reasonCode: string;
  courierRemark: string | null;
  attemptNo: number;
  attemptedAt: Date;
  paymentMode: string;
  codAmount: number;
  tmsStatus: string;
  city: string;
  pincode: string;
  preferredLanguage: string | null;
  optedOut: boolean;
  createdAt: Date;
  updatedAt: Date;
  conversations: Array<{
    id: string;
    state: ConversationState;
    language: string | null;
    startedAt: Date;
    resolvedAt: Date | null;
    updatedAt: Date;
    humanTakeoverAt: Date | null;
    takenOverBy: string | null;
  }>;
  writebackOperations: Array<{
    id: string;
    operationType: string;
    status: WritebackOperation["status"];
    attemptCount: number;
    lastErrorCode: string | null;
    updatedAt: Date;
  }>;
}

export interface OpsMetricsRawData {
  totalNdrShipments: number;
  shipments: Array<{
    id: string;
    createdAt: Date;
    tmsStatus: string;
  }>;
  conversations: Array<{
    id: string;
    shipmentId: string;
    state: ConversationState;
    startedAt: Date;
    resolvedAt: Date | null;
  }>;
  writebacks: Array<{
    shipmentId: string;
    operationType: string;
    status: WritebackOperation["status"];
  }>;
  messages: Array<{
    conversationId: string;
    llmTokensIn: number | null;
    llmTokensOut: number | null;
    llmCostInr: Prisma.Decimal | null;
  }>;
}

export interface OpsConversationDetailRaw {
  conversation: Conversation;
  shipment: {
    id: string;
    awb: string;
    ndrId: string | null;
    brand: string;
    reasonCode: string;
    courierRemark: string | null;
    attemptNo: number;
    attemptedAt: Date;
    paymentMode: string;
    codAmount: number;
    tmsStatus: string;
    city: string;
    pincode: string;
    preferredLanguage: string | null;
    optedOut: boolean;
    createdAt: Date;
    updatedAt: Date;
  };
  messages: Message[];
  outcomes: Outcome[];
  writebackOperations: WritebackOperation[];
  shipmentEvents: ShipmentEvent[];
}

export interface OpsRepository {
  getMetricsRawData(tenantId: string): Promise<OpsMetricsRawData>;
  listShipments(query: OpsShipmentListQuery): Promise<{
    rows: OpsSafeShipmentRow[];
    total: number;
  }>;
  getConversationDetail(
    tenantId: string,
    conversationId: string
  ): Promise<OpsConversationDetailRaw | null>;
}

const ACTIVE_STATES: readonly ConversationState[] = [
  "NDR_RECEIVED",
  "CONTACTED",
  "WAITING_CUSTOMER",
  "REMINDER_SENT",
  "COLLECTING_DETAILS",
  "AWAITING_CONFIRMATION",
  "WRITEBACK_PENDING",
];

const ESCALATED_STATES: readonly ConversationState[] = [
  "HUMAN_TAKEOVER",
  "HANDED_TO_OPS",
];

const EXACT_CONVERSATION_STATES = new Set<string>([
  ...ACTIVE_STATES,
  "RESOLVED",
  "OPTED_OUT",
  "CLOSED_POLITELY",
  ...ESCALATED_STATES,
]);

function buildConversationStateFilter(
  statusFilter?: string
): Prisma.ShipmentWhereInput | null {
  if (!statusFilter || statusFilter === "all") {
    return null;
  }
  if (statusFilter === "pending") {
    return {
      OR: [
        { conversations: { none: {} } },
        { conversations: { some: { state: { in: [...ACTIVE_STATES] } } } },
      ],
    };
  }
  if (statusFilter === "escalated") {
    return {
      conversations: { some: { state: { in: [...ESCALATED_STATES] } } },
    };
  }
  if (statusFilter === "resolved") {
    return {
      conversations: { some: { state: "RESOLVED" } },
    };
  }
  if (statusFilter === "opted_out") {
    return {
      OR: [
        { optedOut: true },
        { conversations: { some: { state: "OPTED_OUT" } } },
      ],
    };
  }
  if (EXACT_CONVERSATION_STATES.has(statusFilter)) {
    return {
      conversations: { some: { state: statusFilter as ConversationState } },
    };
  }
  return null;
}

const SAFE_SHIPMENT_SELECT = {
  id: true,
  awb: true,
  ndrId: true,
  brand: true,
  reasonCode: true,
  courierRemark: true,
  attemptNo: true,
  attemptedAt: true,
  paymentMode: true,
  codAmount: true,
  tmsStatus: true,
  city: true,
  pincode: true,
  preferredLanguage: true,
  optedOut: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ShipmentSelect;

export function createPrismaOpsRepository(prisma: PrismaClient): OpsRepository {
  return {
    async getMetricsRawData(tenantId: string): Promise<OpsMetricsRawData> {
      const [totalNdrShipments, shipments, conversations, writebacks, messages] =
        await Promise.all([
          prisma.shipment.count({ where: { tenantId } }),
          prisma.shipment.findMany({
            where: { tenantId },
            select: {
              id: true,
              createdAt: true,
              tmsStatus: true,
            },
          }),
          prisma.conversation.findMany({
            where: { tenantId },
            select: {
              id: true,
              shipmentId: true,
              state: true,
              startedAt: true,
              resolvedAt: true,
            },
          }),
          prisma.writebackOperation.findMany({
            where: { tenantId },
            select: {
              shipmentId: true,
              operationType: true,
              status: true,
            },
          }),
          prisma.message.findMany({
            where: {
              tenantId,
              OR: [
                { llmTokensIn: { not: null } },
                { llmTokensOut: { not: null } },
                { llmCostInr: { not: null } },
              ],
            },
            select: {
              conversationId: true,
              llmTokensIn: true,
              llmTokensOut: true,
              llmCostInr: true,
            },
          }),
        ]);

      return {
        totalNdrShipments,
        shipments,
        conversations,
        writebacks,
        messages,
      };
    },

    async listShipments(query: OpsShipmentListQuery) {
      const andClauses: Prisma.ShipmentWhereInput[] = [{ tenantId: query.tenantId }];

      if (query.search) {
        andClauses.push({
          awb: { contains: query.search, mode: "insensitive" },
        });
      }
      if (query.reasonCode && query.reasonCode !== "all") {
        andClauses.push({ reasonCode: query.reasonCode });
      }
      if (query.paymentMode && query.paymentMode !== "all") {
        andClauses.push({
          paymentMode: { equals: query.paymentMode, mode: "insensitive" },
        });
      }
      const stateClause = buildConversationStateFilter(query.statusFilter);
      if (stateClause) {
        andClauses.push(stateClause);
      }

      const where: Prisma.ShipmentWhereInput = { AND: andClauses };

      const includeRelations = {
        ...SAFE_SHIPMENT_SELECT,
        conversations: {
          orderBy: [{ attemptNo: "desc" as const }, { startedAt: "desc" as const }],
          take: 1,
          select: {
            id: true,
            state: true,
            language: true,
            startedAt: true,
            resolvedAt: true,
            updatedAt: true,
            humanTakeoverAt: true,
            takenOverBy: true,
          },
        },
        writebackOperations: {
          orderBy: { updatedAt: "desc" as const },
          take: 1,
          select: {
            id: true,
            operationType: true,
            status: true,
            attemptCount: true,
            lastErrorCode: true,
            updatedAt: true,
          },
        },
      };

      // Use DB pagination directly for indexed shipment fields.
      if (query.sortBy !== "lastActivity") {
        const orderBy: Prisma.ShipmentOrderByWithRelationInput[] =
          query.sortBy === "awb"
            ? [{ awb: query.sortDir }]
            : query.sortBy === "codAmount"
              ? [{ codAmount: query.sortDir }, { awb: "asc" }]
              : [{ attemptedAt: query.sortDir }, { awb: "asc" }];

        const [total, rows] = await Promise.all([
          prisma.shipment.count({ where }),
          prisma.shipment.findMany({
            where,
            select: includeRelations,
            orderBy,
            skip: (query.page - 1) * query.perPage,
            take: query.perPage,
          }),
        ]);
        return { rows, total };
      }

      // Sorting by cross-table lastActivity computes max(shipment, conversation, writeback) updatedAt.
      const allMatching = await prisma.shipment.findMany({
        where,
        select: includeRelations,
      });

      const lastActivityMs = (row: OpsSafeShipmentRow): number => {
        const times = [row.updatedAt.getTime()];
        const conv = row.conversations[0];
        if (conv) times.push(conv.updatedAt.getTime());
        const wb = row.writebackOperations[0];
        if (wb) times.push(wb.updatedAt.getTime());
        return Math.max(...times);
      };

      allMatching.sort((a, b) => {
        const delta = lastActivityMs(a) - lastActivityMs(b);
        if (delta !== 0) {
          return query.sortDir === "asc" ? delta : -delta;
        }
        return a.awb.localeCompare(b.awb);
      });

      const start = (query.page - 1) * query.perPage;
      return {
        rows: allMatching.slice(start, start + query.perPage),
        total: allMatching.length,
      };
    },

    async getConversationDetail(
      tenantId: string,
      conversationId: string
    ): Promise<OpsConversationDetailRaw | null> {
      const conversation = await prisma.conversation.findFirst({
        where: { id: conversationId, tenantId },
      });
      if (!conversation) {
        return null;
      }

      const [shipment, messages, outcomes, writebackOperations, shipmentEvents] =
        await Promise.all([
          prisma.shipment.findFirst({
            where: { id: conversation.shipmentId, tenantId },
            select: SAFE_SHIPMENT_SELECT,
          }),
          prisma.message.findMany({
            where: { tenantId, conversationId },
            orderBy: { seq: "asc" },
          }),
          prisma.outcome.findMany({
            where: { tenantId, conversationId },
            orderBy: { createdAt: "asc" },
          }),
          prisma.writebackOperation.findMany({
            where: { tenantId, shipmentId: conversation.shipmentId },
            orderBy: { createdAt: "asc" },
          }),
          prisma.shipmentEvent.findMany({
            where: { tenantId, shipmentId: conversation.shipmentId },
            orderBy: { createdAt: "asc" },
          }),
        ]);

      if (!shipment) {
        return null;
      }

      return {
        conversation,
        shipment,
        messages,
        outcomes,
        writebackOperations,
        shipmentEvents,
      };
    },
  };
}
