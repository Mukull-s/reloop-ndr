import crypto from "node:crypto";
import type { WritebackOperation } from "@prisma/client";
import {
  reconcileAddressUpdate,
  reconcileOptOut,
  reconcilePaymentMode,
  reconcileReattempt,
  reconcileRto,
  type ReconciliationDecision,
  type WritebackOperationType,
} from "../domain/reconciliation.js";
import type { WritebackRepository } from "../repositories/writebackRepository.js";
import type { TmsClient } from "../tms/client.js";
import { TmsError } from "../tms/errors.js";
import type {
  AddressUpdateRequest,
  OptOutRequest,
  PaymentModeRequest,
  ReattemptRequest,
  RtoRequest,
  TmsWriteResult,
} from "../tms/schemas.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";

export type WritebackPayloadMap = {
  reattempt: ReattemptRequest;
  address_update: AddressUpdateRequest;
  payment_mode: PaymentModeRequest;
  rto: RtoRequest;
  opt_out: OptOutRequest;
};

export interface ExecuteWritebackParams<K extends WritebackOperationType> {
  tenantId: string;
  shipmentId: string;
  outcomeId: string;
  awb: string;
  apiKey: string;
  idempotencyKey: string;
  operationType: K;
  payload: WritebackPayloadMap[K];
}

export interface WritebackExecutionResult {
  status: "confirmed" | "failed" | "unknown";
  operation: WritebackOperation;
  reusedExisting: boolean;
  writeResult?: TmsWriteResult;
  errorCode?: string;
}

export interface ReconcileWritebackParams<K extends WritebackOperationType> {
  tenantId: string;
  awb: string;
  apiKey: string;
  idempotencyKey: string;
  operationType: K;
  payload: WritebackPayloadMap[K];
  requirePaymentLink?: boolean;
}

export interface ReconcileWritebackResult {
  status: "confirmed" | "failed" | "unknown";
  operation: WritebackOperation;
  escalate: boolean;
  reason: string;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

export function computeRequestFingerprint(
  operationType: WritebackOperationType,
  awb: string,
  payload: unknown
): string {
  const canonical = `${operationType}:${awb}:${canonicalize(payload)}`;
  return `sha256:${crypto.createHash("sha256").update(canonical).digest("hex")}`;
}

function hasNonEmptyPaymentLink(
  externalRef: Record<string, unknown> | null | undefined
): boolean {
  if (!externalRef) {
    return false;
  }
  return (
    (typeof externalRef.payment_link === "string" &&
      externalRef.payment_link.trim().length > 0) ||
    (typeof externalRef.paymentUrl === "string" &&
      externalRef.paymentUrl.trim().length > 0)
  );
}

export class WritebackService {
  private readonly repo: WritebackRepository;
  private readonly tmsClient: TmsClient;
  private readonly logger?: Logger;

  constructor(deps: {
    repository: WritebackRepository;
    tmsClient: TmsClient;
    logger?: Logger;
  }) {
    this.repo = deps.repository;
    this.tmsClient = deps.tmsClient;
    this.logger = deps.logger;
  }

  public async execute<K extends WritebackOperationType>(
    params: ExecuteWritebackParams<K>
  ): Promise<WritebackExecutionResult> {
    const fingerprint = computeRequestFingerprint(
      params.operationType,
      params.awb,
      params.payload
    );

    let operation = await this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey
    );

    if (operation) {
      if (operation.requestFingerprint !== fingerprint) {
        throw new ConflictError(
          "Idempotency key reused with a different writeback request"
        );
      }
      if (operation.status === "confirmed") {
        return { status: "confirmed", operation, reusedExisting: true };
      }
      if (operation.status === "failed") {
        return {
          status: "failed",
          operation,
          reusedExisting: true,
          errorCode: operation.lastErrorCode ?? undefined,
        };
      }
    } else {
      operation = await this.repo.createPending({
        tenantId: params.tenantId,
        shipmentId: params.shipmentId,
        outcomeId: params.outcomeId,
        operationType: params.operationType,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: fingerprint,
      });
    }

    const nextAttemptCount = operation.attemptCount + 1;

