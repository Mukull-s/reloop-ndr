import crypto from "node:crypto";
import {
  Prisma,
  type Conversation,
  type ConversationState,
  type PendingConversation,
  type PollCheckpoint,
  type PrismaClient,
  type Shipment,
  type Tenant,
} from "@prisma/client";
import { TERMINAL_STATES } from "../domain/stateMachine.js";
import {
  PendingClaimLostError,
  PollLockLostError,
} from "../utils/errors.js";
import { lockAndVerifyPollOwnership } from "./pollOwnership.js";

const CONVERSATION_STATE_PRECEDENCE: Record<ConversationState, number> = {
  OPTED_OUT: 12,
  HUMAN_TAKEOVER: 11,
  HANDED_TO_OPS: 10,
  CLOSED_POLITELY: 9,
  RESOLVED: 8,
  WRITEBACK_PENDING: 7,
  AWAITING_CONFIRMATION: 6,
  COLLECTING_DETAILS: 5,
  REMINDER_SENT: 4,
  WAITING_CUSTOMER: 3,
  CONTACTED: 2,
  NDR_RECEIVED: 1,
};

/**
 * Deterministic ordering for a shipment's conversations across delivery attempts.
 * Prefers explicit attemptNo over legacy null-attempt rows, then startedAt, ndrId,
 * terminal-state precedence (so RESOLVED never masks HANDED_TO_OPS/OPTED_OUT), updatedAt, and id.
 */
export function compareConversationsDeterministic(
  a: Pick<
    Conversation,
    "id" | "attemptNo" | "ndrId" | "startedAt" | "updatedAt" | "state"
  >,
  b: Pick<
    Conversation,
    "id" | "attemptNo" | "ndrId" | "startedAt" | "updatedAt" | "state"
  >
): number {
  const aHasAttempt = a.attemptNo !== null && a.attemptNo !== undefined;
  const bHasAttempt = b.attemptNo !== null && b.attemptNo !== undefined;
  if (aHasAttempt && bHasAttempt && a.attemptNo !== b.attemptNo) {
    return (b.attemptNo as number) - (a.attemptNo as number);
  }
  if (aHasAttempt !== bHasAttempt) {
    return aHasAttempt ? -1 : 1;
  }
  const startedDiff = b.startedAt.getTime() - a.startedAt.getTime();
  if (startedDiff !== 0) {
    return startedDiff;
  }
  const aNdr = a.ndrId ?? "";
  const bNdr = b.ndrId ?? "";
  if (aNdr !== bNdr) {
    return bNdr.localeCompare(aNdr);
  }
  const stateDiff =
    CONVERSATION_STATE_PRECEDENCE[b.state] -
    CONVERSATION_STATE_PRECEDENCE[a.state];
  if (stateDiff !== 0) {
    return stateDiff;
  }
  const updatedDiff = b.updatedAt.getTime() - a.updatedAt.getTime();
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  return b.id.localeCompare(a.id);
}

export interface IngestNdrRecordInput {
  tenantId: string;
  ndrId: string;
  awb: string;
  brand: string;
  reasonCode: string;
  courierRemark: string | null;
  attemptNo: number;
  attemptedAt: Date;
  paymentMode: string;
  codAmount: number;
  tmsStatus: string;
  customerName: string | null;
  customerPhoneEnc: string | null;
  customerPhoneHmac: string | null;
  addressEnc: string | null;
  city: string;
  pincode: string;
  preferredLanguage: string | null;
  optedOut: boolean;
  expectedRunToken?: string;
  expectedLeaseMs?: number;
  expectedNow?: Date;
}

export interface IngestNdrRecordResult {
  outcome: "created" | "updated" | "duplicate_ignored";
  shipment: Shipment;
  eligibleForConversation: boolean;
  skipReason?: string;
}

export type PollCheckpointAcquireResult =
  | {
      acquired: true;
      checkpoint: PollCheckpoint;
      resumePage: number;
      runToken: string;
    }
  | {
      acquired: false;
      reason: "already_running" | "backoff_active";
      checkpoint: PollCheckpoint;
    };

export interface PendingConversationWithShipment extends PendingConversation {
  shipment: Shipment;
}

export interface PendingClaimArgs {
  tenantId: string;
  shipmentId: string;
  ndrId: string;
  attemptNo: number;
  claimToken: string;
  leaseMs: number;
  now: Date;
  pollRunToken: string;
  pollLeaseMs: number;
}

