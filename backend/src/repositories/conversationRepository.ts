import crypto from "node:crypto";
import {
  Prisma,
  type Conversation,
  type ConversationState,
  type MessageDirection,
  type Outcome,
  type OutcomeType,
  type PrismaClient,
  type SenderType,
  type Shipment,
} from "@prisma/client";
import {
  assertSafeConversationLeaseMs,
  computeConversationLeaseMs,
} from "../config/env.js";
import type { SupportedLanguage } from "../domain/intents.js";
import { TERMINAL_STATES } from "../domain/stateMachine.js";
import {
  ConflictError,
  NotFoundError,
  PendingClaimLostError,
  PendingIdentityMismatchError,
  PollLockLostError,
} from "../utils/errors.js";
import { sanitizeString } from "../utils/logger.js";
import {
  lockAndVerifyPollOwnership,
  resolvePollFenceNow,
} from "./pollOwnership.js";

export interface PollFenceInput {
  runToken: string;
  leaseMs: number;
  now?: Date;
  nowFn?: () => Date;
}

export interface PendingClaimInput {
  claimToken: string;
  ndrId: string;
  attemptNo: number;
  shipmentId: string;
}

export interface PendingCompletionInput extends PendingClaimInput {
  leaseMs: number;
  now?: Date;
}

async function verifyPendingClaimInTx(
  tx: Prisma.TransactionClient,
  params: {
    tenantId: string;
    shipmentId: string;
    ndrId: string;
    attemptNo: number;
    claimToken: string;
    now: Date;
  }
): Promise<{ id: string }> {
  const pending = await tx.pendingConversation.findFirst({
    where: {
      tenantId: params.tenantId,
      shipmentId: params.shipmentId,
      ndrId: params.ndrId,
      attemptNo: params.attemptNo,
      status: "processing",
      claimToken: params.claimToken,
      claimLeaseExpiresAt: { gt: params.now },
    },
    select: { id: true },
  });
  if (!pending) {
    throw new PendingClaimLostError(
      "Pending conversation claim lost or expired; refusing side effects"
    );
  }
  const shipment = await tx.shipment.findFirst({
    where: { id: params.shipmentId, tenantId: params.tenantId },
    select: { ndrId: true, attemptNo: true },
  });
  if (
    !shipment ||
    shipment.ndrId !== params.ndrId ||
    shipment.attemptNo !== params.attemptNo
  ) {
    throw new PendingIdentityMismatchError(
      "Shipment no longer matches the pending conversation identity"
    );
  }
  return pending;
}

export interface NewMessageRecord {
  inboundMessageId?: string | null;
  direction: MessageDirection;
  senderType: SenderType;
  redactedText: string;
  language?: SupportedLanguage | null;
  llmTokensIn?: number | null;
  llmTokensOut?: number | null;
  llmCostInr?: number | null;
}

export interface NewOutcomeRecord {
  id?: string;
  outcomeType: OutcomeType;
  payload: Record<string, unknown>;
  validationStatus: string;
  confirmedAt?: Date | null;
}

export interface NewShipmentEventRecord {
  eventType: string;
  source: "orchestrator" | "operator";
  description: string;
  metadata?: Record<string, unknown>;
}

export interface CommitTurnInput {
  tenantId: string;
  conversationId: string;
  claimToken: string;
  expectedVersion: number;
  nextState: ConversationState;
  language?: SupportedLanguage | null;
  pendingAction?: Record<string, unknown> | null;
  reminderSentAt?: Date | null;
  humanTakeoverAt?: Date | null;
  takenOverBy?: string | null;
  resolvedAt?: Date | null;
  messages: NewMessageRecord[];
  outcome?: NewOutcomeRecord;
  events?: NewShipmentEventRecord[];
  /**
   * Only set by the turn that records the customer's explicit opt-out. It permits
   * that turn's opt-out confirmation while every other outbound turn remains
   * suppressed when the phone HMAC is globally opted out.
   */
  allowOptOutConfirmation?: boolean;
  /** True only for the turn that commits the initial opening outbound message. */
  openingMessageCommit?: boolean;
  /** Optional poll-lease fence checked inside this transaction. */
  pollFence?: PollFenceInput;
  /** Optional pending-outbox claim completed atomically with the opening commit. */
  pendingCompletion?: PendingCompletionInput;
}

export const DEFAULT_PROCESSING_LEASE_MS = computeConversationLeaseMs({});

