import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";

function makeTestApp() {
  const logs: string[] = [];
  const env = parseEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
    TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
  });
  const logger = createLogger("info", (line) => logs.push(line));
  return { app: createApp({ env, logger }), logs };
}

describe("GET /health", () => {
  it("returns 200 with healthy JSON payload and no sensitive fields", async () => {
    const { app } = makeTestApp();

    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      service: "reloop-backend",
      status: "healthy",
      environment: "test",
    });
    expect(typeof response.body.timestamp).toBe("string");
    expect(JSON.stringify(response.body)).not.toContain("postgresql://");
  });
});
