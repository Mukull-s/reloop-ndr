import crypto from "node:crypto";
import {
  ConflictError,
  PendingClaimLostError,
  PendingIdentityMismatchError,
  PollLockLostError,
  ShutdownRequestedError,
} from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import {
  computeKeyedHmac,
  encryptPiiIfConfigured,
  normalizePhoneForHmac,
} from "../utils/pii.js";
import type { NdrIngestionRepository } from "../repositories/ndrIngestionRepository.js";
import type { ConversationEngine } from "./conversationEngine.js";
import type { TmsClient } from "../tms/client.js";
import { TmsError } from "../tms/errors.js";
import type { TmsNdrItem, TmsShipmentResponse } from "../tms/schemas.js";

export interface PollCycleMetrics {
  tenantId: string;
  status:
    | "completed"
    | "skipped_running"
    | "skipped_backoff"
    | "partial_failure"
    | "failed"
    | "stopped";
  startedAt: string;
  completedAt: string;
  durationMs: number;
  pagesFetched: number;
  recordsReceived: number;
  shipmentsCreated: number;
  shipmentsUpdated: number;
  duplicatesIgnored: number;
  conversationsCreated: number;
  ineligibleSkipped: number;
  recordsFailed: number;
  retryOrRateLimitEvents: number;
  lastCompletedPage: number;
  watermarkAttemptedAt: string | null;
  lastErrorCode?: string;
}

export interface NdrIngestionServiceDeps {
  repository: NdrIngestionRepository;
  tmsClient: TmsClient;
  conversationEngine: ConversationEngine;
  logger?: Logger;
  piiEncryptionKey?: string;
  piiHmacKey?: string;
  maxPagesPerSweep?: number;
  staleRunningLeaseMs?: number;
  heartbeatIntervalMs?: number;
  pendingClaimLeaseMs?: number;
  maxPendingAttempts?: number;
  now?: () => Date;
}

function parseAttemptedAtOrThrow(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Invalid attempted_at timestamp");
  }
  return parsed;
}

function mapTmsStatus(
  itemStatus: string | undefined,
  shipmentLookup: TmsShipmentResponse | null
): string {
  if (shipmentLookup?.status && shipmentLookup.status.trim()) {
    return shipmentLookup.status.trim();
  }
  if (!itemStatus) {
    return "NDR";
  }
  const normalized = itemStatus.trim().toUpperCase();
  if (normalized === "OPEN") {
    return "NDR";
  }
  return normalized;
}

const TERMINAL_TMS_STATUSES = new Set([
  "DELIVERED",
  "RTO_CONFIRMED",
  "RTO",
  "CANCELLED",
  "CLOSED",
  "REATTEMPT_SCHEDULED",
]);

function isTerminalTmsStatus(status: string | undefined | null): boolean {
  if (!status) return false;
  return TERMINAL_TMS_STATUSES.has(status.trim().toUpperCase());
}

function normalizeTmsStatus(status: string): string {
  return status.trim().toUpperCase();
}

function needsShipmentLookup(item: TmsNdrItem): boolean {
  return (
    !item.brand?.trim() ||
    !item.payment_mode?.trim() ||
    !item.address?.city?.trim() ||
    !item.address?.pincode?.trim()
  );
}

export class NdrIngestionService {
  private readonly repo: NdrIngestionRepository;
  private readonly tmsClient: TmsClient;
  private readonly conversationEngine: ConversationEngine;
  private readonly logger?: Logger;
  private readonly piiEncryptionKey?: string;
  private readonly piiHmacKey?: string;
  private readonly maxPagesPerSweep: number;
  private readonly staleRunningLeaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pendingClaimLeaseMs: number;
  private readonly maxPendingAttempts: number;
  private readonly nowFn: () => Date;
  private readonly inFlightTenants = new Set<string>();
  private aggregateMetrics = {
    cyclesCompleted: 0,
    cyclesFailed: 0,
    recordsReceived: 0,
    shipmentsCreated: 0,
    shipmentsUpdated: 0,
    duplicatesIgnored: 0,
    conversationsCreated: 0,
    ineligibleSkipped: 0,
    recordsFailed: 0,
    retryOrRateLimitEvents: 0,
  };

