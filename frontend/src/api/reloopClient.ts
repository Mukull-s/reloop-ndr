import type {
  ApiErrorBody,
  EvalSendMessageResponse,
  EvalStartResponse,
  ShipmentSummary,
} from "../types/reloop";
import { sanitizeDisplayMessage } from "../domain/conversationState";

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly unknownOutcome: boolean;
  public readonly retryAfterSeconds?: number;

  constructor(params: {
    message: string;
    status: number;
    code: string;
    retryable?: boolean;
    unknownOutcome?: boolean;
    retryAfterSeconds?: number;
  }) {
    super(sanitizeDisplayMessage(params.message));
    this.name = "ApiClientError";
    this.status = params.status;
    this.code = params.code;
    this.retryable = params.retryable ?? false;
    this.unknownOutcome = params.unknownOutcome ?? false;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

const REQUEST_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 6_000;

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new ApiClientError({
        message:
          "The request timed out while waiting for backend confirmation. Please retry safely.",
        status: 504,
        code: "REQUEST_TIMEOUT",
        retryable: true,
        unknownOutcome: true,
      });
    }
    throw new ApiClientError({
      message:
        "Could not reach the Reloop server. Check your connection and retry.",
      status: 0,
      code: "NETWORK_ERROR",
      retryable: true,
      unknownOutcome: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const retryRaw = res.headers.get("retry-after");
  const retryAfterSeconds =
    retryRaw && /^\d+$/.test(retryRaw.trim())
      ? Number.parseInt(retryRaw.trim(), 10)
      : undefined;

  let body: ApiErrorBody = {};
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    body = {};
  }

  const code = body.error?.code ?? `HTTP_${res.status}`;
  const rawMessage =
    body.error?.message ??
    (res.status === 429
      ? "Too many requests right now. Please wait a moment and try again."
      : res.status === 504
        ? "Request timed out while waiting for shipment confirmation."
        : res.status >= 500
          ? "The server encountered an error. The outcome may be unconfirmed."
          : "Request could not be processed.");

  const unknownOutcome = res.status === 504 || res.status >= 500;
  const retryable =
    res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;

  return new ApiClientError({
    message: rawMessage,
    status: res.status,
    code,
    retryable,
    unknownOutcome,
    retryAfterSeconds,
  });
}

export interface BackendHealthStatus {
  healthy: boolean;
  ready: boolean;
}

export async function checkBackendHealth(): Promise<BackendHealthStatus> {
  try {
    const [h, r] = await Promise.all([
      fetchWithTimeout("/health", { method: "GET" }, HEALTH_TIMEOUT_MS),
      fetchWithTimeout("/ready", { method: "GET" }, HEALTH_TIMEOUT_MS),
    ]);
    return { healthy: h.ok, ready: r.ok };
  } catch {
    return { healthy: false, ready: false };
  }
}

/**
 * Starts a customer demo conversation via the production server-side BFF POST /api/demo/conversations.
 * The browser sends only { awb }; TMS_API_KEY stays strictly server-side.
 * Dellivery's evaluator routes (/api/eval/*) remain untouched.
 */
export async function startEvalConversation(
  awb: string
): Promise<EvalStartResponse> {
  const res = await fetchWithTimeout(
    "/api/demo/conversations",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ awb: awb.trim() }),
    },
    REQUEST_TIMEOUT_MS
  );
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  const data = (await res.json()) as Partial<EvalStartResponse>;
  if (
    typeof data.conversation_id !== "string" ||
    !Array.isArray(data.messages)
  ) {
    throw new ApiClientError({
      message: "Backend returned an unexpected conversation response.",
      status: 502,
      code: "INVALID_RESPONSE",
      unknownOutcome: false,
    });
  }
  return {
    conversation_id: data.conversation_id,
    messages: data.messages.filter(
      (m): m is { text: string } =>
        Boolean(m) && typeof m === "object" && typeof m.text === "string"
    ),
  };
}

/**
 * Sends a customer demo message via the rate-limited production BFF route
 * POST /api/demo/conversations/:id/messages. Reuses Idempotency-Key on retry.
 */
export async function sendEvalMessage(params: {
  conversationId: string;
  text: string;
  idempotencyKey: string;
}): Promise<EvalSendMessageResponse> {
  const res = await fetchWithTimeout(
    `/api/demo/conversations/${encodeURIComponent(params.conversationId)}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": params.idempotencyKey,
      },
      body: JSON.stringify({ text: params.text }),
    },
    REQUEST_TIMEOUT_MS
  );
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  const data = (await res.json()) as Partial<EvalSendMessageResponse>;
  if (!Array.isArray(data.messages)) {
    throw new ApiClientError({
      message: "Backend returned an unexpected reply payload.",
      status: 502,
      code: "INVALID_RESPONSE",
      unknownOutcome: true,
    });
  }
  return {
    messages: data.messages.filter(
      (m): m is { text: string } =>
        Boolean(m) && typeof m === "object" && typeof m.text === "string"
    ),
  };
}

/**
 * Fetches sanitized open NDR shipments from the production BFF (GET /api/demo/shipments).
 * Returns available: false gracefully when ENABLE_DEMO_BFF=false.
 */
export async function listDemoShipments(
  forceRefresh = false
): Promise<{ items: ShipmentSummary[]; available: boolean }> {
  try {
    const query = forceRefresh ? "?refresh=1" : "";
    const res = await fetchWithTimeout(
      `/api/demo/shipments${query}`,
      { method: "GET", headers: { Accept: "application/json" } },
      12_000
    );
    if (!res.ok) {
      return { items: [], available: false };
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return { items: [], available: false };
    }
    const data = (await res.json()) as { items?: ShipmentSummary[] };
    return {
      items: Array.isArray(data.items) ? data.items : [],
      available: true,
    };
  } catch {
    return { items: [], available: false };
  }
}

/**
 * Fetches sanitized shipment status from the production BFF (GET /api/demo/shipments/:awb).
 * Returns null when unavailable so UI never invents metadata.
 */
export async function fetchDemoShipmentSummary(
  awb: string,
  forceRefresh = false
): Promise<ShipmentSummary | null> {
  try {
    const query = forceRefresh ? "?refresh=1" : "";
    const res = await fetchWithTimeout(
      `/api/demo/shipments/${encodeURIComponent(awb)}${query}`,
      { method: "GET", headers: { Accept: "application/json" } },
      12_000
    );
    if (!res.ok) {
      return null;
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return null;
    }
    return (await res.json()) as ShipmentSummary;
  } catch {
    return null;
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `reloop-${crypto.randomUUID()}`;
  }
  return `reloop-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
