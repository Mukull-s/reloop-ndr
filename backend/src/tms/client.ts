import type { ZodType } from "zod";
import { sanitizeValue, type Logger } from "../utils/logger.js";
import { TmsError } from "./errors.js";
import { TmsRateLimiter } from "./rateLimiter.js";
import {
  AddressUpdateRequestSchema,
  OptOutRequestSchema,
  PaymentModeRequestSchema,
  ReattemptRequestSchema,
  RtoRequestSchema,
  TmsErrorBodySchema,
  TmsNdrListResponseSchema,
  TmsPincodeResponseSchema,
  TmsShipmentResponseSchema,
  TmsWriteBodyWrapperSchema,
  type AddressUpdateRequest,
  type OptOutRequest,
  type PaymentModeRequest,
  type ReattemptRequest,
  type RtoRequest,
  type TmsNdrItem,
  type TmsNdrListResponse,
  type TmsPincodeResult,
  type TmsShipmentResponse,
  type TmsWriteResult,
} from "./schemas.js";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface TmsClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  rateLimiter?: TmsRateLimiter;
  fetchImpl?: FetchLike;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const DEFAULT_BASE_URL = "https://d2fx6o52qv8n2b.cloudfront.net";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
export const TMS_RETRY_BASE_BACKOFF_MS = 250;
export const TMS_RETRY_MAX_BACKOFF_MS = 4_000;
const DEFAULT_BASE_BACKOFF_MS = TMS_RETRY_BASE_BACKOFF_MS;
const DEFAULT_MAX_BACKOFF_MS = TMS_RETRY_MAX_BACKOFF_MS;
const MAX_PER_PAGE = 50;
const DEFAULT_MAX_PAGINATION_PAGES = 200;

