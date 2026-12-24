import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { createReadinessService } from "../src/services/readinessService.js";
import { createLogger } from "../src/utils/logger.js";

function makeAppWithReadiness(
  checkDatabase: () => Promise<{ ready: boolean; error?: Error }>
) {
  const logs: string[] = [];
  const env = parseEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
    TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
  });
  const logger = createLogger("info", (line) => logs.push(line));
  const readinessService = createReadinessService({ checkDatabase, logger });
  return { app: createApp({ env, logger, readinessService }), logs };
}

describe("GET /ready", () => {
  it("returns 200 ready when PostgreSQL connectivity check passes", async () => {
    const { app } = makeAppWithReadiness(async () => ({ ready: true }));

    const res = await request(app).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      status: "ready",
      checks: { database: "up" },
    });
    expect(typeof res.body.timestamp).toBe("string");
  });

  it("returns 503 with sanitized error when database is unavailable and leaves /health alive", async () => {
    const { app, logs } = makeAppWithReadiness(async () => ({
      ready: false,
      error: new Error("Failed connecting to postgresql://reloop:super_secret_pw@db:5432/reloop"),
    }));

    const readyRes = await request(app).get("/ready");
    expect(readyRes.status).toBe(503);
    expect(readyRes.body).toMatchObject({
      ok: false,
      status: "not_ready",
      checks: { database: "down" },
      error: {
        code: "DATABASE_UNAVAILABLE",
        message: "Database readiness check failed",
      },
    });

    const readyText = JSON.stringify(readyRes.body);
    expect(readyText).not.toContain("super_secret_pw");
    expect(readyText).not.toContain("postgresql://");

    const logText = logs.join("\n");
    expect(logText).not.toContain("super_secret_pw");

    const healthRes = await request(app).get("/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.ok).toBe(true);
  });
});
