import type { EnvConfig } from "../config/env.js";

export interface HealthStatus {
  ok: true;
  service: "reloop-backend";
  status: "healthy";
  environment: EnvConfig["NODE_ENV"];
  timestamp: string;
}

export interface HealthService {
  getHealth(): HealthStatus;
}

export function createHealthService(environment: EnvConfig["NODE_ENV"]): HealthService {
  return {
    getHealth(): HealthStatus {
      return {
        ok: true,
        service: "reloop-backend",
        status: "healthy",
        environment,
        timestamp: new Date().toISOString(),
      };
    },
  };
}