    try {
      const writeResult = await this.dispatchTmsWrite(params);

      // Never mark prepaid conversion confirmed without a usable payment link.
      // Leaving it unknown lets callers reconcile via GET (requirePaymentLink: true)
      // or escalate safely instead of sending an empty payment URL prompt.
      if (
        params.operationType === "payment_mode" &&
        !hasNonEmptyPaymentLink(writeResult.externalRef)
      ) {
        const unknownOp = await this.repo.updateStatus(operation.id, "unknown", {
          attemptCount: nextAttemptCount,
          externalRef: writeResult.externalRef,
          lastErrorCode: "MISSING_PAYMENT_LINK",
        });
        await this.repo.recordShipmentEvent({
          tenantId: params.tenantId,
          shipmentId: params.shipmentId,
          eventType: "WRITEBACK_PAYMENT_MODE_UNKNOWN",
          description:
            "TMS accepted payment_mode without returning a payment_link; reconciliation required",
          metadata: {
            operationId: unknownOp.id,
            idempotencyKey: unknownOp.idempotencyKey,
            errorCode: "MISSING_PAYMENT_LINK",
          },
        });
        this.logger?.warn("TMS payment_mode response omitted payment_link; marked unknown", {
          operationId: unknownOp.id,
          operationType: params.operationType,
          errorCode: "MISSING_PAYMENT_LINK",
        });
        return {
          status: "unknown",
          operation: unknownOp,
          reusedExisting: false,
          writeResult,
          errorCode: "MISSING_PAYMENT_LINK",
        };
      }

      const confirmedOp = await this.repo.updateStatus(operation.id, "confirmed", {
        attemptCount: nextAttemptCount,
        externalRef: writeResult.externalRef,
        lastErrorCode: null,
      });

      await this.repo.recordShipmentEvent({
        tenantId: params.tenantId,
        shipmentId: params.shipmentId,
        eventType: `WRITEBACK_${params.operationType.toUpperCase()}_CONFIRMED`,
        description: `TMS confirmed ${params.operationType} writeback`,
        metadata: {
          operationId: confirmedOp.id,
          idempotencyKey: confirmedOp.idempotencyKey,
        },
      });

      return {
        status: "confirmed",
        operation: confirmedOp,
        reusedExisting: false,
        writeResult,
      };
    } catch (err) {
      if (err instanceof TmsError) {
        const errorCode = err.code;
        if (!err.ambiguousOutcome && !err.retryable) {
          const failedOp = await this.repo.updateStatus(operation.id, "failed", {
            attemptCount: nextAttemptCount,
            lastErrorCode: errorCode,
          });
          await this.repo.recordShipmentEvent({
            tenantId: params.tenantId,
            shipmentId: params.shipmentId,
            eventType: `WRITEBACK_${params.operationType.toUpperCase()}_FAILED`,
            description: `TMS rejected ${params.operationType} writeback`,
            metadata: {
              operationId: failedOp.id,
              errorCode,
            },
          });
          return {
            status: "failed",
            operation: failedOp,
            reusedExisting: false,
            errorCode,
          };
        }

        const unknownOp = await this.repo.updateStatus(operation.id, "unknown", {
          attemptCount: nextAttemptCount,
          lastErrorCode: errorCode,
        });
        await this.repo.recordShipmentEvent({
          tenantId: params.tenantId,
          shipmentId: params.shipmentId,
          eventType: `WRITEBACK_${params.operationType.toUpperCase()}_UNKNOWN`,
          description: `Ambiguous TMS outcome for ${params.operationType}; reconciliation required`,
          metadata: {
            operationId: unknownOp.id,
            idempotencyKey: unknownOp.idempotencyKey,
            errorCode,
          },
        });
        this.logger?.warn("TMS writeback marked unknown for reconciliation", {
          operationId: unknownOp.id,
          operationType: params.operationType,
          errorCode,
        });
        return {
          status: "unknown",
          operation: unknownOp,
          reusedExisting: false,
          errorCode,
        };
      }

      const unknownOp = await this.repo.updateStatus(operation.id, "unknown", {
        attemptCount: nextAttemptCount,
        lastErrorCode: "UNEXPECTED_WRITE_ERROR",
      });
      return {
        status: "unknown",
        operation: unknownOp,
        reusedExisting: false,
        errorCode: "UNEXPECTED_WRITE_ERROR",
      };
    }
  }