export interface PrismaConversationRepositoryOptions {
  leaseMs?: number;
  defaultLeaseMs?: number;
}

export interface ConversationRepository {
  getShipment(tenantId: string, shipmentId: string): Promise<Shipment | null>;
  getConversation(tenantId: string, conversationId: string): Promise<Conversation | null>;
  findActiveByShipment(tenantId: string, shipmentId: string): Promise<Conversation | null>;
  findConversationByNdrAttempt?(
    tenantId: string,
    shipmentId: string,
    ndrId: string,
    attemptNo: number
  ): Promise<Conversation | null>;
  createConversation(input: {
    tenantId: string;
    shipmentId: string;
    ndrId?: string | null;
    attemptNo?: number | null;
    state: ConversationState;
    language?: SupportedLanguage | null;
    pollFence?: PollFenceInput;
    pendingClaim?: PendingClaimInput;
  }): Promise<Conversation>;
  isOptedOut(tenantId: string, phoneHmac: string): Promise<boolean>;
  recordOptOut(input: {
    tenantId: string;
    phoneHmac: string;
    shipmentId: string;
    conversationId: string;
    source: string;
  }): Promise<void>;
  hasInboundMessage(conversationId: string, inboundMessageId: string): Promise<boolean>;
  claimProcessing(
    tenantId: string,
    conversationId: string,
    claimToken?: string,
    leaseMs?: number,
    options?: {
      pollFence?: PollFenceInput;
      pendingClaim?: PendingClaimInput;
      now?: Date;
    }
  ): Promise<{ conversation: Conversation; claimToken: string }>;
  renewClaim?(
    tenantId: string,
    conversationId: string,
    claimToken: string
  ): Promise<void>;
  releaseClaim(
    tenantId: string,
    conversationId: string,
    claimToken: string
  ): Promise<void>;
  listEligibleReminderCandidates?(params: {
    tenantId: string;
    reminderBefore: Date;
    escalationBefore: Date;
    limit: number;
  }): Promise<Array<{ id: string; state: ConversationState }>>;
  commitTurn(input: CommitTurnInput): Promise<{
    conversation: Conversation;
    outcome?: Outcome;
    outboundSuppressed?: boolean;
  }>;
}

function isPrismaUniqueError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

