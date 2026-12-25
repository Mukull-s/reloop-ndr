import type { ConversationState, PrismaClient, Tenant } from "@prisma/client";

export interface ConversationOwnerSummary {
  id: string;
  tenantId: string;
  state: ConversationState;
}

export interface InboundMessageSummary {
  seq: number;
  redactedText: string;
}

export interface EvalRepository {
  findTenantById(tenantId: string): Promise<Tenant | null>;
  findConversationOwner(conversationId: string): Promise<ConversationOwnerSummary | null>;
  findInboundByMessageId(
    tenantId: string,
    conversationId: string,
    inboundMessageId: string
  ): Promise<InboundMessageSummary | null>;
  listInitialBotMessages(tenantId: string, conversationId: string): Promise<string[]>;
  listRepliesForInboundMessageId(
    tenantId: string,
    conversationId: string,
    inboundMessageId: string
  ): Promise<string[]>;
}

export function createPrismaEvalRepository(prisma: PrismaClient): EvalRepository {
  return {
    async findTenantById(tenantId) {
      return prisma.tenant.findUnique({ where: { id: tenantId } });
    },

    async findConversationOwner(conversationId) {
      return prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { id: true, tenantId: true, state: true },
      });
    },

    async findInboundByMessageId(tenantId, conversationId, inboundMessageId) {
      const inbound = await prisma.message.findUnique({
        where: {
          conversationId_inboundMessageId: {
            conversationId,
            inboundMessageId,
          },
        },
        select: { seq: true, tenantId: true, redactedText: true },
      });
      if (!inbound || inbound.tenantId !== tenantId) {
        return null;
      }
      return { seq: inbound.seq, redactedText: inbound.redactedText };
    },

    async listInitialBotMessages(tenantId, conversationId) {
      const messages = await prisma.message.findMany({
        where: { tenantId, conversationId },
        orderBy: { seq: "asc" },
        select: { direction: true, senderType: true, redactedText: true },
      });
      const initial: string[] = [];
      for (const msg of messages) {
        if (msg.direction === "inbound") {
          break;
        }
        if (msg.direction === "outbound" && msg.senderType === "bot") {
          initial.push(msg.redactedText);
        }
      }
      return initial;
    },

    async listRepliesForInboundMessageId(
      tenantId,
      conversationId,
      inboundMessageId
    ) {
      const inbound = await prisma.message.findUnique({
        where: {
          conversationId_inboundMessageId: {
            conversationId,
            inboundMessageId,
          },
        },
        select: { seq: true, tenantId: true },
      });
      if (!inbound || inbound.tenantId !== tenantId) {
        return [];
      }
      const subsequent = await prisma.message.findMany({
        where: {
          tenantId,
          conversationId,
          seq: { gt: inbound.seq },
        },
        orderBy: { seq: "asc" },
        select: { direction: true, senderType: true, redactedText: true },
      });
      const replies: string[] = [];
      for (const msg of subsequent) {
        if (msg.direction === "inbound") {
          break;
        }
        if (msg.direction === "outbound" && msg.senderType === "bot") {
          replies.push(msg.redactedText);
        }
      }
      return replies;
    },
  };
}