  public async reconcile<K extends WritebackOperationType>(
    params: ReconcileWritebackParams<K>
  ): Promise<ReconcileWritebackResult> {
    const operation = await this.repo.findByIdempotencyKey(
      params.tenantId,
      params.idempotencyKey
    );
    if (!operation) {
      throw new NotFoundError("Writeback operation not found");
    }
    if (operation.status === "confirmed") {
      return {
        status: "confirmed",
        operation,
        escalate: false,
        reason: "already_confirmed",
      };
    }
    if (operation.status === "failed") {
      return {
        status: "failed",
        operation,
        escalate: true,
        reason: "already_failed",
      };
    }

    const shipment = await this.tmsClient.getShipment({
      apiKey: params.apiKey,
      awb: params.awb,
    });
    const ndr =
      params.operationType === "rto"
        ? await this.tmsClient.getNdrByAwb({ apiKey: params.apiKey, awb: params.awb })
        : null;

    const decision = this.evaluateReconciliation(params, shipment, ndr, operation);

    if (decision.status === "confirmed") {
      const existingRef =
        operation.externalRef &&
        typeof operation.externalRef === "object" &&
        !Array.isArray(operation.externalRef)
          ? (operation.externalRef as Record<string, unknown>)
          : null;
      const recoveredExternalRef =
        params.operationType === "payment_mode" &&
        typeof shipment.payment_link === "string" &&
        shipment.payment_link.trim().length > 0 &&
        !hasNonEmptyPaymentLink(existingRef)
          ? { ...(existingRef ?? {}), payment_link: shipment.payment_link.trim() }
          : undefined;

      const confirmedOp = await this.repo.updateStatus(operation.id, "confirmed", {
        attemptCount: operation.attemptCount,
        ...(recoveredExternalRef ? { externalRef: recoveredExternalRef } : {}),
        lastErrorCode: null,
      });
      await this.repo.recordShipmentEvent({
        tenantId: params.tenantId,
        shipmentId: operation.shipmentId,
        eventType: `WRITEBACK_${params.operationType.toUpperCase()}_RECONCILED`,
        description: `Reconciled ${params.operationType} via shipment GET`,
        metadata: {
          operationId: confirmedOp.id,
          reason: decision.reason,
        },
      });
      return {
        status: "confirmed",
        operation: confirmedOp,
        escalate: false,
        reason: decision.reason,
      };
    }

    return {
      status: "unknown",
      operation,
      escalate: decision.escalate,
      reason: decision.reason,
    };
  }

  private evaluateReconciliation<K extends WritebackOperationType>(
    params: ReconcileWritebackParams<K>,
    shipment: Awaited<ReturnType<TmsClient["getShipment"]>>,
    ndr: Awaited<ReturnType<TmsClient["getNdrByAwb"]>>,
    operation: WritebackOperation
  ): ReconciliationDecision {
    switch (params.operationType) {
      case "reattempt":
        return reconcileReattempt(
          params.payload as ReattemptRequest,
          shipment
        );
      case "address_update":
        return reconcileAddressUpdate(
          params.payload as AddressUpdateRequest,
          shipment
        );
      case "payment_mode": {
        const existingExternalRef =
          operation.externalRef &&
          typeof operation.externalRef === "object" &&
          !Array.isArray(operation.externalRef)
            ? (operation.externalRef as Record<string, unknown>)
            : null;
        return reconcilePaymentMode(
          params.payload as PaymentModeRequest,
          shipment,
          {
            existingExternalRef,
            requirePaymentLink: params.requirePaymentLink,
          }
        );
      }
      case "rto":
        return reconcileRto(params.payload as RtoRequest, shipment, ndr);
      case "opt_out":
        return reconcileOptOut(params.payload as OptOutRequest, shipment);
    }
  }

  private async dispatchTmsWrite<K extends WritebackOperationType>(
    params: ExecuteWritebackParams<K>
  ): Promise<TmsWriteResult> {
    switch (params.operationType) {
      case "reattempt":
        return this.tmsClient.postReattempt({
          apiKey: params.apiKey,
          awb: params.awb,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload as ReattemptRequest,
        });
      case "address_update":
        return this.tmsClient.postAddress({
          apiKey: params.apiKey,
          awb: params.awb,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload as AddressUpdateRequest,
        });
      case "payment_mode":
        return this.tmsClient.postPaymentMode({
          apiKey: params.apiKey,
          awb: params.awb,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload as PaymentModeRequest,
        });
      case "rto":
        return this.tmsClient.postRto({
          apiKey: params.apiKey,
          awb: params.awb,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload as RtoRequest,
        });
      case "opt_out":
        return this.tmsClient.postOptOut({
          apiKey: params.apiKey,
          awb: params.awb,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload as OptOutRequest,
        });
    }
  }
}
