import type { Logger } from "../../utils/logger.js";
import { LlmError } from "../types.js";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface ProviderHttpOptions {
  timeoutMs: number;
  maxRetries: number;
  baseBackoffMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export const LLM_RETRY_BASE_BACKOFF_MS = 250;
export const LLM_RETRY_MAX_BACKOFF_MS = 3_000;
export const LLM_RETRY_MAX_JITTER_MS = 100;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

export async function postJsonWithBoundedRetry(params: {
  providerName: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  options: ProviderHttpOptions;
}): Promise<unknown> {
  const fetchImpl = params.options.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = params.options.sleep ?? defaultSleep;
  const random = params.options.random ?? (() => Math.random());
  const baseBackoffMs = params.options.baseBackoffMs ?? LLM_RETRY_BASE_BACKOFF_MS;
  const maxRetries = Math.max(0, Math.min(params.options.maxRetries, 3));

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.options.timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(params.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...params.headers,
        },
        body: JSON.stringify(params.body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const timeout = isAbortError(err);
      const llmErr = new LlmError({
        kind: timeout ? "timeout" : "network",
        message: timeout ? "LLM provider timed out" : "LLM network error",
        statusCode: timeout ? 504 : 502,
        retryable: true,
      });
      params.options.logger?.warn("LLM transport error", {
        provider: params.providerName,
        attempt,
        kind: llmErr.kind,
      });
      if (attempt >= maxRetries) {
        throw llmErr;
      }
      const exp = Math.min(LLM_RETRY_MAX_BACKOFF_MS, baseBackoffMs * 2 ** attempt);
      await sleep(exp + Math.floor(random() * LLM_RETRY_MAX_JITTER_MS));
      continue;
    }

    clearTimeout(timer);

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        if (response.ok) {
          throw new LlmError({
            kind: "invalid_output",
            message: "LLM provider returned non-JSON HTTP response",
            statusCode: 502,
            retryable: false,
          });
        }
      }
    }

    if (response.ok) {
      return parsed;
    }

    if (response.status === 401 || response.status === 403) {
      throw new LlmError({
        kind: "auth",
        message: "LLM provider authentication failed",
        statusCode: response.status,
        retryable: false,
      });
    }

    if (RETRYABLE_STATUSES.has(response.status)) {
      const llmErr = new LlmError({
        kind: response.status === 429 ? "rate_limit" : "server",
        message: `LLM provider error (${response.status})`,
        statusCode: response.status,
        retryable: true,
      });
      params.options.logger?.warn("LLM retryable HTTP error", {
        provider: params.providerName,
        statusCode: response.status,
        attempt,
      });
      if (attempt >= maxRetries) {
        throw llmErr;
      }
      const exp = Math.min(LLM_RETRY_MAX_BACKOFF_MS, baseBackoffMs * 2 ** attempt);
      await sleep(exp + Math.floor(random() * LLM_RETRY_MAX_JITTER_MS));
      continue;
    }

    throw new LlmError({
      kind: "validation",
      message: `LLM provider rejected request (${response.status})`,
      statusCode: response.status,
      retryable: false,
    });
  }

  throw new LlmError({
    kind: "server",
    message: "LLM request failed after retries",
    retryable: false,
  });
}