const RETRYABLE_SERVER_STATUSES = new Set([500, 502, 503, 504]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterHeader(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const deltaSeconds = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.max(1, deltaSeconds);
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

export class TmsClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly rateLimiter: TmsRateLimiter;
  private readonly fetchImpl: FetchLike;
  private readonly logger?: Logger;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(options: TmsClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.rateLimiter = options.rateLimiter ?? new TmsRateLimiter();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.logger = options.logger;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? (() => Math.random());
  }

  private computeBackoffMs(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
    const jitter = Math.floor(this.random() * Math.max(1, Math.floor(exp * 0.25)));
    return exp + jitter;
  }

  private async executeRequest(params: {
    apiKey: string;
    method: "GET" | "POST";
    path: string;
    body?: unknown;
    idempotencyKey?: string;
    isWrite: boolean;
  }): Promise<{ status: number; parsedBody: unknown }> {
    if (!params.apiKey || !params.apiKey.trim()) {
      throw new TmsError({
        kind: "auth",
        message: "TMS API key is required",
        statusCode: 401,
        retryable: false,
        ambiguousOutcome: false,
      });
    }

    const url = `${this.baseUrl}${params.path}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      await this.rateLimiter.acquireSlot(params.apiKey);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const startedAt = Date.now();

      let response: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${params.apiKey}`,
          Accept: "application/json",
        };
        if (params.body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        if (params.idempotencyKey) {
          headers["Idempotency-Key"] = params.idempotencyKey;
        }

        response = await this.fetchImpl(url, {
          method: params.method,
          headers,
          body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const timeout = isAbortError(err);
        const tmsErr = new TmsError({
          kind: timeout ? "timeout" : "network",
          message: timeout ? "TMS request timed out" : "TMS network request failed",
          statusCode: timeout ? 504 : 502,
          retryable: !params.isWrite,
          ambiguousOutcome: params.isWrite,
        });

        this.logger?.warn("TMS transport error", {
          method: params.method,
          path: params.path.split("?")[0],
          attempt,
          durationMs: Date.now() - startedAt,
          kind: tmsErr.kind,
          ambiguousOutcome: tmsErr.ambiguousOutcome,
        });

        // Never blindly retry a write after a timeout or lost network response.
        if (params.isWrite || attempt >= this.maxRetries) {
          throw tmsErr;
        }
        await this.sleep(this.computeBackoffMs(attempt));
        continue;
      }

      clearTimeout(timer);

      let parsedBody: unknown = null;
      const rawText = await response.text();
      if (rawText.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawText) as unknown;
        } catch {
          if (response.ok) {
            throw new TmsError({
              kind: "invalid_response",
              message: "TMS returned non-JSON response body",
              statusCode: 502,
              retryable: false,
              ambiguousOutcome: params.isWrite,
            });
          }
          parsedBody = null;
        }
      }

      if (response.ok) {
        this.logger?.debug("TMS request succeeded", {
          method: params.method,
          path: params.path.split("?")[0],
          statusCode: response.status,
          attempt,
          durationMs: Date.now() - startedAt,
        });
        return { status: response.status, parsedBody };
      }

      const tmsErrorParsed = TmsErrorBodySchema.safeParse(parsedBody);
      const tmsCode = tmsErrorParsed.success ? tmsErrorParsed.data.error.code : undefined;

      if (response.status === 429) {
        const retryAfterSeconds =
          parseRetryAfterHeader(response.headers.get("retry-after")) ?? 1;
        this.rateLimiter.notifyRateLimited(params.apiKey, retryAfterSeconds);

        const rateErr = new TmsError({
          kind: "rate_limit",
          message: "TMS rate limit exceeded",
          statusCode: 429,
          tmsCode,
          retryAfterSeconds,
          retryable: true,
          ambiguousOutcome: false,
        });

        this.logger?.warn("TMS rate limited", {
          method: params.method,
          path: params.path.split("?")[0],
          statusCode: 429,
          retryAfterSeconds,
          attempt,
        });

        if (attempt >= this.maxRetries) {
          throw rateErr;
        }
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new TmsError({
          kind: "auth",
          message: "TMS authentication failed",
          statusCode: response.status,
          tmsCode,
          retryable: false,
          ambiguousOutcome: false,
        });
      }

      if (response.status === 404) {
        throw new TmsError({
          kind: "not_found",
          message: "TMS resource not found",
          statusCode: 404,
          tmsCode,
          retryable: false,
          ambiguousOutcome: false,
        });
      }

      if (RETRYABLE_SERVER_STATUSES.has(response.status)) {
        const serverErr = new TmsError({
          kind: "server",
          message: `TMS server error (${response.status})`,
          statusCode: response.status,
          tmsCode,
          retryable: !params.isWrite,
          ambiguousOutcome: params.isWrite,
        });

        this.logger?.warn("TMS 5xx response", {
          method: params.method,
          path: params.path.split("?")[0],
          statusCode: response.status,
          tmsCode,
          attempt,
          ambiguousOutcome: serverErr.ambiguousOutcome,
        });

        // Do not blindly retry a write on 5xx because the mutation may have committed.
        if (params.isWrite || attempt >= this.maxRetries) {
          throw serverErr;
        }
        await this.sleep(this.computeBackoffMs(attempt));
        continue;
      }

      // Other deterministic 4xx (or non-retryable status)
      throw new TmsError({
        kind: "validation",
        message: `TMS rejected request (${response.status})`,
        statusCode: response.status,
        tmsCode,
        retryable: false,
        ambiguousOutcome: false,
      });
    }

    throw new TmsError({
      kind: "server",
      message: "TMS request failed after retries",
      statusCode: 502,
      retryable: false,
      ambiguousOutcome: params.isWrite,
    });
  }

  private parseOrThrow<T>(schema: ZodType<T>, raw: unknown, label: string): T {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new TmsError({
        kind: "invalid_response",
        message: `TMS returned invalid ${label} schema`,
        statusCode: 502,
        retryable: false,
        ambiguousOutcome: false,
      });
    }
    return parsed.data;
  }

  public async listNdrs(params: {
    apiKey: string;
    status?: "open" | "closed";
    page?: number;
    perPage?: number;
  }): Promise<TmsNdrListResponse> {
    const search = new URLSearchParams();
    if (params.status) {
      search.set("status", params.status);
    }
    const page = Math.max(1, Math.trunc(params.page ?? 1));
    const perPage = Math.max(1, Math.min(MAX_PER_PAGE, Math.trunc(params.perPage ?? MAX_PER_PAGE)));
    search.set("page", String(page));
    search.set("per_page", String(perPage));

    const { parsedBody } = await this.executeRequest({
      apiKey: params.apiKey,
      method: "GET",
      path: `/v1/ndr?${search.toString()}`,
      isWrite: false,
    });

    return this.parseOrThrow(TmsNdrListResponseSchema, parsedBody, "NDR list");
  }

  public async listAllNdrs(params: {
    apiKey: string;
    status?: "open" | "closed";
    maxPages?: number;
  }): Promise<TmsNdrItem[]> {
    const maxPages = Math.max(1, params.maxPages ?? DEFAULT_MAX_PAGINATION_PAGES);
    const results: TmsNdrItem[] = [];
    const visitedPages = new Set<number>();
    let currentPage: number | null = 1;

    while (currentPage !== null) {
      if (visitedPages.has(currentPage) || visitedPages.size >= maxPages) {
        throw new TmsError({
          kind: "invalid_response",
          message: "TMS pagination loop or max page limit exceeded",
          statusCode: 502,
          retryable: false,
          ambiguousOutcome: false,
        });
      }
      visitedPages.add(currentPage);

      const pageResponse = await this.listNdrs({
        apiKey: params.apiKey,
        status: params.status,
        page: currentPage,
        perPage: MAX_PER_PAGE,
      });

      results.push(...pageResponse.data);

      if (pageResponse.next_page === null) {
        break;
      }
      if (pageResponse.next_page <= currentPage) {
        throw new TmsError({
          kind: "invalid_response",
          message: "TMS pagination next_page did not advance",
          statusCode: 502,
          retryable: false,
          ambiguousOutcome: false,
        });
      }
      currentPage = pageResponse.next_page;
    }

    return results;
  }

  public async getNdrByAwb(params: {
    apiKey: string;
    awb: string;
  }): Promise<TmsNdrItem | null> {
    const search = new URLSearchParams({ awb: params.awb });
    const { parsedBody } = await this.executeRequest({
      apiKey: params.apiKey,
      method: "GET",
      path: `/v1/ndr?${search.toString()}`,
      isWrite: false,
    });

    const parsed = this.parseOrThrow(TmsNdrListResponseSchema, parsedBody, "NDR by AWB");
    return parsed.data[0] ?? null;
  }

  public async getShipment(params: {
    apiKey: string;
    awb: string;
  }): Promise<TmsShipmentResponse> {
    const { parsedBody } = await this.executeRequest({
      apiKey: params.apiKey,
      method: "GET",
      path: `/v1/shipments/${encodeURIComponent(params.awb)}`,
      isWrite: false,
    });

    return this.parseOrThrow(TmsShipmentResponseSchema, parsedBody, "shipment");
  }

  public async checkPincode(params: {
    apiKey: string;
    pincode: string;
  }): Promise<TmsPincodeResult> {
    const { parsedBody } = await this.executeRequest({
      apiKey: params.apiKey,
      method: "GET",
      path: `/v1/pincodes/${encodeURIComponent(params.pincode)}`,
      isWrite: false,
    });

    const parsed = this.parseOrThrow(TmsPincodeResponseSchema, parsedBody, "pincode");
    return {
      ...parsed,
      isDeliverable: parsed.valid === true && parsed.serviceable === true,
    };
  }

  private async executeWrite<TReq>(params: {
    apiKey: string;
    awb: string;
    suffix: string;
    idempotencyKey: string;
    schema: ZodType<TReq>;
    payload: TReq;
  }): Promise<TmsWriteResult> {
    if (!params.idempotencyKey || !params.idempotencyKey.trim()) {
      throw new TmsError({
        kind: "validation",
        message: "Idempotency-Key is required for TMS writes",
        statusCode: 400,
        retryable: false,
        ambiguousOutcome: false,
      });
    }

    const validatedPayload = params.schema.parse(params.payload);

    const { status, parsedBody } = await this.executeRequest({
      apiKey: params.apiKey,
      method: "POST",
      path: `/v1/shipments/${encodeURIComponent(params.awb)}/${params.suffix}`,
      body: validatedPayload,
      idempotencyKey: params.idempotencyKey,
      isWrite: true,
    });

    const wrapped =
      parsedBody === null ? null : TmsWriteBodyWrapperSchema.safeParse(parsedBody);

    const rawBody = wrapped && wrapped.success ? wrapped.data : null;
    const sanitized =
      rawBody === null
        ? null
        : (sanitizeValue(rawBody) as Record<string, unknown>);

    return {
      statusCode: status,
      rawBody: sanitized,
      externalRef: sanitized,
    };
  }

  public async postReattempt(params: {
    apiKey: string;
    awb: string;
    idempotencyKey: string;
    payload: ReattemptRequest;
  }): Promise<TmsWriteResult> {
    return this.executeWrite({
      apiKey: params.apiKey,
      awb: params.awb,
      suffix: "reattempt",
      idempotencyKey: params.idempotencyKey,
      schema: ReattemptRequestSchema,
      payload: params.payload,
    });
  }

  public async postAddress(params: {
    apiKey: string;
    awb: string;
    idempotencyKey: string;
    payload: AddressUpdateRequest;
  }): Promise<TmsWriteResult> {
    return this.executeWrite({
      apiKey: params.apiKey,
      awb: params.awb,
      suffix: "address",
      idempotencyKey: params.idempotencyKey,
      schema: AddressUpdateRequestSchema,
      payload: params.payload,
    });
  }

  public async postPaymentMode(params: {
    apiKey: string;
    awb: string;
    idempotencyKey: string;
    payload: PaymentModeRequest;
  }): Promise<TmsWriteResult> {
    return this.executeWrite({
      apiKey: params.apiKey,
      awb: params.awb,
      suffix: "payment-mode",
      idempotencyKey: params.idempotencyKey,
      schema: PaymentModeRequestSchema,
      payload: params.payload,
    });
  }

  public async postRto(params: {
    apiKey: string;
    awb: string;
    idempotencyKey: string;
    payload: RtoRequest;
  }): Promise<TmsWriteResult> {
    return this.executeWrite({
      apiKey: params.apiKey,
      awb: params.awb,
      suffix: "rto",
      idempotencyKey: params.idempotencyKey,
      schema: RtoRequestSchema,
      payload: params.payload,
    });
  }

  public async postOptOut(params: {
    apiKey: string;
    awb: string;
    idempotencyKey: string;
    payload: OptOutRequest;
  }): Promise<TmsWriteResult> {
    return this.executeWrite({
      apiKey: params.apiKey,
      awb: params.awb,
      suffix: "opt-out",
      idempotencyKey: params.idempotencyKey,
      schema: OptOutRequestSchema,
      payload: params.payload,
    });
  }
}
