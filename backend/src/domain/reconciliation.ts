import type {
  AddressUpdateRequest,
  OptOutRequest,
  PaymentModeRequest,
  ReattemptRequest,
  RtoRequest,
  TmsNdrItem,
  TmsShipmentResponse,
} from "../tms/schemas.js";

export type WritebackOperationType =
  | "reattempt"
  | "address_update"
  | "payment_mode"
  | "rto"
  | "opt_out";

export interface ReconciliationDecision {
  status: "confirmed" | "unknown";
  conclusive: boolean;
  escalate: boolean;
  reason: string;
}

export function reconcileReattempt(
  payload: ReattemptRequest,
  shipment: TmsShipmentResponse
): ReconciliationDecision {
  if (shipment.next_attempt === null) {
    return {
      status: "unknown",
      conclusive: false,
      escalate: true,
      reason: "next_attempt_still_null",
    };
  }

  if (typeof shipment.next_attempt === "object" && !Array.isArray(shipment.next_attempt)) {
    const record = shipment.next_attempt as Record<string, unknown>;
    const dateMatches = record.date === payload.date;
    const hasSlot = "slot" in record && record.slot !== undefined;
    const slotMatches = !hasSlot || record.slot === payload.slot;

    if (dateMatches && slotMatches) {
      return {
        status: "confirmed",
        conclusive: true,
        escalate: false,
        reason: "next_attempt_matched",
      };
    }

    return {
      status: "unknown",
      conclusive: false,
      escalate: true,
      reason: "next_attempt_mismatch_or_incomplete",
    };
  }

  return {
    status: "unknown",
    conclusive: false,
    escalate: true,
    reason: "next_attempt_unverified_format",
  };
}

export function reconcileAddressUpdate(
  payload: AddressUpdateRequest,
  shipment: TmsShipmentResponse
): ReconciliationDecision {
  const baseMatches =
    shipment.address.line1 === payload.line1 &&
    shipment.address.city === payload.city &&
    shipment.address.pincode === payload.pincode;

  if (!baseMatches) {
    return {
      status: "unknown",
      conclusive: false,
      escalate: true,
      reason: "address_fields_not_matched",
    };
  }

  // Verified GET /v1/shipments/{awb} omits `address.landmark` before updates,
  // but includes `address.landmark` after POST /address in sandbox observations.
  // Confirm only if `address.landmark` matches or landmark appears in timeline.
  const landmarkMatchesField =
    typeof shipment.address.landmark === "string" &&
    shipment.address.landmark.trim().toLowerCase() === payload.landmark.trim().toLowerCase();

  const landmarkObservedInTimeline = shipment.timeline.some((entry) =>
    entry.detail.toLowerCase().includes(payload.landmark.toLowerCase())
  );

  if (!landmarkMatchesField && !landmarkObservedInTimeline) {
    return {
      status: "unknown",
      conclusive: false,
      escalate: true,
      reason: "landmark_not_verifiable_from_shipment_get",
    };
  }

  return {
    status: "confirmed",
    conclusive: true,
    escalate: false,
    reason: "address_and_landmark_verified",
  };
}

export function reconcilePaymentMode(
  payload: PaymentModeRequest,
  shipment: TmsShipmentResponse,
  options?: {
    existingExternalRef?: Record<string, unknown> | null;
    requirePaymentLink?: boolean;
  }
): ReconciliationDecision {
  const modeNormalized = shipment.payment_mode.trim().toUpperCase();
  const isPrepaidTransition =
    payload.mode === "prepaid" &&
    (modeNormalized === "PREPAID" || modeNormalized === "PREPAID_PENDING");

  if (!isPrepaidTransition) {
    return {
      status: "unknown",
      conclusive: false,
      escalate: true,
      reason: "payment_mode_not_prepaid",
    };
  }

  if (options?.requirePaymentLink) {
    const ref = options.existingExternalRef;
    const hasLinkInRef =
      ref !== null &&
      ref !== undefined &&
      ((typeof ref.payment_link === "string" && ref.payment_link.length > 0) ||
        (typeof ref.paymentUrl === "string" && ref.paymentUrl.length > 0));
    const hasLinkOnShipment =
      typeof shipment.payment_link === "string" && shipment.payment_link.length > 0;
    if (!hasLinkInRef && !hasLinkOnShipment) {
      return {
        status: "unknown",
        conclusive: false,
        escalate: true,
        reason: "payment_link_not_recoverable_from_get",
      };
    }
  }

  return {
    status: "confirmed",
    conclusive: true,
    escalate: false,
    reason: "payment_mode_prepaid_verified",
  };
}

export function reconcileRto(
  _payload: RtoRequest,
  shipment: TmsShipmentResponse,
  ndr?: TmsNdrItem | null
): ReconciliationDecision {
  const statusUpper = shipment.status.toUpperCase();
  if (statusUpper.includes("RTO")) {
    return {
      status: "confirmed",
      conclusive: true,
      escalate: false,
      reason: "shipment_status_rto_verified",
    };
  }

  const hasRtoTimeline = shipment.timeline.some(
    (entry) =>
      entry.event.toUpperCase().includes("RTO") ||
      entry.detail.toUpperCase().includes("RTO")
  );
  if (shipment.status !== "NDR" && ndr?.status === "closed" && hasRtoTimeline) {
    return {
      status: "confirmed",
      conclusive: true,
      escalate: false,
      reason: "ndr_closed_with_rto_timeline",
    };
  }

  return {
    status: "unknown",
    conclusive: false,
    escalate: true,
    reason: "rto_status_not_conclusive",
  };
}

export function reconcileOptOut(
  _payload: OptOutRequest,
  shipment: TmsShipmentResponse
): ReconciliationDecision {
  if (shipment.opted_out === true) {
    return {
      status: "confirmed",
      conclusive: true,
      escalate: false,
      reason: "opted_out_true",
    };
  }

  return {
    status: "unknown",
    conclusive: false,
    escalate: true,
    reason: "opted_out_false",
  };
}
