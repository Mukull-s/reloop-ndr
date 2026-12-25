import type { Prisma, PrismaClient, WritebackOperation, WritebackStatus } from "@prisma/client";

export interface CreatePendingWritebackInput {
  tenantId: string;
  shipmentId: string;
  outcomeId: string;
  operationType: string;
  idempotencyKey: string;
  requestFingerprint: string;
}

export interface CreateShipmentEventInput {
  tenantId: string;
  shipmentId: string;
  eventType: string;
  description: string;
  metadata?: Record<string, unknown>;
}

export interface WritebackRepository {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<WritebackOperation | null>;
  createPending(input: CreatePendingWritebackInput): Promise<WritebackOperation>;
  updateStatus(
    id: string,
    status: WritebackStatus,
    data: {
      attemptCount: number;
      externalRef?: Record<string, unknown> | null;
      lastErrorCode?: string | null;
    }
  ): Promise<WritebackOperation>;
  recordShipmentEvent(input: CreateShipmentEventInput): Promise<void>;
}

export function createPrismaWritebackRepository(
  prisma: PrismaClient
): WritebackRepository {
  return {
    async findByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string
    ): Promise<WritebackOperation | null> {
      return prisma.writebackOperation.findUnique({
        where: {
          tenantId_idempotencyKey: {
            tenantId,
            idempotencyKey,
          },
        },
      });
    },

    async createPending(
      input: CreatePendingWritebackInput
    ): Promise<WritebackOperation> {
      return prisma.writebackOperation.create({
        data: {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          outcomeId: input.outcomeId,
          operationType: input.operationType,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
          status: "pending",
          attemptCount: 0,
        },
      });
    },

    async updateStatus(
      id: string,
      status: WritebackStatus,
      data: {
        attemptCount: number;
        externalRef?: Record<string, unknown> | null;
        lastErrorCode?: string | null;
      }
    ): Promise<WritebackOperation> {
      return prisma.$transaction(async (tx) => {
        const updated = await tx.writebackOperation.update({
          where: { id },
          data: {
            status,
            attemptCount: data.attemptCount,
            ...(data.externalRef !== undefined
              ? {
                  externalRef:
                    data.externalRef === null
                      ? undefined
                      : (data.externalRef as Prisma.InputJsonValue),
                }
              : {}),
            ...(data.lastErrorCode !== undefined
              ? { lastErrorCode: data.lastErrorCode }
              : {}),
          },
        });

        if (status === "confirmed") {
          await tx.outcome.updateMany({
            where: {
              tenantId: updated.tenantId,
              id: updated.outcomeId,
              confirmedAt: null,
            },
            data: {
              confirmedAt: new Date(),
            },
          });
        }

        return updated;
      });
    },

    async recordShipmentEvent(input: CreateShipmentEventInput): Promise<void> {
      await prisma.shipmentEvent.create({
        data: {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          eventType: input.eventType,
          source: "writeback",
          description: input.description,
          ...(input.metadata
            ? { metadata: input.metadata as Prisma.InputJsonValue }
            : {}),
        },
      });
    },
  };
}