export function createPrismaConversationRepository(
  prisma: PrismaClient,
  options: PrismaConversationRepositoryOptions = {}
): ConversationRepository {
  const defaultLeaseMs = assertSafeConversationLeaseMs(
    options.leaseMs ?? options.defaultLeaseMs ?? computeConversationLeaseMs({})
  );

  return {
    async getShipment(tenantId, shipmentId) {
      return prisma.shipment.findFirst({
        where: { id: shipmentId, tenantId },
      });
    },

    async getConversation(tenantId, conversationId) {
      return prisma.conversation.findFirst({
        where: { id: conversationId, tenantId },
      });
    },

    async findActiveByShipment(tenantId, shipmentId) {
      return prisma.conversation.findFirst({
        where: {
          tenantId,
          shipmentId,
          state: { notIn: [...TERMINAL_STATES] },
        },
      });
    },

    async findConversationByNdrAttempt(tenantId, shipmentId, ndrId, attemptNo) {
      return prisma.conversation.findFirst({
        where: {
          tenantId,
          shipmentId,
          ndrId,
          attemptNo,
        },
      });
    },

    async createConversation(input) {
      try {
        const createInTx = async (tx: Prisma.TransactionClient) => {
          const now = resolvePollFenceNow(input.pollFence);
          if (input.pollFence) {
            await lockAndVerifyPollOwnership(tx, {
              tenantId: input.tenantId,
              runToken: input.pollFence.runToken,
              leaseMs: input.pollFence.leaseMs,
              now,
            });
          }
          if (input.pendingClaim) {
            const claim = input.pendingClaim;
            if (claim.shipmentId !== input.shipmentId) {
              throw new PendingIdentityMismatchError(
                "Conversation shipment does not match the pending claim"
              );
            }
            await verifyPendingClaimInTx(tx, {
              tenantId: input.tenantId,
              shipmentId: claim.shipmentId,
              ndrId: claim.ndrId,
              attemptNo: claim.attemptNo,
              claimToken: claim.claimToken,
              now,
            });
            if (
              (input.ndrId ?? null) !== claim.ndrId ||
              input.attemptNo !== claim.attemptNo
            ) {
              throw new PendingIdentityMismatchError(
                "Conversation NDR attempt does not match the pending claim"
              );
            }
          }
          return tx.conversation.create({
            data: {
              tenantId: input.tenantId,
              shipmentId: input.shipmentId,
              ndrId: input.ndrId ?? null,
              attemptNo: input.attemptNo ?? null,
              state: input.state,
              language: input.language ?? null,
            },
          });
        };

        if (input.pollFence || input.pendingClaim) {
          return await prisma.$transaction(createInTx);
        }
        return await createInTx(prisma);
      } catch (err) {
        if (isPrismaUniqueError(err)) {
          throw new ConflictError(
            "An active or identical NDR attempt conversation already exists for this shipment"
          );
        }
        throw err;
      }
    },

    async isOptedOut(tenantId, phoneHmac) {
      const row = await prisma.optOut.findUnique({
        where: { tenantId_phoneHmac: { tenantId, phoneHmac } },
      });
      return row !== null;
    },

    async recordOptOut(input) {
      await prisma.$transaction(async (tx) => {
        // Serialize global opt-out with every final outbound commit for the same
        // (tenantId, phoneHmac), without holding any transaction lock across I/O.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.tenantId}), hashtext(${input.phoneHmac}))`;
        await tx.optOut.upsert({
          where: {
            tenantId_phoneHmac: {
              tenantId: input.tenantId,
              phoneHmac: input.phoneHmac,
            },
          },
          update: {
            shipmentId: input.shipmentId,
            conversationId: input.conversationId,
            source: input.source,
          },
          create: {
            tenantId: input.tenantId,
            phoneHmac: input.phoneHmac,
            shipmentId: input.shipmentId,
            conversationId: input.conversationId,
            source: input.source,
          },
        });
        await tx.shipment.updateMany({
          where: {
            tenantId: input.tenantId,
            customerPhoneHmac: input.phoneHmac,
          },
          data: { optedOut: true },
        });
      });
    },

    async hasInboundMessage(conversationId, inboundMessageId) {
      const existing = await prisma.message.findUnique({
        where: {
          conversationId_inboundMessageId: {
            conversationId,
            inboundMessageId,
          },
        },
      });
      return existing !== null;
    },

    async claimProcessing(
      tenantId,
      conversationId,
      claimToken = crypto.randomUUID(),
      leaseMs = defaultLeaseMs,
      options
    ) {
      const safeLeaseMs = assertSafeConversationLeaseMs(leaseMs);
      const now =
        options?.now ??
        (options?.pollFence ? resolvePollFenceNow(options.pollFence) : new Date());
      const leaseCutoff = new Date(now.getTime() - safeLeaseMs);

      const performClaim = async (tx: Prisma.TransactionClient) => {
        if (options?.pollFence) {
          await lockAndVerifyPollOwnership(tx, {
            tenantId,
            runToken: options.pollFence.runToken,
            leaseMs: options.pollFence.leaseMs,
            now,
          });
        }
        if (options?.pendingClaim) {
          const claim = options.pendingClaim;
          await verifyPendingClaimInTx(tx, {
            tenantId,
            shipmentId: claim.shipmentId,
            ndrId: claim.ndrId,
            attemptNo: claim.attemptNo,
            claimToken: claim.claimToken,
            now,
          });
          const convIdentity = await tx.conversation.findFirst({
            where: { id: conversationId, tenantId },
            select: { shipmentId: true, ndrId: true, attemptNo: true },
          });
          if (
            !convIdentity ||
            convIdentity.shipmentId !== claim.shipmentId ||
            convIdentity.ndrId !== claim.ndrId ||
            convIdentity.attemptNo !== claim.attemptNo
          ) {
            throw new PendingIdentityMismatchError(
              "Conversation does not match the claimed pending NDR attempt"
            );
          }
        }

        const updated = await tx.conversation.updateMany({
          where: {
            id: conversationId,
            tenantId,
            OR: [
              { processingToken: null },
              { processingClaimedAt: { lt: leaseCutoff } },
            ],
          },
          data: {
            processingToken: claimToken,
            processingClaimedAt: now,
            version: { increment: 1 },
          },
        });

        if (updated.count === 0) {
          const exists = await tx.conversation.findFirst({
            where: { id: conversationId, tenantId },
            select: { id: true },
          });
          if (!exists) {
            throw new NotFoundError("Conversation not found");
          }
          throw new ConflictError(
            "Conversation is currently processing another message"
          );
        }

        const conversation = await tx.conversation.findFirst({
          where: { id: conversationId, tenantId, processingToken: claimToken },
        });
        if (!conversation) {
          throw new ConflictError("Failed to read claimed conversation");
        }
        return { conversation, claimToken };
      };

      if (options?.pollFence || options?.pendingClaim) {
        return await prisma.$transaction(performClaim);
      }
      return await performClaim(prisma);
    },

    async renewClaim(tenantId, conversationId, claimToken) {
      const updated = await prisma.conversation.updateMany({
        where: {
          id: conversationId,
          tenantId,
          processingToken: claimToken,
        },
        data: {
          processingClaimedAt: new Date(),
        },
      });
      if (updated.count === 0) {
        throw new ConflictError("Processing lease lost; claim is no longer active");
      }
    },

    async releaseClaim(tenantId, conversationId, claimToken) {
      await prisma.conversation.updateMany({
        where: {
          id: conversationId,
          tenantId,
          processingToken: claimToken,
        },
        data: {
          processingToken: null,
          processingClaimedAt: null,
        },
      });
    },

    async listEligibleReminderCandidates(params) {
      const staleClaimCutoff = new Date(Date.now() - defaultLeaseMs);
      return prisma.conversation.findMany({
        where: {
          tenantId: params.tenantId,
          humanTakeoverAt: null,
          shipment: {
            optedOut: false,
          },
          OR: [
            { processingToken: null },
            { processingClaimedAt: { lt: staleClaimCutoff } },
          ],
          AND: [
            {
              OR: [
                {
                  state: { in: ["CONTACTED", "WAITING_CUSTOMER"] },
                  reminderSentAt: null,
                  updatedAt: { lte: params.reminderBefore },
                },
                {
                  state: "REMINDER_SENT",
                  reminderSentAt: { not: null, lte: params.escalationBefore },
                },
              ],
            },
          ],
        },
        orderBy: { updatedAt: "asc" },
        take: Math.max(1, Math.min(100, params.limit)),
        select: { id: true, state: true },
      });
    },

    async commitTurn(input) {
      return prisma.$transaction(async (tx) => {
        const fenceNow = input.pollFence
          ? resolvePollFenceNow(input.pollFence)
          : (input.pendingCompletion?.now ?? new Date());
        if (input.pollFence) {
          await lockAndVerifyPollOwnership(tx, {
            tenantId: input.tenantId,
            runToken: input.pollFence.runToken,
            leaseMs: input.pollFence.leaseMs,
            now: fenceNow,
          });
        }
        if (input.pendingCompletion && !input.pollFence) {
          throw new PendingClaimLostError(
            "Pending completion requires poll ownership fencing"
          );
        }

        const current = await tx.conversation.findFirst({
          where: { id: input.conversationId, tenantId: input.tenantId },
          select: {
            id: true,
            state: true,
            shipmentId: true,
            ndrId: true,
            attemptNo: true,
          },
        });
        if (!current) {
          throw new NotFoundError("Conversation not found");
        }

        if (input.pendingCompletion) {
          const pc = input.pendingCompletion;
          if (
            input.openingMessageCommit !== true ||
            current.shipmentId !== pc.shipmentId ||
            current.ndrId !== pc.ndrId ||
            current.attemptNo !== pc.attemptNo
          ) {
            throw new PendingIdentityMismatchError(
              "Conversation does not match the pending NDR attempt being completed"
            );
          }
          await verifyPendingClaimInTx(tx, {
            tenantId: input.tenantId,
            shipmentId: pc.shipmentId,
            ndrId: pc.ndrId,
            attemptNo: pc.attemptNo,
            claimToken: pc.claimToken,
            now: fenceNow,
          });
        }

        const shipment = await tx.shipment.findFirst({
          where: { id: current.shipmentId, tenantId: input.tenantId },
          select: {
            customerPhoneHmac: true,
            ndrId: true,
            attemptNo: true,
          },
        });
        const phoneHmac = shipment?.customerPhoneHmac ?? null;

        if (phoneHmac) {
          // Same lock key as recordOptOut. The final outbound commit is atomic
          // relative to global opt-out for this phone identity.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.tenantId}), hashtext(${phoneHmac}))`;
        }

        const optedOut =
          phoneHmac !== null &&
          (await tx.optOut.findUnique({
            where: {
              tenantId_phoneHmac: {
                tenantId: input.tenantId,
                phoneHmac,
              },
            },
            select: { id: true },
          })) !== null;

        const allowExplicitOptOutConfirmation =
          input.allowOptOutConfirmation === true &&
          input.nextState === "OPTED_OUT" &&
          input.messages.every(
            (message) =>
              message.direction === "inbound" ||
              message.direction === "outbound"
          );

        const suppressAllOutbound =
          optedOut && !allowExplicitOptOutConfirmation;

        let effectiveNextState = input.nextState;
        let effectivePendingAction = input.pendingAction;
        let effectiveResolvedAt = input.resolvedAt;
        let effectiveMessages = input.messages;

        if (suppressAllOutbound) {
          effectiveMessages = input.messages.filter(
            (message) => message.direction !== "outbound"
          );
          // Preserve an already-terminal state; otherwise every active
          // conversation for this phone converges to OPTED_OUT.
          if (!TERMINAL_STATES.includes(current.state)) {
            effectiveNextState = "OPTED_OUT";
            effectivePendingAction = null;
            effectiveResolvedAt = input.resolvedAt ?? new Date();
          } else {
            // Preserve terminal state and its already-persisted fields.
            effectiveNextState = current.state;
            effectivePendingAction = undefined;
            effectiveResolvedAt = undefined;
          }
        }

        const updatedCount = await tx.conversation.updateMany({
          where: {
            id: input.conversationId,
            tenantId: input.tenantId,
            processingToken: input.claimToken,
            version: input.expectedVersion,
          },
          data: {
            state: effectiveNextState,
            ...(input.language !== undefined ? { language: input.language } : {}),
            ...(effectivePendingAction !== undefined
              ? {
                  pendingAction:
                    effectivePendingAction === null
                      ? Prisma.DbNull
                      : (effectivePendingAction as Prisma.InputJsonValue),
                }
              : {}),
            ...(input.reminderSentAt !== undefined
              ? { reminderSentAt: input.reminderSentAt }
              : {}),
            ...(input.humanTakeoverAt !== undefined
              ? { humanTakeoverAt: input.humanTakeoverAt }
              : {}),
            ...(input.takenOverBy !== undefined
              ? { takenOverBy: input.takenOverBy }
              : {}),
            ...(effectiveResolvedAt !== undefined
              ? { resolvedAt: effectiveResolvedAt }
              : {}),
            processingToken: null,
            processingClaimedAt: null,
            version: { increment: 1 },
          },
        });

        if (updatedCount.count === 0) {
          throw new ConflictError(
            "Concurrent conversation state modification detected"
          );
        }

        if (effectiveMessages.length > 0) {
          const latest = await tx.message.findFirst({
            where: { conversationId: input.conversationId },
            orderBy: { seq: "desc" },
            select: { seq: true },
          });
          let nextSeq = (latest?.seq ?? 0) + 1;

          for (const msg of effectiveMessages) {
            try {
              await tx.message.create({
                data: {
                  tenantId: input.tenantId,
                  conversationId: input.conversationId,
                  seq: nextSeq,
                  inboundMessageId: msg.inboundMessageId ?? null,
                  direction: msg.direction,
                  senderType: msg.senderType,
                  redactedText: sanitizeString(msg.redactedText),
                  language: msg.language ?? null,
                  ...(msg.llmTokensIn !== undefined ? { llmTokensIn: msg.llmTokensIn } : {}),
                  ...(msg.llmTokensOut !== undefined ? { llmTokensOut: msg.llmTokensOut } : {}),
                  ...(msg.llmCostInr !== undefined && msg.llmCostInr !== null
                    ? { llmCostInr: new Prisma.Decimal(msg.llmCostInr.toFixed(4)) }
                    : {}),
                },
              });
              nextSeq += 1;
            } catch (err) {
              if (isPrismaUniqueError(err)) {
                throw new ConflictError("Duplicate message sequence or inbound ID");
              }
              throw err;
            }
          }
        }

        let createdOutcome: Outcome | undefined;
        if (input.outcome) {
          createdOutcome = await tx.outcome.create({
            data: {
              ...(input.outcome.id ? { id: input.outcome.id } : {}),
              tenantId: input.tenantId,
              conversationId: input.conversationId,
              outcomeType: input.outcome.outcomeType,
              payload: input.outcome.payload as Prisma.InputJsonValue,
              validationStatus: input.outcome.validationStatus,
              confirmedAt: input.outcome.confirmedAt ?? null,
            },
          });
        }

        if (input.events && input.events.length > 0) {
          const convRow = await tx.conversation.findFirstOrThrow({
            where: { id: input.conversationId, tenantId: input.tenantId },
            select: { shipmentId: true },
          });
          for (const ev of input.events) {
            await tx.shipmentEvent.create({
              data: {
                tenantId: input.tenantId,
                shipmentId: convRow.shipmentId,
                eventType: ev.eventType,
                source: ev.source,
                description: sanitizeString(ev.description),
                ...(ev.metadata
                  ? { metadata: ev.metadata as Prisma.InputJsonValue }
                  : {}),
              },
            });
          }
        }

        if (suppressAllOutbound && effectiveNextState !== input.nextState) {
          await tx.shipmentEvent.create({
            data: {
              tenantId: input.tenantId,
              shipmentId: current.shipmentId,
              eventType: "OUTBOUND_SUPPRESSED_GLOBAL_OPT_OUT",
              source: "orchestrator",
              description: `Suppressed outbound turn under global opt-out; converged state to ${effectiveNextState}`,
              metadata: {
                requestedNextState: input.nextState,
                persistedState: effectiveNextState,
              } as Prisma.InputJsonValue,
            },
          });
        }

        const openedOutbound =
          input.openingMessageCommit === true &&
          effectiveMessages.some((message) => message.direction === "outbound");

        if (input.pendingCompletion) {
          const pc = input.pendingCompletion;
          if (!suppressAllOutbound) {
            if (!openedOutbound || effectiveNextState === "NDR_RECEIVED") {
              throw new ConflictError(
                "Pending completion requires a committed opening message"
              );
            }
            const completed = await tx.pendingConversation.updateMany({
              where: {
                tenantId: input.tenantId,
                shipmentId: pc.shipmentId,
                ndrId: pc.ndrId,
                attemptNo: pc.attemptNo,
                status: "processing",
                claimToken: pc.claimToken,
                claimLeaseExpiresAt: { gt: fenceNow },
              },
              data: {
                status: "completed",
                completedAt: fenceNow,
                lastError: null,
                claimToken: null,
                claimLeaseExpiresAt: null,
                nextAttemptAt: null,
              },
            });
            if (completed.count === 0) {
              throw new PendingClaimLostError(
                "Pending conversation claim lost before atomic completion"
              );
            }
          } else {
            const retired = await tx.pendingConversation.updateMany({
              where: {
                tenantId: input.tenantId,
                shipmentId: pc.shipmentId,
                ndrId: pc.ndrId,
                attemptNo: pc.attemptNo,
                status: "processing",
                claimToken: pc.claimToken,
                claimLeaseExpiresAt: { gt: fenceNow },
              },
              data: {
                status: "retired",
                retirementReason: "suppressed_opted_out",
                lastError: "suppressed_opted_out",
                retiredAt: fenceNow,
                claimToken: null,
                claimLeaseExpiresAt: null,
                nextAttemptAt: null,
              },
            });
            if (retired.count === 0) {
              throw new PendingClaimLostError(
                "Pending conversation claim lost before opt-out retirement"
              );
            }
          }
        } else if (
          input.openingMessageCommit === true &&
          !suppressAllOutbound &&
          openedOutbound &&
          effectiveNextState !== "NDR_RECEIVED" &&
          current.ndrId &&
          current.attemptNo !== null &&
          shipment &&
          shipment.ndrId === current.ndrId &&
          shipment.attemptNo === current.attemptNo
        ) {
          // Non-poller opening path: still require a matching conversation and
          // committed opening message before advancing a waiting pending row.
          await tx.pendingConversation.updateMany({
            where: {
              tenantId: input.tenantId,
              shipmentId: current.shipmentId,
              ndrId: current.ndrId,
              attemptNo: current.attemptNo,
              status: { in: ["pending", "retry_wait"] },
            },
            data: {
              status: "completed",
              completedAt: fenceNow,
              lastError: null,
              claimToken: null,
              claimLeaseExpiresAt: null,
              nextAttemptAt: null,
            },
          });
        }

        const updatedConversation = await tx.conversation.findFirstOrThrow({
          where: { id: input.conversationId, tenantId: input.tenantId },
        });

        return {
          conversation: updatedConversation,
          outcome: createdOutcome,
          ...(suppressAllOutbound ? { outboundSuppressed: true } : {}),
        };
      });
    },
  };
}