export interface PendingFailArgs {
  tenantId: string;
  shipmentId: string;
  ndrId: string;
  attemptNo: number;
  claimToken: string;
  errorCode: string;
  maxAttempts?: number;
  now: Date;
  pollRunToken: string;
  pollLeaseMs: number;
}

export interface PendingRetireArgs {
  tenantId: string;
  shipmentId: string;
  ndrId: string;
  attemptNo: number;
  claimToken: string;
  reason: string;
  status?: "retired" | "dead_letter";
  now: Date;
  pollRunToken: string;
  pollLeaseMs: number;
}

export interface PendingReleaseArgs {
  tenantId: string;
  shipmentId: string;
  ndrId: string;
  attemptNo: number;
  claimToken: string;
  now: Date;
  pollRunToken: string;
  pollLeaseMs: number;
}

export function computePendingRetryDelayMs(
  attemptCount: number,
  random: () => number = Math.random
): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 6);
  const base = Math.min(300_000, 5_000 * 2 ** exponent);
  const jitter = Math.floor(base * 0.25 * Math.min(Math.max(random(), 0), 1));
  return Math.min(300_000, base + jitter);
}

export interface NdrIngestionRepository {
  ensureTenant(input: {
    name: string;
    apiKeyHmac: string;
    source?: "ops" | "eval";
  }): Promise<Tenant>;
  getPollCheckpoint(tenantId: string): Promise<PollCheckpoint | null>;
  acquirePollLock(
    tenantId: string,
    now?: Date,
    staleRunningLeaseMs?: number
  ): Promise<PollCheckpointAcquireResult>;
  verifyPollLock(
    tenantId: string,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<PollCheckpoint>;
  heartbeatPollLock(
    tenantId: string,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<PollCheckpoint>;
  markPageCompleted(
    tenantId: string,
    page: number,
    maxAttemptedAt: Date | null,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<PollCheckpoint>;
  markSweepCompleted(
    tenantId: string,
    maxAttemptedAt: Date | null,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<PollCheckpoint>;
  markBackoff(
    tenantId: string,
    lastErrorCode: string,
    nextAllowedAt: Date,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<PollCheckpoint>;
  releasePollLockOnStop(
    tenantId: string,
    runToken: string,
    now?: Date,
    leaseMs?: number
  ): Promise<void>;
  findShipmentByAwb(tenantId: string, awb: string): Promise<Shipment | null>;
  findShipmentById(tenantId: string, shipmentId: string): Promise<Shipment | null>;
  isPhoneOptedOut(tenantId: string, phoneHmac: string): Promise<boolean>;
  listPendingConversations(
    tenantId: string,
    now?: Date
  ): Promise<PendingConversationWithShipment[]>;
  claimPendingConversation(
    input: PendingClaimArgs
  ): Promise<PendingConversation | null>;
  markPendingConversationFailed(
    input: PendingFailArgs
  ): Promise<PendingConversation>;
  retirePendingConversation(
    input: PendingRetireArgs
  ): Promise<PendingConversation>;
  releasePendingConversationClaim(
    input: PendingReleaseArgs
  ): Promise<void>;
  ingestNdrRecord(input: IngestNdrRecordInput): Promise<IngestNdrRecordResult>;
}

const TERMINAL_TMS_STATUSES = new Set([
  "DELIVERED",
  "RTO_CONFIRMED",
  "RTO",
  "CANCELLED",
  "CLOSED",
  "REATTEMPT_SCHEDULED",
]);

function isTerminalTmsStatus(status: string): boolean {
  return TERMINAL_TMS_STATUSES.has(status.trim().toUpperCase());
}

function isPrismaUniqueError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

export function createPrismaNdrIngestionRepository(
  prisma: PrismaClient
): NdrIngestionRepository {
  async function requirePendingClaimInTx(
    tx: Prisma.TransactionClient,
    args: {
      tenantId: string;
      shipmentId: string;
      ndrId: string;
      attemptNo: number;
      claimToken: string;
      now: Date;
    }
  ): Promise<PendingConversation> {
    const pending = await tx.pendingConversation.findFirst({
      where: {
        tenantId: args.tenantId,
        shipmentId: args.shipmentId,
        ndrId: args.ndrId,
        attemptNo: args.attemptNo,
        status: "processing",
        claimToken: args.claimToken,
        claimLeaseExpiresAt: { gt: args.now },
      },
    });
    if (!pending) {
      throw new PendingClaimLostError(
        "Pending conversation claim lost or expired; refusing mutation"
      );
    }
    return pending;
  }

  return {
    async ensureTenant(input) {
      const existing = await prisma.tenant.findUnique({
        where: { apiKeyHmac: input.apiKeyHmac },
      });
      if (existing) {
        return existing;
      }
      try {
        return await prisma.tenant.create({
          data: {
            name: input.name,
            apiKeyHmac: input.apiKeyHmac,
            source: input.source ?? "ops",
          },
        });
      } catch (err) {
        if (isPrismaUniqueError(err)) {
          return prisma.tenant.findUniqueOrThrow({
            where: { apiKeyHmac: input.apiKeyHmac },
          });
        }
        throw err;
      }
    },

    async getPollCheckpoint(tenantId) {
      return prisma.pollCheckpoint.findUnique({ where: { tenantId } });
    },

    async acquirePollLock(
      tenantId,
      now = new Date(),
      staleRunningLeaseMs = 5 * 60_000
    ) {
      const existing = await prisma.pollCheckpoint.findUnique({
        where: { tenantId },
      });
      if (!existing) {
        try {
          await prisma.pollCheckpoint.create({
            data: {
              tenantId,
              status: "idle",
              lastCompletedPage: 0,
            },
          });
        } catch (err) {
          if (!isPrismaUniqueError(err)) {
            throw err;
          }
        }
      }

      const runToken = crypto.randomUUID();
      const staleCutoff = new Date(now.getTime() - staleRunningLeaseMs);
      const claimed = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          OR: [
            {
              status: { not: "running" },
              OR: [{ nextAllowedAt: null }, { nextAllowedAt: { lte: now } }],
            },
            {
              status: "running",
              updatedAt: { lt: staleCutoff },
            },
          ],
        },
        data: {
          status: "running",
          runToken,
          lastCompletedPage: 0,
          lastErrorCode: null,
          updatedAt: now,
        },
      });

      const current = await prisma.pollCheckpoint.findUniqueOrThrow({
        where: { tenantId },
      });
      if (claimed.count === 0) {
        return {
          acquired: false,
          reason:
            current.status === "running" ? "already_running" : "backoff_active",
          checkpoint: current,
        };
      }

      // Always restart sweeps from page 1 because offset-paginated `status=open`
      // lists shift whenever earlier NDRs close; DB idempotency handles overlaps.
      return {
        acquired: true,
        checkpoint: current,
        resumePage: 1,
        runToken,
      };
    },

    async verifyPollLock(tenantId, runToken, now = new Date(), leaseMs = 5 * 60_000) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      const current = await prisma.pollCheckpoint.findFirst({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
      });
      if (!current) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; stale worker must stop"
        );
      }
      return current;
    },

