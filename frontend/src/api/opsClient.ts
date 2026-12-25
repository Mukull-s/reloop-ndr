import type { ApiErrorBody } from "../types/reloop";
import type {
  OpsConversationDetail,
  OpsMetrics,
  OpsShipmentListResponse,
  OpsShipmentQueryParams,
  OpsTakeoverResponse,
} from "../types/ops";
import { ApiClientError } from "./reloopClient";

const OPS_TIMEOUT_MS = 15_000;

export interface OpsAuthStatus {
  authenticated: boolean;
  operatorId?: string;
}

async function opsFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPS_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      let body: ApiErrorBody = {};
      try {
        body = (await res.json()) as ApiErrorBody;
      } catch {
        body = {};
      }
      throw new ApiClientError({
        status: res.status,
        code: body.error?.code ?? `HTTP_${res.status}`,
        message:
          body.error?.message ??
          (res.status === 401
            ? "Operator authentication required."
            : res.status === 404
              ? "Ops route or conversation not found."
              : "Failed to load operations data."),
      });
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ApiClientError) {
      throw err;
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new ApiClientError({
        status: 504,
        code: "REQUEST_TIMEOUT",
        message: "Operations request timed out.",
      });
    }
    throw new ApiClientError({
      status: 0,
      code: "NETWORK_ERROR",
      message: "Could not reach the Reloop operations API.",
    });
  } finally {
    clearTimeout(timer);
  }
}

export function fetchOpsAuthStatus(): Promise<OpsAuthStatus> {
  return opsFetch<OpsAuthStatus>("/api/ops/auth/me");
}

export function loginOps(passcode: string): Promise<OpsAuthStatus> {
  return opsFetch<OpsAuthStatus>("/api/ops/auth/login", {
    method: "POST",
    body: JSON.stringify({ passcode }),
  });
}

export function logoutOps(): Promise<OpsAuthStatus> {
  return opsFetch<OpsAuthStatus>("/api/ops/auth/logout", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function fetchOpsMetrics(): Promise<OpsMetrics> {
  return opsFetch<OpsMetrics>("/api/ops/metrics");
}

export function fetchOpsShipments(
  params: OpsShipmentQueryParams
): Promise<OpsShipmentListResponse> {
  const search = new URLSearchParams();
  if (params.search?.trim()) search.set("search", params.search.trim());
  if (params.reasonCode && params.reasonCode !== "all") {
    search.set("reasonCode", params.reasonCode);
  }
  if (params.paymentMode && params.paymentMode !== "all") {
    search.set("paymentMode", params.paymentMode);
  }
  if (params.status && params.status !== "all") {
    search.set("status", params.status);
  }
  search.set("sortBy", params.sortBy);
  search.set("sortDir", params.sortDir);
  search.set("page", String(params.page));
  search.set("perPage", String(params.perPage));
  return opsFetch<OpsShipmentListResponse>(
    `/api/ops/shipments?${search.toString()}`
  );
}

export function fetchOpsConversationDetail(
  conversationId: string
): Promise<OpsConversationDetail> {
  return opsFetch<OpsConversationDetail>(
    `/api/ops/conversations/${encodeURIComponent(conversationId)}`
  );
}

export function initiateOpsTakeover(
  conversationId: string
): Promise<OpsTakeoverResponse> {
  // Never sends operatorId or tenantId from the browser; both are derived server-side.
  return opsFetch<OpsTakeoverResponse>(
    `/api/ops/conversations/${encodeURIComponent(conversationId)}/takeover`,
    { method: "POST", body: JSON.stringify({}) }
  );
}