  constructor(deps: NdrIngestionServiceDeps) {
    this.repo = deps.repository;
    this.tmsClient = deps.tmsClient;
    this.conversationEngine = deps.conversationEngine;
    this.logger = deps.logger;
    this.piiEncryptionKey = deps.piiEncryptionKey;
    this.piiHmacKey = deps.piiHmacKey;
    this.maxPagesPerSweep = Math.max(1, deps.maxPagesPerSweep ?? 200);
    this.staleRunningLeaseMs = deps.staleRunningLeaseMs ?? 5 * 60_000;
    const defaultHeartbeatMs = Math.max(
      20,
      Math.min(90_000, Math.floor(this.staleRunningLeaseMs / 3))
    );
    this.heartbeatIntervalMs = Math.max(
      1,
      deps.heartbeatIntervalMs ?? defaultHeartbeatMs
    );
    this.pendingClaimLeaseMs = Math.max(
      50,
      deps.pendingClaimLeaseMs ?? this.staleRunningLeaseMs
    );
    this.maxPendingAttempts = Math.max(1, deps.maxPendingAttempts ?? 5);
    this.nowFn = deps.now ?? (() => new Date());
  }

  public getMetricsSnapshot() {
    return { ...this.aggregateMetrics };
  }

  public async pollOnce(params: {
    tenantId: string;
    apiKey: string;
    pageSize?: number;
    shouldStop?: () => boolean;
  }): Promise<PollCycleMetrics> {
    const startedDate = this.nowFn();
    const pageSize = Math.max(1, Math.min(50, Math.trunc(params.pageSize ?? 50)));

    const baseMetrics = {
      tenantId: params.tenantId,
      startedAt: startedDate.toISOString(),
      pagesFetched: 0,
      recordsReceived: 0,
      shipmentsCreated: 0,
      shipmentsUpdated: 0,
      duplicatesIgnored: 0,
      conversationsCreated: 0,
      ineligibleSkipped: 0,
      recordsFailed: 0,
      retryOrRateLimitEvents: 0,
      lastCompletedPage: 0,
      watermarkAttemptedAt: null as string | null,
    };

    if (this.inFlightTenants.has(params.tenantId)) {
      const doneDate = this.nowFn();
      return {
        ...baseMetrics,
        status: "skipped_running",
        completedAt: doneDate.toISOString(),
        durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
      };
    }

    this.inFlightTenants.add(params.tenantId);

    try {
      const lock = await this.repo.acquirePollLock(
        params.tenantId,
        startedDate,
        this.staleRunningLeaseMs
      );
      if (!lock.acquired) {
        const doneDate = this.nowFn();
        return {
          ...baseMetrics,
          status:
            lock.reason === "already_running"
              ? "skipped_running"
              : "skipped_backoff",
          completedAt: doneDate.toISOString(),
          durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
          lastCompletedPage: lock.checkpoint.lastCompletedPage,
          watermarkAttemptedAt:
            lock.checkpoint.watermarkAttemptedAt?.toISOString() ?? null,
          lastErrorCode: lock.checkpoint.lastErrorCode ?? undefined,
        };
      }

      this.logger?.info("NDR poll cycle started", {
        tenantId: params.tenantId,
        resumePage: lock.resumePage,
        pageSize,
      });

      const runToken = lock.runToken;
      const visitedPages = new Set<number>();
      let currentPage: number | null = lock.resumePage;
      let lastCompletedPage = lock.checkpoint.lastCompletedPage;
      let sweepMaxAttemptedAt: Date | null = lock.checkpoint.watermarkAttemptedAt;
      let lastErrorCode: string | undefined;
      let lastHeartbeatMs = startedDate.getTime();

      const handlePollLockLost = (err: unknown): PollCycleMetrics | null => {
        if (
          err instanceof PendingClaimLostError ||
          err instanceof PendingIdentityMismatchError
        ) {
          return null;
        }
        if (!(err instanceof ConflictError)) {
          return null;
        }
        this.aggregateMetrics.cyclesFailed += 1;
        const doneDate = this.nowFn();
        this.logger?.warn("NDR poll checkpoint lock lost; aborting stale sweep", {
          tenantId: params.tenantId,
          lastCompletedPage,
        });
        return {
          ...baseMetrics,
          status: "failed",
          completedAt: doneDate.toISOString(),
          durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
          lastCompletedPage,
          watermarkAttemptedAt: sweepMaxAttemptedAt?.toISOString() ?? null,
          lastErrorCode: "POLL_LOCK_LOST",
        };
      };

      const stopMetrics = async (): Promise<PollCycleMetrics> => {
        try {
          await this.repo.releasePollLockOnStop(
            params.tenantId,
            runToken,
            this.nowFn(),
            this.staleRunningLeaseMs
          );
        } catch (err) {
          const lost = handlePollLockLost(err);
          if (lost) return lost;
          throw err;
        }
        const doneDate = this.nowFn();
        return {
          ...baseMetrics,
          status: "stopped",
          completedAt: doneDate.toISOString(),
          durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
          lastCompletedPage,
          watermarkAttemptedAt: sweepMaxAttemptedAt?.toISOString() ?? null,
        };
      };

      const ensureLockActive = async (): Promise<void> => {
        const now = this.nowFn();
        try {
          if (now.getTime() - lastHeartbeatMs >= this.heartbeatIntervalMs) {
            await this.repo.heartbeatPollLock(
              params.tenantId,
              runToken,
              now,
              this.staleRunningLeaseMs
            );
            lastHeartbeatMs = now.getTime();
            return;
          }
          await this.repo.verifyPollLock(
            params.tenantId,
            runToken,
            now,
            this.staleRunningLeaseMs
          );
        } catch (err) {
          if (err instanceof PollLockLostError) {
            throw err;
          }
          if (err instanceof ConflictError) {
            throw new PollLockLostError(err.message);
          }
          // Heartbeat/verification DB failure must never silently extend ownership.
          throw new PollLockLostError(
            `Poll ownership check failed: ${err instanceof Error ? err.message : "unknown error"}`
          );
        }
      };

      type PendingRef = {
        shipmentId: string;
        ndrId: string;
        attemptNo: number;
        claimToken: string;
      };

      const releasePendingClaim = async (ref: PendingRef): Promise<void> => {
        try {
          await this.repo.releasePendingConversationClaim({
            tenantId: params.tenantId,
            shipmentId: ref.shipmentId,
            ndrId: ref.ndrId,
            attemptNo: ref.attemptNo,
            claimToken: ref.claimToken,
            now: this.nowFn(),
            pollRunToken: runToken,
            pollLeaseMs: this.staleRunningLeaseMs,
          });
        } catch (err) {
          if (err instanceof PendingClaimLostError) {
            return;
          }
          throw err;
        }
      };

      const retirePendingClaim = async (
        ref: PendingRef,
        reason: string,
        status: "retired" | "dead_letter" = "retired",
        ignoreIfAlreadyFinalized = false
      ): Promise<void> => {
        try {
          await this.repo.retirePendingConversation({
            tenantId: params.tenantId,
            shipmentId: ref.shipmentId,
            ndrId: ref.ndrId,
            attemptNo: ref.attemptNo,
            claimToken: ref.claimToken,
            reason,
            status,
            now: this.nowFn(),
            pollRunToken: runToken,
            pollLeaseMs: this.staleRunningLeaseMs,
          });
        } catch (err) {
          if (ignoreIfAlreadyFinalized && err instanceof PendingClaimLostError) {
            return;
          }
          throw err;
        }
      };

      // Recover durable pending conversation dispatches before paging TMS. Each
      // row is claimed independently; failures back off per row and never block
      // unrelated ingestion behind a global poll backoff.
      try {
        const pendingRows = await this.repo.listPendingConversations(
          params.tenantId,
          this.nowFn()
        );
        for (const pending of pendingRows) {
          if (params.shouldStop?.()) {
            return await stopMetrics();
          }

          await ensureLockActive();
          const claimToken = crypto.randomUUID();
          const claimRefBase = {
            shipmentId: pending.shipmentId,
            ndrId: pending.ndrId,
            attemptNo: pending.attemptNo,
          };
          const claimed = await this.repo.claimPendingConversation({
            tenantId: params.tenantId,
            ...claimRefBase,
            claimToken,
            leaseMs: this.pendingClaimLeaseMs,
            now: this.nowFn(),
            pollRunToken: runToken,
            pollLeaseMs: this.staleRunningLeaseMs,
          });
          if (!claimed) {
            continue;
          }
          const claimRef: PendingRef = { ...claimRefBase, claimToken };

          if (params.shouldStop?.()) {
            await releasePendingClaim(claimRef);
            return await stopMetrics();
          }

          try {
            const currentShipment = await this.repo.findShipmentById(
              params.tenantId,
              pending.shipmentId
            );
            if (!currentShipment) {
              await retirePendingClaim(claimRef, "shipment_missing");
              continue;
            }
            if (
              currentShipment.ndrId !== pending.ndrId ||
              currentShipment.attemptNo !== pending.attemptNo
            ) {
              await retirePendingClaim(claimRef, "obsolete_shipment_attempt");
              continue;
            }
            const phoneOptedOut =
              currentShipment.optedOut ||
              (currentShipment.customerPhoneHmac
                ? await this.repo.isPhoneOptedOut(
                    params.tenantId,
                    currentShipment.customerPhoneHmac
                  )
                : false);
            if (phoneOptedOut) {
              await retirePendingClaim(claimRef, "opted_out");
              continue;
            }

            // Revalidate against live TMS before recovering any opening.
            await ensureLockActive();
            const liveNdr = await this.tmsClient.getNdrByAwb({
              apiKey: params.apiKey,
              awb: currentShipment.awb,
            });
            await ensureLockActive();
            const liveShipment = await this.tmsClient.getShipment({
              apiKey: params.apiKey,
              awb: currentShipment.awb,
            });

            let retirementReason: string | null = null;
            if (!liveNdr) {
              retirementReason = "ndr_not_open";
            } else if (
              liveNdr.ndr_id !== pending.ndrId ||
              liveNdr.attempt_no !== pending.attemptNo
            ) {
              retirementReason = "obsolete_ndr_attempt";
            } else if (isTerminalTmsStatus(liveNdr.status)) {
              retirementReason = `tms_status_${normalizeTmsStatus(liveNdr.status ?? "")}`;
            } else if (liveNdr.opted_out) {
              retirementReason = "opted_out";
            }
            if (!retirementReason && isTerminalTmsStatus(liveShipment.status)) {
              retirementReason = `tms_status_${normalizeTmsStatus(liveShipment.status)}`;
            } else if (!retirementReason && liveShipment.opted_out) {
              retirementReason = "opted_out";
            } else if (!retirementReason && liveShipment.next_attempt !== null) {
              retirementReason = "reattempt_scheduled";
            }
            if (retirementReason) {
              await retirePendingClaim(claimRef, retirementReason);
              continue;
            }

            if (params.shouldStop?.()) {
              await releasePendingClaim(claimRef);
              return await stopMetrics();
            }
            await ensureLockActive();
            const turn = await this.conversationEngine.startConversation({
              tenantId: params.tenantId,
              shipmentId: pending.shipmentId,
              pollFence: {
                runToken,
                leaseMs: this.staleRunningLeaseMs,
                now: this.nowFn(),
                nowFn: this.nowFn,
              },
              pendingClaim: claimRef,
              shouldStop: params.shouldStop,
            });
            if (turn.suppressed) {
              await retirePendingClaim(
                claimRef,
                `suppressed_${turn.reason ?? "ineligible"}`,
                "retired",
                turn.reason === "opted_out"
              );
            } else {
              baseMetrics.conversationsCreated += 1;
              this.aggregateMetrics.conversationsCreated += 1;
            }
          } catch (pendingErr) {
            if (pendingErr instanceof ShutdownRequestedError) {
              await releasePendingClaim(claimRef);
              return await stopMetrics();
            }
            const lostPending = handlePollLockLost(pendingErr);
            if (lostPending) return lostPending;
            if (pendingErr instanceof PendingClaimLostError) {
              continue;
            }
            if (pendingErr instanceof PendingIdentityMismatchError) {
              await retirePendingClaim(claimRef, "obsolete_identity_mismatch");
              continue;
            }
            const errorCode =
              pendingErr instanceof TmsError
                ? (pendingErr.tmsCode ?? pendingErr.kind)
                : "PENDING_RECOVERY_START_FAILED";
            if (
              pendingErr instanceof TmsError &&
              (pendingErr.kind === "rate_limit" ||
                pendingErr.kind === "server" ||
                pendingErr.kind === "timeout" ||
                pendingErr.kind === "network")
            ) {
              baseMetrics.retryOrRateLimitEvents += 1;
              this.aggregateMetrics.retryOrRateLimitEvents += 1;
            }
            try {
              await this.repo.markPendingConversationFailed({
                tenantId: params.tenantId,
                shipmentId: claimRef.shipmentId,
                ndrId: claimRef.ndrId,
                attemptNo: claimRef.attemptNo,
                claimToken,
                errorCode,
                maxAttempts: this.maxPendingAttempts,
                now: this.nowFn(),
                pollRunToken: runToken,
                pollLeaseMs: this.staleRunningLeaseMs,
              });
            } catch (failErr) {
              if (failErr instanceof PendingClaimLostError) {
                continue;
              }
              const lost = handlePollLockLost(failErr);
              if (lost) return lost;
              throw failErr;
            }
            baseMetrics.recordsFailed += 1;
            this.aggregateMetrics.recordsFailed += 1;
            lastErrorCode = errorCode;
            this.logger?.warn("Pending conversation recovery failed; backing off row", {
              tenantId: params.tenantId,
              shipmentId: pending.shipmentId,
              ndrId: pending.ndrId,
              attemptNo: pending.attemptNo,
              errorCode,
            });
          }
        }
      } catch (err) {
        const lost = handlePollLockLost(err);
        if (lost) return lost;
        throw err;
      }

      while (currentPage !== null) {
        if (params.shouldStop?.()) {
          return await stopMetrics();
        }

        if (
          visitedPages.has(currentPage) ||
          visitedPages.size >= this.maxPagesPerSweep
        ) {
          lastErrorCode = "PAGINATION_LOOP_GUARD";
          const backoffUntil = new Date(this.nowFn().getTime() + 60_000);
          let cp;
          try {
            cp = await this.repo.markBackoff(
              params.tenantId,
              lastErrorCode,
              backoffUntil,
              runToken,
              this.nowFn(),
              this.staleRunningLeaseMs
            );
          } catch (err) {
            const lost = handlePollLockLost(err);
            if (lost) return lost;
            throw err;
          }
          this.aggregateMetrics.cyclesFailed += 1;
          const doneDate = this.nowFn();
          this.logger?.warn("NDR poll pagination loop guard triggered", {
            tenantId: params.tenantId,
            page: currentPage,
            lastCompletedPage: cp.lastCompletedPage,
          });
          return {
            ...baseMetrics,
            status: "failed",
            completedAt: doneDate.toISOString(),
            durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
            lastCompletedPage: cp.lastCompletedPage,
            watermarkAttemptedAt: cp.watermarkAttemptedAt?.toISOString() ?? null,
            lastErrorCode,
          };
        }
        visitedPages.add(currentPage);

        let pageRes;
        try {
          await ensureLockActive();
          pageRes = await this.tmsClient.listNdrs({
            apiKey: params.apiKey,
            status: "open",
            page: currentPage,
            perPage: pageSize,
          });
        } catch (err) {
          const lostPreFetch = handlePollLockLost(err);
          if (lostPreFetch) return lostPreFetch;
          const isTmsErr = err instanceof TmsError;
          if (
            isTmsErr &&
            (err.kind === "rate_limit" ||
              err.kind === "server" ||
              err.kind === "timeout" ||
              err.kind === "network")
          ) {
            baseMetrics.retryOrRateLimitEvents += 1;
            this.aggregateMetrics.retryOrRateLimitEvents += 1;
          }
          const delayMs =
            isTmsErr && err.kind === "rate_limit"
              ? Math.max(1, err.retryAfterSeconds ?? 30) * 1000
              : isTmsErr && err.kind === "auth"
                ? 60_000
                : 15_000;
          lastErrorCode = isTmsErr ? (err.tmsCode ?? err.kind) : "POLL_FETCH_FAILED";
          let cp;
          try {
            cp = await this.repo.markBackoff(
              params.tenantId,
              lastErrorCode,
              new Date(this.nowFn().getTime() + delayMs),
              runToken,
              this.nowFn(),
              this.staleRunningLeaseMs
            );
          } catch (backoffErr) {
            const lost = handlePollLockLost(backoffErr);
            if (lost) return lost;
            throw backoffErr;
          }
          this.aggregateMetrics.cyclesFailed += 1;
          const doneDate = this.nowFn();
          this.logger?.warn("NDR poll page fetch failed; preserving checkpoint", {
            tenantId: params.tenantId,
            failedPage: currentPage,
            lastCompletedPage: cp.lastCompletedPage,
            errorCode: lastErrorCode,
            retryDelayMs: delayMs,
          });
          return {
            ...baseMetrics,
            status: "failed",
            completedAt: doneDate.toISOString(),
            durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
            lastCompletedPage: cp.lastCompletedPage,
            watermarkAttemptedAt: cp.watermarkAttemptedAt?.toISOString() ?? null,
            lastErrorCode,
          };
        }

        baseMetrics.pagesFetched += 1;
        baseMetrics.recordsReceived += pageRes.data.length;
        this.aggregateMetrics.recordsReceived += pageRes.data.length;

        let pageFailedCount = 0;
        let pageMaxAttemptedAt: Date | null = null;
        let pageErrorCode: string | undefined;
        let maxRateLimitRetryAfterSeconds = 0;

        for (const item of pageRes.data) {
          if (params.shouldStop?.()) {
            return await stopMetrics();
          }

          let activePendingClaim: PendingRef | null = null;
          try {
            const attemptedAt = parseAttemptedAtOrThrow(item.attempted_at);
            let shipmentLookup: TmsShipmentResponse | null = null;
            if (needsShipmentLookup(item)) {
              await ensureLockActive();
              shipmentLookup = await this.tmsClient.getShipment({
                apiKey: params.apiKey,
                awb: item.awb,
              });
            }

            const brand = item.brand?.trim() || shipmentLookup?.brand?.trim() || "";
            const paymentMode =
              item.payment_mode?.trim() || shipmentLookup?.payment_mode?.trim() || "";
            const city =
              item.address?.city?.trim() || shipmentLookup?.address?.city?.trim() || "";
            const pincode =
              item.address?.pincode?.trim() ||
              shipmentLookup?.address?.pincode?.trim() ||
              "";

            if (!brand || !paymentMode || !city || !pincode) {
              throw new Error("Incomplete shipment metadata after lookup");
            }

            const rawPhone = item.customer?.phone;
            const normalizedPhone = normalizePhoneForHmac(rawPhone);
            const customerPhoneHmac = normalizedPhone
              ? computeKeyedHmac(normalizedPhone, this.piiHmacKey)
              : null;
            const customerPhoneEnc = normalizedPhone
              ? encryptPiiIfConfigured(normalizedPhone, this.piiEncryptionKey)
              : null;

            const rawAddressLine =
              item.address?.line1?.trim() || shipmentLookup?.address?.line1?.trim() || "";
            const addressEnc = rawAddressLine
              ? encryptPiiIfConfigured(rawAddressLine, this.piiEncryptionKey)
              : null;

            const tmsStatus = mapTmsStatus(item.status, shipmentLookup);
            const optedOut = Boolean(item.opted_out || shipmentLookup?.opted_out);

            await ensureLockActive();
            const ingestNow = this.nowFn();
            const ingestResult = await this.repo.ingestNdrRecord({
              tenantId: params.tenantId,
              ndrId: item.ndr_id,
              awb: item.awb,
              brand,
              reasonCode: item.reason_code,
              courierRemark: item.courier_remark ?? null,
              attemptNo: item.attempt_no,
              attemptedAt,
              paymentMode,
              codAmount: Math.trunc(
                item.cod_amount ?? shipmentLookup?.cod_amount ?? 0
              ),
              tmsStatus,
              customerName: item.customer?.name?.trim() || null,
              customerPhoneEnc,
              customerPhoneHmac,
              addressEnc,
              city,
              pincode,
              preferredLanguage: item.customer?.preferred_language ?? null,
              optedOut,
              expectedRunToken: runToken,
              expectedLeaseMs: this.staleRunningLeaseMs,
              expectedNow: ingestNow,
            });

            if (ingestResult.outcome === "created") {
              baseMetrics.shipmentsCreated += 1;
              this.aggregateMetrics.shipmentsCreated += 1;
            } else if (ingestResult.outcome === "updated") {
              baseMetrics.shipmentsUpdated += 1;
              this.aggregateMetrics.shipmentsUpdated += 1;
            } else {
              baseMetrics.duplicatesIgnored += 1;
              this.aggregateMetrics.duplicatesIgnored += 1;
            }

            if (ingestResult.eligibleForConversation) {
              if (params.shouldStop?.()) {
                // Pending work committed by ingestion remains durable and recoverable.
                return await stopMetrics();
              }
              await ensureLockActive();
              const pendingClaimToken = crypto.randomUUID();
              const pendingBase = {
                tenantId: params.tenantId,
                shipmentId: ingestResult.shipment.id,
                ndrId: item.ndr_id,
                attemptNo: item.attempt_no,
              };
              const claimed = await this.repo.claimPendingConversation({
                ...pendingBase,
                claimToken: pendingClaimToken,
                leaseMs: this.pendingClaimLeaseMs,
                now: this.nowFn(),
                pollRunToken: runToken,
                pollLeaseMs: this.staleRunningLeaseMs,
              });
              if (claimed) {
                activePendingClaim = {
                  shipmentId: ingestResult.shipment.id,
                  ndrId: item.ndr_id,
                  attemptNo: item.attempt_no,
                  claimToken: pendingClaimToken,
                };
                if (params.shouldStop?.()) {
                  await releasePendingClaim(activePendingClaim);
                  activePendingClaim = null;
                  return await stopMetrics();
                }
                await ensureLockActive();
                const turn = await this.conversationEngine.startConversation({
                  tenantId: params.tenantId,
                  shipmentId: ingestResult.shipment.id,
                  pollFence: {
                    runToken,
                    leaseMs: this.staleRunningLeaseMs,
                    now: this.nowFn(),
                    nowFn: this.nowFn,
                  },
                  pendingClaim: activePendingClaim,
                  shouldStop: params.shouldStop,
                });
                if (turn.suppressed) {
                  await retirePendingClaim(
                    activePendingClaim,
                    `suppressed_${turn.reason ?? "ineligible"}`,
                    "retired",
                    turn.reason === "opted_out"
                  );
                  activePendingClaim = null;
                  baseMetrics.ineligibleSkipped += 1;
                  this.aggregateMetrics.ineligibleSkipped += 1;
                } else {
                  activePendingClaim = null;
                  baseMetrics.conversationsCreated += 1;
                  this.aggregateMetrics.conversationsCreated += 1;
                }
              } else {
                baseMetrics.ineligibleSkipped += 1;
                this.aggregateMetrics.ineligibleSkipped += 1;
              }
            } else if (
              ingestResult.outcome !== "duplicate_ignored" ||
              (ingestResult.skipReason !== "duplicate_ndr_event" &&
                ingestResult.skipReason !== "stale_poll_data")
            ) {
              baseMetrics.ineligibleSkipped += 1;
              this.aggregateMetrics.ineligibleSkipped += 1;
            }

            if (
              !pageMaxAttemptedAt ||
              attemptedAt.getTime() > pageMaxAttemptedAt.getTime()
            ) {
              pageMaxAttemptedAt = attemptedAt;
            }
          } catch (itemErr) {
            if (itemErr instanceof ShutdownRequestedError) {
              if (activePendingClaim) {
                try {
                  await releasePendingClaim(activePendingClaim);
                } catch (releaseErr) {
                  const lost = handlePollLockLost(releaseErr);
                  if (lost) return lost;
                  throw releaseErr;
                }
                activePendingClaim = null;
              }
              return await stopMetrics();
            }
            const lostDuringItem = handlePollLockLost(itemErr);
            if (lostDuringItem) return lostDuringItem;

            if (
              activePendingClaim &&
              itemErr instanceof PendingIdentityMismatchError
            ) {
              try {
                await retirePendingClaim(
                  activePendingClaim,
                  "obsolete_identity_mismatch"
                );
              } catch (retireErr) {
                if (!(retireErr instanceof PendingClaimLostError)) {
                  const lost = handlePollLockLost(retireErr);
                  if (lost) return lost;
                  throw retireErr;
                }
              }
              activePendingClaim = null;
              baseMetrics.ineligibleSkipped += 1;
              this.aggregateMetrics.ineligibleSkipped += 1;
              continue;
            }

            pageFailedCount += 1;
            baseMetrics.recordsFailed += 1;
            this.aggregateMetrics.recordsFailed += 1;

            if (itemErr instanceof TmsError) {
              if (
                itemErr.kind === "rate_limit" ||
                itemErr.kind === "server" ||
                itemErr.kind === "timeout" ||
                itemErr.kind === "network"
              ) {
                baseMetrics.retryOrRateLimitEvents += 1;
                this.aggregateMetrics.retryOrRateLimitEvents += 1;
              }
              if (
                itemErr.kind === "rate_limit" &&
                typeof itemErr.retryAfterSeconds === "number" &&
                itemErr.retryAfterSeconds > maxRateLimitRetryAfterSeconds
              ) {
                maxRateLimitRetryAfterSeconds = itemErr.retryAfterSeconds;
              }
              pageErrorCode = itemErr.tmsCode ?? itemErr.kind;
            } else {
              pageErrorCode = "NDR_RECORD_PROCESSING_FAILED";
            }

            if (activePendingClaim) {
              const claimRef = activePendingClaim;
              activePendingClaim = null;
              if (!(itemErr instanceof PendingClaimLostError)) {
                try {
                  await this.repo.markPendingConversationFailed({
                    tenantId: params.tenantId,
                    shipmentId: claimRef.shipmentId,
                    ndrId: claimRef.ndrId,
                    attemptNo: claimRef.attemptNo,
                    claimToken: claimRef.claimToken,
                    errorCode: pageErrorCode,
                    maxAttempts: this.maxPendingAttempts,
                    now: this.nowFn(),
                    pollRunToken: runToken,
                    pollLeaseMs: this.staleRunningLeaseMs,
                  });
                } catch (failErr) {
                  if (!(failErr instanceof PendingClaimLostError)) {
                    const lost = handlePollLockLost(failErr);
                    if (lost) return lost;
                    throw failErr;
                  }
                }
              }
            }

            this.logger?.warn("NDR record processing failed", {
              tenantId: params.tenantId,
              page: currentPage,
              ndrId: item.ndr_id,
              awb: item.awb,
              errorCode: pageErrorCode,
            });
          }
        }

        // Checkpoint rule: never advance past a page that had unprocessed/failed records.
        if (pageFailedCount > 0) {
          lastErrorCode = pageErrorCode ?? "PARTIAL_PAGE_FAILURE";
          const backoffDelayMs = Math.max(
            15_000,
            maxRateLimitRetryAfterSeconds * 1000
          );
          let cp;
          try {
            cp = await this.repo.markBackoff(
              params.tenantId,
              lastErrorCode,
              new Date(this.nowFn().getTime() + backoffDelayMs),
              runToken,
              this.nowFn(),
              this.staleRunningLeaseMs
            );
          } catch (backoffErr) {
            const lost = handlePollLockLost(backoffErr);
            if (lost) return lost;
            throw backoffErr;
          }
          this.aggregateMetrics.cyclesFailed += 1;
          const doneDate = this.nowFn();
          this.logger?.warn("NDR poll stopped on partial page failure without advancing checkpoint", {
            tenantId: params.tenantId,
            failedPage: currentPage,
            pageFailedCount,
            lastCompletedPage: cp.lastCompletedPage,
            backoffDelayMs,
          });
          return {
            ...baseMetrics,
            status: "partial_failure",
            completedAt: doneDate.toISOString(),
            durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
            lastCompletedPage: cp.lastCompletedPage,
            watermarkAttemptedAt: cp.watermarkAttemptedAt?.toISOString() ?? null,
            lastErrorCode,
          };
        }

        let updatedCp;
        try {
          updatedCp = await this.repo.markPageCompleted(
            params.tenantId,
            currentPage,
            pageMaxAttemptedAt,
            runToken,
            this.nowFn(),
            this.staleRunningLeaseMs
          );
        } catch (err) {
          const lost = handlePollLockLost(err);
          if (lost) return lost;
          throw err;
        }
        lastCompletedPage = updatedCp.lastCompletedPage;
        sweepMaxAttemptedAt = updatedCp.watermarkAttemptedAt;

        if (pageRes.next_page === null) {
          let finalCp;
          try {
            finalCp = await this.repo.markSweepCompleted(
              params.tenantId,
              sweepMaxAttemptedAt,
              runToken,
              this.nowFn(),
              this.staleRunningLeaseMs
            );
          } catch (err) {
            const lost = handlePollLockLost(err);
            if (lost) return lost;
            throw err;
          }
          this.aggregateMetrics.cyclesCompleted += 1;
          const doneDate = this.nowFn();
          const metrics: PollCycleMetrics = {
            ...baseMetrics,
            status: "completed",
            completedAt: doneDate.toISOString(),
            durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
            lastCompletedPage: finalCp.lastCompletedPage,
            watermarkAttemptedAt: finalCp.watermarkAttemptedAt?.toISOString() ?? null,
          };
          this.logger?.info("NDR poll cycle completed", metrics as unknown as Record<string, unknown>);
          return metrics;
        }

        if (pageRes.next_page <= currentPage) {
          lastErrorCode = "PAGINATION_NON_ADVANCING";
          let cp;
          try {
            cp = await this.repo.markBackoff(
              params.tenantId,
              lastErrorCode,
              new Date(this.nowFn().getTime() + 60_000),
              runToken,
              this.nowFn(),
              this.staleRunningLeaseMs
            );
          } catch (err) {
            const lost = handlePollLockLost(err);
            if (lost) return lost;
            throw err;
          }
          this.aggregateMetrics.cyclesFailed += 1;
          const doneDate = this.nowFn();
          return {
            ...baseMetrics,
            status: "failed",
            completedAt: doneDate.toISOString(),
            durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
            lastCompletedPage: cp.lastCompletedPage,
            watermarkAttemptedAt: cp.watermarkAttemptedAt?.toISOString() ?? null,
            lastErrorCode,
          };
        }

        currentPage = pageRes.next_page;
      }

      let finalCp;
      try {
        finalCp = await this.repo.markSweepCompleted(
          params.tenantId,
          sweepMaxAttemptedAt,
          runToken,
          this.nowFn(),
          this.staleRunningLeaseMs
        );
      } catch (err) {
        const lost = handlePollLockLost(err);
        if (lost) return lost;
        throw err;
      }
      this.aggregateMetrics.cyclesCompleted += 1;
      const doneDate = this.nowFn();
      return {
        ...baseMetrics,
        status: "completed",
        completedAt: doneDate.toISOString(),
        durationMs: Math.max(0, doneDate.getTime() - startedDate.getTime()),
        lastCompletedPage: finalCp.lastCompletedPage,
        watermarkAttemptedAt: finalCp.watermarkAttemptedAt?.toISOString() ?? null,
      };
    } finally {
      this.inFlightTenants.delete(params.tenantId);
    }
  }
}