    async heartbeatPollLock(
      tenantId,
      runToken,
      now = new Date(),
      leaseMs = 5 * 60_000
    ) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      // Expiry-aware conditional heartbeat: a matching runToken is not enough if
      // the lease already expired; never revive an expired lease.
      const updated = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
        data: { updatedAt: now },
      });
      if (updated.count === 0) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; stale worker cannot renew lease"
        );
      }
      return prisma.pollCheckpoint.findUniqueOrThrow({ where: { tenantId } });
    },

    async markPageCompleted(
      tenantId,
      page,
      maxAttemptedAt,
      runToken,
      now = new Date(),
      leaseMs = 5 * 60_000
    ) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      const existing = await prisma.pollCheckpoint.findUniqueOrThrow({
        where: { tenantId },
      });
      const nextWatermark =
        maxAttemptedAt &&
        (!existing.watermarkAttemptedAt ||
          maxAttemptedAt.getTime() > existing.watermarkAttemptedAt.getTime())
          ? maxAttemptedAt
          : existing.watermarkAttemptedAt;

      const updated = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
        data: {
          lastCompletedPage: page,
          watermarkAttemptedAt: nextWatermark,
          nextAllowedAt: null,
          lastErrorCode: null,
          updatedAt: now,
        },
      });
      if (updated.count === 0) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; stale worker cannot advance page"
        );
      }
      return prisma.pollCheckpoint.findUniqueOrThrow({ where: { tenantId } });
    },

    async markSweepCompleted(
      tenantId,
      maxAttemptedAt,
      runToken,
      now = new Date(),
      leaseMs = 5 * 60_000
    ) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      const existing = await prisma.pollCheckpoint.findUniqueOrThrow({
        where: { tenantId },
      });
      const nextWatermark =
        maxAttemptedAt &&
        (!existing.watermarkAttemptedAt ||
          maxAttemptedAt.getTime() > existing.watermarkAttemptedAt.getTime())
          ? maxAttemptedAt
          : existing.watermarkAttemptedAt;

      const updated = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
        data: {
          status: "idle",
          runToken: null,
          lastCompletedPage: 0,
          watermarkAttemptedAt: nextWatermark,
          nextAllowedAt: null,
          lastErrorCode: null,
          updatedAt: now,
        },
      });
      if (updated.count === 0) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; stale worker cannot complete sweep"
        );
      }
      return prisma.pollCheckpoint.findUniqueOrThrow({ where: { tenantId } });
    },

    async markBackoff(
      tenantId,
      lastErrorCode,
      nextAllowedAt,
      runToken,
      now = new Date(),
      leaseMs = 5 * 60_000
    ) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      const updated = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
        data: {
          status: "backoff",
          runToken: null,
          lastErrorCode,
          nextAllowedAt,
          updatedAt: now,
        },
      });
      if (updated.count === 0) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; stale worker cannot set backoff"
        );
      }
      return prisma.pollCheckpoint.findUniqueOrThrow({ where: { tenantId } });
    },

    async releasePollLockOnStop(
      tenantId,
      runToken,
      now = new Date(),
      leaseMs = 5 * 60_000
    ) {
      const leaseCutoff = new Date(now.getTime() - leaseMs);
      const updated = await prisma.pollCheckpoint.updateMany({
        where: {
          tenantId,
          status: "running",
          runToken,
          updatedAt: { gte: leaseCutoff },
        },
        data: { status: "idle", runToken: null, updatedAt: now },
      });
      if (updated.count === 0) {
        throw new PollLockLostError(
          "Poll checkpoint lock lost or expired; cannot report clean stop"
        );
      }
    },

    async findShipmentByAwb(tenantId, awb) {
      return prisma.shipment.findUnique({
        where: { tenantId_awb: { tenantId, awb } },
      });
    },

    async findShipmentById(tenantId, shipmentId) {
      return prisma.shipment.findFirst({
        where: { tenantId, id: shipmentId },
      });
    },

    async isPhoneOptedOut(tenantId, phoneHmac) {
      const row = await prisma.optOut.findUnique({
        where: { tenantId_phoneHmac: { tenantId, phoneHmac } },
        select: { id: true },
      });
      return row !== null;
    },

    async listPendingConversations(tenantId, now = new Date()) {
      return prisma.pendingConversation.findMany({
        where: {
          tenantId,
          OR: [
            {
              status: { in: ["pending", "retry_wait"] },
              OR: [
                { nextAttemptAt: null },
                { nextAttemptAt: { lte: now } },
              ],
            },
            {
              status: "processing",
              claimLeaseExpiresAt: { lte: now },
            },
          ],
        },
        include: { shipment: true },
        orderBy: [{ createdAt: "asc" }],
      });
    },

    async claimPendingConversation(input) {
      return prisma.$transaction(async (tx) => {
        await lockAndVerifyPollOwnership(tx, {
          tenantId: input.tenantId,
          runToken: input.pollRunToken,
          leaseMs: input.pollLeaseMs,
          now: input.now,
        });
        const identity = {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          ndrId: input.ndrId,
          attemptNo: input.attemptNo,
        };
        const claimLeaseExpiresAt = new Date(
          input.now.getTime() + input.leaseMs
        );
        const updated = await tx.pendingConversation.updateMany({
          where: {
            ...identity,
            OR: [
              {
                status: { in: ["pending", "retry_wait"] },
                OR: [
                  { nextAttemptAt: null },
                  { nextAttemptAt: { lte: input.now } },
                ],
              },
              {
                status: "processing",
                claimLeaseExpiresAt: { lte: input.now },
              },
            ],
          },
          data: {
            status: "processing",
            claimToken: input.claimToken,
            claimLeaseExpiresAt,
            attemptCount: { increment: 1 },
            nextAttemptAt: null,
            updatedAt: input.now,
          },
        });
        if (updated.count === 0) {
          return null;
        }
        return tx.pendingConversation.findUniqueOrThrow({
          where: {
            tenantId_shipmentId_ndrId_attemptNo: identity,
          },
        });
      });
    },

    async markPendingConversationFailed(input) {
      return prisma.$transaction(async (tx) => {
        await lockAndVerifyPollOwnership(tx, {
          tenantId: input.tenantId,
          runToken: input.pollRunToken,
          leaseMs: input.pollLeaseMs,
          now: input.now,
        });
        const pending = await requirePendingClaimInTx(tx, {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          ndrId: input.ndrId,
          attemptNo: input.attemptNo,
          claimToken: input.claimToken,
          now: input.now,
        });
        const maxAttempts = Math.max(1, input.maxAttempts ?? 5);
        const exhausted = pending.attemptCount >= maxAttempts;
        const delayMs = exhausted ? 0 : computePendingRetryDelayMs(pending.attemptCount);
        const updated = await tx.pendingConversation.updateMany({
          where: {
            id: pending.id,
            tenantId: input.tenantId,
            status: "processing",
            claimToken: input.claimToken,
            claimLeaseExpiresAt: { gt: input.now },
          },
          data: exhausted
            ? {
                status: "dead_letter",
                retirementReason: "max_attempts_exceeded",
                lastError: input.errorCode,
                retiredAt: input.now,
                nextAttemptAt: null,
                claimToken: null,
                claimLeaseExpiresAt: null,
                updatedAt: input.now,
              }
            : {
                status: "retry_wait",
                lastError: input.errorCode,
                nextAttemptAt: new Date(input.now.getTime() + delayMs),
                claimToken: null,
                claimLeaseExpiresAt: null,
                updatedAt: input.now,
              },
        });
        if (updated.count === 0) {
          throw new PendingClaimLostError(
            "Pending conversation claim lost before failure transition"
          );
        }
        return tx.pendingConversation.findUniqueOrThrow({
          where: { id: pending.id },
        });
      });
    },

    async retirePendingConversation(input) {
      return prisma.$transaction(async (tx) => {
        await lockAndVerifyPollOwnership(tx, {
          tenantId: input.tenantId,
          runToken: input.pollRunToken,
          leaseMs: input.pollLeaseMs,
          now: input.now,
        });
        const pending = await requirePendingClaimInTx(tx, {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          ndrId: input.ndrId,
          attemptNo: input.attemptNo,
          claimToken: input.claimToken,
          now: input.now,
        });
        const status = input.status ?? "retired";
        const updated = await tx.pendingConversation.updateMany({
          where: {
            id: pending.id,
            tenantId: input.tenantId,
            status: "processing",
            claimToken: input.claimToken,
            claimLeaseExpiresAt: { gt: input.now },
          },
          data: {
            status,
            retirementReason: input.reason,
            lastError: input.reason,
            retiredAt: input.now,
            nextAttemptAt: null,
            claimToken: null,
            claimLeaseExpiresAt: null,
            updatedAt: input.now,
          },
        });
        if (updated.count === 0) {
          throw new PendingClaimLostError(
            "Pending conversation claim lost before explicit retirement"
          );
        }
        return tx.pendingConversation.findUniqueOrThrow({
          where: { id: pending.id },
        });
      });
    },

    async releasePendingConversationClaim(input) {
      await prisma.$transaction(async (tx) => {
        await lockAndVerifyPollOwnership(tx, {
          tenantId: input.tenantId,
          runToken: input.pollRunToken,
          leaseMs: input.pollLeaseMs,
          now: input.now,
        });
        const pending = await requirePendingClaimInTx(tx, {
          tenantId: input.tenantId,
          shipmentId: input.shipmentId,
          ndrId: input.ndrId,
          attemptNo: input.attemptNo,
          claimToken: input.claimToken,
          now: input.now,
        });
        const updated = await tx.pendingConversation.updateMany({
          where: {
            id: pending.id,
            tenantId: input.tenantId,
            status: "processing",
            claimToken: input.claimToken,
            claimLeaseExpiresAt: { gt: input.now },
          },
          data: {
            status: "pending",
            attemptCount: Math.max(0, pending.attemptCount - 1),
            claimToken: null,
            claimLeaseExpiresAt: null,
            nextAttemptAt: null,
            updatedAt: input.now,
          },
        });
        if (updated.count === 0) {
          throw new PendingClaimLostError(
            "Pending conversation claim lost before release"
          );
        }
      });
    },

    async ingestNdrRecord(input) {
      return prisma.$transaction(async (tx) => {
        const ingestNow = input.expectedNow ?? new Date();
        // Serialize ingestion against lease steals by taking a shared row lock on
        // the tenant checkpoint; acquiring/stealing the lock needs an exclusive
        // row lock on the same checkpoint row and therefore cannot commit between
        // ownership verification and ingestion side effects.
        if (input.expectedRunToken) {
          await lockAndVerifyPollOwnership(tx, {
            tenantId: input.tenantId,
            runToken: input.expectedRunToken,
            leaseMs: input.expectedLeaseMs ?? 5 * 60_000,
            now: ingestNow,
          });
        }

        // Serialize concurrent ingestion for the same (tenantId, awb).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.tenantId}), hashtext(${input.awb}))`;

        const existing = await tx.shipment.findFirst({
          where: {
            tenantId: input.tenantId,
            OR: [{ awb: input.awb }, { ndrId: input.ndrId }],
          },
        });

        const phoneOptOutRow = input.customerPhoneHmac
          ? await tx.optOut.findUnique({
              where: {
                tenantId_phoneHmac: {
                  tenantId: input.tenantId,
                  phoneHmac: input.customerPhoneHmac,
                },
              },
              select: { id: true },
            })
          : null;
        const globallyOptedOut = phoneOptOutRow !== null;

        if (!existing) {
          const effectiveOptedOut = input.optedOut || globallyOptedOut;
          const created = await tx.shipment.create({
            data: {
              tenantId: input.tenantId,
              awb: input.awb,
              ndrId: input.ndrId,
              brand: input.brand,
              reasonCode: input.reasonCode,
              courierRemark: input.courierRemark,
              attemptNo: input.attemptNo,
              attemptedAt: input.attemptedAt,
              paymentMode: input.paymentMode,
              codAmount: input.codAmount,
              tmsStatus: input.tmsStatus,
              customerName: input.customerName,
              customerPhoneEnc: input.customerPhoneEnc,
              customerPhoneHmac: input.customerPhoneHmac,
              addressEnc: input.addressEnc,
              city: input.city,
              pincode: input.pincode,
              preferredLanguage: input.preferredLanguage,
              optedOut: effectiveOptedOut,
            },
          });

          await tx.shipmentEvent.create({
            data: {
              tenantId: input.tenantId,
              shipmentId: created.id,
              eventType: "NDR_INGESTED",
              source: "tms_poll",
              description: `Ingested NDR (${input.reasonCode}) attempt ${input.attemptNo}`,
              metadata: {
                ndrId: input.ndrId,
                attemptNo: input.attemptNo,
                reasonCode: input.reasonCode,
                tmsStatus: input.tmsStatus,
              } as Prisma.InputJsonValue,
            },
          });

          if (effectiveOptedOut) {
            return {
              outcome: "created",
              shipment: created,
              eligibleForConversation: false,
              skipReason: "opted_out",
            };
          }
          if (isTerminalTmsStatus(created.tmsStatus)) {
            return {
              outcome: "created",
              shipment: created,
              eligibleForConversation: false,
              skipReason: `terminal_tms_status_${created.tmsStatus}`,
            };
          }
          if (!created.customerPhoneHmac) {
            return {
              outcome: "created",
              shipment: created,
              eligibleForConversation: false,
              skipReason: "missing_customer_phone",
            };
          }

          await tx.pendingConversation.upsert({
            where: {
              tenantId_shipmentId_ndrId_attemptNo: {
                tenantId: input.tenantId,
                shipmentId: created.id,
                ndrId: input.ndrId,
                attemptNo: input.attemptNo,
              },
            },
            update: {},
            create: {
              tenantId: input.tenantId,
              shipmentId: created.id,
              ndrId: input.ndrId,
              attemptNo: input.attemptNo,
              status: "pending",
            },
          });

          return {
            outcome: "created",
            shipment: created,
            eligibleForConversation: true,
          };
        }

        // Guard against stale polling data overwriting newer attempt/state.
        const isStale =
          input.attemptedAt.getTime() < existing.attemptedAt.getTime() ||
          input.attemptNo < existing.attemptNo;

        if (isStale) {
          return {
            outcome: "duplicate_ignored",
            shipment: existing,
            eligibleForConversation: false,
            skipReason: "stale_poll_data",
          };
        }

        const effectiveOptedOut =
          existing.optedOut || input.optedOut || globallyOptedOut;
        const mergedPhoneHmac = input.customerPhoneHmac ?? existing.customerPhoneHmac;
        const mergedPhoneEnc = input.customerPhoneEnc ?? existing.customerPhoneEnc;
        const mergedName = input.customerName ?? existing.customerName;
        const mergedAddressEnc = input.addressEnc ?? existing.addressEnc;
        const mergedLanguage = input.preferredLanguage ?? existing.preferredLanguage;
        const mergedRemark = input.courierRemark ?? existing.courierRemark;

        const sameNdrSnapshot =
          existing.ndrId === input.ndrId &&
          existing.attemptNo === input.attemptNo &&
          existing.attemptedAt.getTime() === input.attemptedAt.getTime() &&
          existing.tmsStatus === input.tmsStatus &&
          existing.reasonCode === input.reasonCode &&
          existing.optedOut === effectiveOptedOut &&
          existing.customerPhoneHmac === mergedPhoneHmac &&
          existing.customerName === mergedName &&
          existing.courierRemark === mergedRemark;

        const shipmentConvs = await tx.conversation.findMany({
          where: {
            tenantId: input.tenantId,
            shipmentId: existing.id,
          },
          select: {
            id: true,
            state: true,
            ndrId: true,
            attemptNo: true,
            startedAt: true,
            updatedAt: true,
          },
        });
        const sortedConvs = [...shipmentConvs].sort(
          compareConversationsDeterministic
        );
        const activeConv =
          sortedConvs.find((c) => !TERMINAL_STATES.includes(c.state)) ?? null;
        const attemptConv =
          sortedConvs.find(
            (c) => c.ndrId === input.ndrId && c.attemptNo === input.attemptNo
          ) ?? null;
        const latestConv = sortedConvs[0] ?? null;

        const existingPending = await tx.pendingConversation.findUnique({
          where: {
            tenantId_shipmentId_ndrId_attemptNo: {
              tenantId: input.tenantId,
              shipmentId: existing.id,
              ndrId: input.ndrId,
              attemptNo: input.attemptNo,
            },
          },
        });

        const retireWaitingPending = async (reason: string) => {
          if (
            existingPending &&
            (existingPending.status === "pending" ||
              existingPending.status === "retry_wait")
          ) {
            await tx.pendingConversation.updateMany({
              where: {
                id: existingPending.id,
                status: { in: ["pending", "retry_wait"] },
              },
              data: {
                status: "retired",
                retirementReason: reason,
                lastError: reason,
                retiredAt: ingestNow,
                nextAttemptAt: null,
                claimToken: null,
                claimLeaseExpiresAt: null,
                updatedAt: ingestNow,
              },
            });
          }
        };

        const evaluateExistingEligibility = async (
          tmsStatusValue: string,
          forSameSnapshot: boolean
        ): Promise<{ eligible: boolean; skipReason?: string }> => {
          const baseBlockedReason = effectiveOptedOut
            ? "opted_out"
            : isTerminalTmsStatus(tmsStatusValue)
              ? `terminal_tms_status_${tmsStatusValue}`
              : !mergedPhoneHmac
                ? "missing_customer_phone"
                : null;

          if (attemptConv && attemptConv.state !== "NDR_RECEIVED") {
            await retireWaitingPending(
              activeConv?.id === attemptConv.id
                ? "active_conversation_exists"
                : `terminal_conversation_${attemptConv.state}`
            );
            return {
              eligible: false,
              skipReason:
                activeConv?.id === attemptConv.id
                  ? "active_conversation_exists"
                  : `terminal_conversation_${attemptConv.state}`,
            };
          }

          const isRecoveringIncompleteInit =
            activeConv !== null &&
            activeConv.state === "NDR_RECEIVED" &&
            existingPending?.status === "pending";

          if (
            activeConv &&
            activeConv.state === "NDR_RECEIVED" &&
            existingPending &&
            (existingPending.status === "retry_wait" ||
              existingPending.status === "processing")
          ) {
            return {
              eligible: false,
              skipReason: "pending_conversation_in_progress",
            };
          }

          if (activeConv && !isRecoveringIncompleteInit) {
            await retireWaitingPending("active_conversation_exists");
            return {
              eligible: false,
              skipReason: "active_conversation_exists",
            };
          }

          const isNewNdrAfterResolved =
            latestConv !== null &&
            latestConv.state === "RESOLVED" &&
            (latestConv.ndrId !== null && latestConv.attemptNo !== null
              ? latestConv.ndrId !== input.ndrId &&
                input.attemptNo > latestConv.attemptNo
              : (existing.ndrId !== input.ndrId &&
                  input.attemptNo > existing.attemptNo) ||
                existingPending?.status === "pending");

          if (latestConv && !isNewNdrAfterResolved && !isRecoveringIncompleteInit) {
            await retireWaitingPending(
              `terminal_conversation_${latestConv.state}`
            );
            return {
              eligible: false,
              skipReason: `terminal_conversation_${latestConv.state}`,
            };
          }

          if (baseBlockedReason) {
            await retireWaitingPending(baseBlockedReason);
            return {
              eligible: false,
              skipReason: baseBlockedReason,
            };
          }

          if (existingPending?.status === "completed") {
            return {
              eligible: false,
              skipReason: "duplicate_ndr_event",
            };
          }
          if (existingPending?.status === "retired") {
            return {
              eligible: false,
              skipReason: existingPending.retirementReason ?? "pending_retired",
            };
          }
          if (existingPending?.status === "dead_letter") {
            return {
              eligible: false,
              skipReason: "pending_dead_letter",
            };
          }
          if (existingPending?.status === "processing") {
            return {
              eligible: false,
              skipReason: "pending_conversation_in_progress",
            };
          }
          if (existingPending?.status === "retry_wait") {
            return {
              eligible: false,
              skipReason: "pending_conversation_in_progress",
            };
          }

          if (forSameSnapshot) {
            // If another concurrent ingest just queued this exact attempt milliseconds ago
            // with no recorded failure yet, avoid double-triggering in the same instant.
            const pendingAgeMs = existingPending
              ? ingestNow.getTime() - existingPending.updatedAt.getTime()
              : Number.POSITIVE_INFINITY;
            if (
              existingPending?.status === "pending" &&
              existingPending.lastError === null &&
              !isRecoveringIncompleteInit &&
              pendingAgeMs < 5_000
            ) {
              return {
                eligible: false,
                skipReason: "pending_conversation_in_progress",
              };
            }
          }

          await tx.pendingConversation.upsert({
            where: {
              tenantId_shipmentId_ndrId_attemptNo: {
                tenantId: input.tenantId,
                shipmentId: existing.id,
                ndrId: input.ndrId,
                attemptNo: input.attemptNo,
              },
            },
            update: {},
            create: {
              tenantId: input.tenantId,
              shipmentId: existing.id,
              ndrId: input.ndrId,
              attemptNo: input.attemptNo,
              status: "pending",
            },
          });

          return { eligible: true };
        };

        if (sameNdrSnapshot) {
          const decision = await evaluateExistingEligibility(existing.tmsStatus, true);
          return {
            outcome: "duplicate_ignored",
            shipment: existing,
            eligibleForConversation: decision.eligible,
            ...(decision.eligible
              ? {}
              : { skipReason: decision.skipReason ?? "duplicate_ndr_event" }),
          };
        }

        const updated = await tx.shipment.update({
          where: { id: existing.id },
          data: {
            ndrId: input.ndrId,
            brand: input.brand || existing.brand,
            reasonCode: input.reasonCode,
            courierRemark: mergedRemark,
            attemptNo: input.attemptNo,
            attemptedAt: input.attemptedAt,
            paymentMode: input.paymentMode || existing.paymentMode,
            codAmount: Number.isFinite(input.codAmount)
              ? input.codAmount
              : existing.codAmount,
            tmsStatus: input.tmsStatus,
            customerName: mergedName,
            customerPhoneEnc: mergedPhoneEnc,
            customerPhoneHmac: mergedPhoneHmac,
            addressEnc: mergedAddressEnc,
            city: input.city || existing.city,
            pincode: input.pincode || existing.pincode,
            preferredLanguage: mergedLanguage,
            optedOut: effectiveOptedOut,
          },
        });

        await tx.shipmentEvent.create({
          data: {
            tenantId: input.tenantId,
            shipmentId: updated.id,
            eventType: "NDR_UPDATED",
            source: "tms_poll",
            description: `Updated NDR (${input.reasonCode}) attempt ${input.attemptNo}`,
            metadata: {
              ndrId: input.ndrId,
              attemptNo: input.attemptNo,
              reasonCode: input.reasonCode,
              tmsStatus: input.tmsStatus,
            } as Prisma.InputJsonValue,
          },
        });

        const decision = await evaluateExistingEligibility(updated.tmsStatus, false);
        return {
          outcome: "updated",
          shipment: updated,
          eligibleForConversation: decision.eligible,
          ...(decision.eligible ? {} : { skipReason: decision.skipReason }),
        };
      });
    },
  };
}
