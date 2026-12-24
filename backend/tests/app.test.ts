import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";

describe("createApp startup and middleware", () => {
  it("disables x-powered-by, propagates x-request-id, and never logs authorization headers", async () => {
    const logs: string[] = [];
    const env = parseEnv({
      NODE_ENV: "test",
      PORT: "4100",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
      TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
      ENABLE_EVAL_ROUTES: "false",
      ENABLE_TMS_POLLER: "false",
    });
    const logger = createLogger("info", (line) => logs.push(line));
    const app = createApp({ env, logger });

    const res = await request(app)
      .get("/health")
      .set("Authorization", "Bearer super_secret_header_key")
      .set("x-request-id", "req_test_123456");

    expect(res.status).toBe(200);
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-request-id"]).toBe("req_test_123456");

    const logText = logs.join("\n");
    expect(logText).toContain("req_test_123456");
    expect(logText).not.toContain("super_secret_header_key");
  });

  it("handles malformed JSON payloads with clean 400 INVALID_JSON", async () => {
    const logs: string[] = [];
    const env = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
    });
    const app = createApp({ env, logger: createLogger("warn", (line) => logs.push(line)) });

    const res = await request(app)
      .post("/health")
      .set("Content-Type", "application/json")
      .send("{invalid-json");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: "INVALID_JSON",
      message: "Malformed JSON request body",
    });
  });
});
