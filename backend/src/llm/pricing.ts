export interface ModelTokenPricingUsd {
  /** USD per 1,000,000 input tokens (standard global paid tier). */
  inputUsdPer1M: number;
  /** USD per 1,000,000 output tokens (including thinking tokens where billed together). */
  outputUsdPer1M: number;
  /** Reference source label for transparent reporting (estimated, not invoice billing). */
  source: string;
}

/**
 * Snapshot FX rate for USD -> INR (Dec 2026 average range ~92.07-93.15).
 * Override via LLM_USD_TO_INR for exact finance reporting. Always treated as an estimate.
 */
export const DEFAULT_USD_TO_INR_RATE = 92.75;

/**
 * Verified model-specific paid-tier token pricing (global standard tier).
 * Unlisted models intentionally return undefined so cost is reported as unavailable
 * rather than invented.
 */
export const VERIFIED_MODEL_PRICING_USD: Readonly<Record<string, ModelTokenPricingUsd>> = {
  "gemini-3.5-flash-lite": {
    inputUsdPer1M: 0.3,
    outputUsdPer1M: 2.5,
    source: "Google Gemini API / Vertex AI global standard tier (verified Dec 2026)",
  },
  "gemini-2.5-flash-lite": {
    inputUsdPer1M: 0.1,
    outputUsdPer1M: 0.4,
    source: "Google Gemini Developer API standard tier (verified Dec 2026)",
  },
};

export function getVerifiedModelPricing(
  model: string
): ModelTokenPricingUsd | undefined {
  const normalized = model.trim().toLowerCase();
  return VERIFIED_MODEL_PRICING_USD[normalized];
}

/**
 * Computes estimated INR cost for a single successful LLM completion.
 * Returns undefined when model pricing is unverified or inputs are invalid.
 * Callers must pass token counts from the successful 2xx response only so failed
 * retries are never double-counted.
 */
export function estimateLlmCostInr(params: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  usdToInrRate?: number;
}): number | undefined {
  const pricing = getVerifiedModelPricing(params.model);
  if (!pricing) {
    return undefined;
  }
  const inputTokens = Math.max(0, Math.trunc(params.inputTokens));
  const outputTokens = Math.max(0, Math.trunc(params.outputTokens));
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) {
    return undefined;
  }
  const fxRate = params.usdToInrRate ?? DEFAULT_USD_TO_INR_RATE;
  if (!Number.isFinite(fxRate) || fxRate <= 0) {
    return undefined;
  }

  const usdCost =
    (inputTokens / 1_000_000) * pricing.inputUsdPer1M +
    (outputTokens / 1_000_000) * pricing.outputUsdPer1M;
  const inrCost = usdCost * fxRate;
  return Number(inrCost.toFixed(6));
}
