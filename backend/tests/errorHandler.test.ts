import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createErrorHandler, notFoundHandler } from "../src/middleware/errorHandler.js";
import { createRequestLogger } from "../src/middleware/requestLogger.js";
import { validateBody } from "../src/middleware/validate.js";
import { ConflictError } from "../src/utils/errors.js";
import { createLogger } from "../src/utils/logger.js";

function buildTestErrorApp(logs: string[]) {
  const logger = createLogger("info", (line) => logs.push(line));
  const app = express();
  app.use(createRequestLogger(logger));
  app.use(express.json());

  app.post(
    "/test/validate",
    validateBody(z.object({ awb: z.string().min(5), slot: z.enum(["morning", "afternoon", "evening"]) })),
    (_req, res) => {
      res.status(200).json({ ok: true });
    }
  );

  app.get("/test/conflict", (_req, _res, next) => {
    next(new ConflictError("Duplicate operation"));
  });

  app.get("/test/boom", () => {
    throw new Error(
      "Connection failed to postgresql://reloop:topsecret@localhost:5432/db for 9876543210 Bearer secret_key_abc"
    );
  });

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}

describe("centralized error handling", () => {
  it("returns 404 NOT_FOUND for unknown routes", async () => {
    const logs: string[] = [];
    const app = buildTestErrorApp(logs);

    const res = await request(app).get("/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({
      code: "NOT_FOUND",
      message: "Route not found: GET /does-not-exist",
    });
    expect(res.body.error.stack).toBeUndefined();
  });

  it("returns 400 VALIDATION_ERROR from Zod body validation without echoing raw payload", async () => {
    const logs: string[] = [];
    const app = buildTestErrorApp(logs);

    const res = await request(app)
      .post("/test/validate")
      .send({ awb: "12", slot: "midnight", phone: "9876543210" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(res.body.error.details)).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("9876543210");
  });

  it("maps AppError subclasses to their HTTP status and code", async () => {
    const logs: string[] = [];
    const app = buildTestErrorApp(logs);

    const res = await request(app).get("/test/conflict");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "CONFLICT",
      message: "Duplicate operation",
    });
  });

  it("sanitizes unexpected 500 errors in response and logs without exposing stack traces or secrets", async () => {
    const logs: string[] = [];
    const app = buildTestErrorApp(logs);

    const res = await request(app).get("/test/boom");

    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    });
    expect(res.body.error.stack).toBeUndefined();
    const responseText = JSON.stringify(res.body);
    expect(responseText).not.toContain("topsecret");
    expect(responseText).not.toContain("9876543210");
    expect(responseText).not.toContain("secret_key_abc");

    const allLogs = logs.join("\n");
    expect(allLogs).not.toContain("topsecret");
    expect(allLogs).not.toContain("9876543210");
    expect(allLogs).not.toContain("secret_key_abc");
    expect(allLogs).not.toContain("at ");
  });
});
