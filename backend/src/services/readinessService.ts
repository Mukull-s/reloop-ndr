import type { DatabaseReadinessResult } from "../repositories/prisma.js";
import type { Logger } from "../utils/logger.js";

export interface ReadinessResponse {
  ok: boolean;
  status: "ready" | "not_ready";
  checks: {
    database: "up" | "down";
  };
  error?: {
    code: "DATABASE_UNAVAILABLE";
    message: string;
  };
  timestamp: string;
}

export interface ReadinessService {
  getReadiness(): Promise<ReadinessResponse>;
}

export interface ReadinessServiceDeps {
  checkDatabase: () => Promise<DatabaseReadinessResult>;
  logger: Logger;
}

export function createReadinessService(deps: ReadinessServiceDeps): ReadinessService {
  return {
    async getReadiness(): Promise<ReadinessResponse> {
      const dbResult = await deps.checkDatabase();
      const timestamp = new Date().toISOString();

      if (!dbResult.ready) {
        deps.logger.error("Database readiness check failed", {
          error: dbResult.error ?? new Error("Database unavailable"),
        });
        return {
          ok: false,
          status: "not_ready",
          checks: { database: "down" },
          error: {
            code: "DATABASE_UNAVAILABLE",
            message: "Database readiness check failed",
          },
          timestamp,
        };
      }

      return {
        ok: true,
        status: "ready",
        checks: { database: "up" },
        timestamp,
      };
    },
  };
}
