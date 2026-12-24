import { describe, expect, it } from "vitest";
import { maskTextForLlm } from "../src/llm/privacy.js";
import { createLogger } from "../src/utils/logger.js";

describe("structured logger redaction", () => {
  it("redacts authorization headers, API keys, DB credentials, phones, addresses, and raw messages", () => {
    const lines: string[] = [];
    const logger = createLogger("debug", (line) => lines.push(line));

    logger.info("Processing event for Bearer tms_secret_token_12345", {
      authorization: "Bearer tms_secret_token_12345",
      tms_api_key: "tms_live_key_999",
      phone: "9876543210",
      address: "Flat 302, Shanti Apartments, Sector 21",
      raw_message: "Deliver tomorrow morning",
      database_url: "postgresql://reloop:db_password_123@localhost:5432/reloop",
      safeNote: "Customer reachable at +91 9876543210 via postgresql://u:p@host/db",
    });

    expect(lines).toHaveLength(1);
    const serialized = lines[0] ?? "";
    expect(serialized).not.toContain("tms_secret_token_12345");
    expect(serialized).not.toContain("tms_live_key_999");
    expect(serialized).not.toContain("9876543210");
    expect(serialized).not.toContain("Shanti Apartments");
    expect(serialized).not.toContain("Deliver tomorrow morning");
    expect(serialized).not.toContain("db_password_123");

    const parsed = JSON.parse(serialized) as { message: string; meta: Record<string, unknown> };
    expect(parsed.message).toContain("Bearer [REDACTED]");
    expect(parsed.meta.authorization).toBe("[REDACTED]");
    expect(parsed.meta.tms_api_key).toBe("[REDACTED]");
    expect(parsed.meta.phone).toBe("[REDACTED]");
    expect(parsed.meta.address).toBe("[REDACTED]");
    expect(parsed.meta.raw_message).toBe("[REDACTED]");
    expect(parsed.meta.database_url).toBe("[REDACTED]");
    expect(parsed.meta.safeNote).toContain("[REDACTED_PHONE]");
    expect(parsed.meta.safeNote).toContain("postgresql://[REDACTED]");
  });

  it("filters out entries below configured log level", () => {
    const lines: string[] = [];
    const logger = createLogger("warn", (line) => lines.push(line));

    logger.debug("ignored debug");
    logger.info("ignored info");
    logger.warn("emitted warn");

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "warn",
      message: "emitted warn",
    });
  });

  it("LOW-1: masks 0-prefixed/spaced Indian phone numbers and email addresses in logs and LLM text without hiding pincodes", () => {
    const lines: string[] = [];
    const logger = createLogger("info", (line) => lines.push(line));

    logger.info("Reach 09876543210 or 98765 43210 or +91 98765 43210 or alice@example.com pin 560038");
    const logOut = lines[0] ?? "";
    expect(logOut).not.toContain("09876543210");
    expect(logOut).not.toContain("98765 43210");
    expect(logOut).not.toContain("alice@example.com");
    expect(logOut).toContain("[REDACTED_PHONE]");
    expect(logOut).toContain("[REDACTED_EMAIL]");
    expect(logOut).toContain("560038");

    const maskedPrompt = maskTextForLlm(
      "Call 09876543210 or 98765 43210, email bob@example.com, order id 123456, pin 560038"
    );
    expect(maskedPrompt).not.toContain("09876543210");
    expect(maskedPrompt).not.toContain("98765 43210");
    expect(maskedPrompt).not.toContain("bob@example.com");
    expect(maskedPrompt).not.toContain("560038");
    expect(maskedPrompt).toContain("[PHONE]");
    expect(maskedPrompt).toContain("[EMAIL]");
    expect(maskedPrompt).toContain("[PINCODE]");
    expect(maskedPrompt).toContain("123456");
  });
});
