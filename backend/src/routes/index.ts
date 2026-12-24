import { Router } from "express";
import { createDemoRouter, type DemoRouterOptions } from "./demo.js";
import { createEvalRouter } from "./eval.js";
import { createHealthRouter } from "./health.js";
import { createOpsRouter, type OpsRouterOptions } from "./ops.js";
import { createReadyRouter } from "./ready.js";
import type { EvalConversationService } from "../services/evalConversationService.js";
import type { HealthService } from "../services/healthService.js";
import type { ReadinessService } from "../services/readinessService.js";

export interface RootRouterDeps {
  healthService: HealthService;
  readinessService: ReadinessService;
  evalService?: EvalConversationService;
  evalRequestTimeoutMs?: number;
  demo?: DemoRouterOptions;
  ops?: OpsRouterOptions;
}

export function createRootRouter(deps: RootRouterDeps): Router {
  const router = Router();
  router.use("/health", createHealthRouter(deps.healthService));
  router.use("/ready", createReadyRouter(deps.readinessService));
  if (deps.evalService) {
    router.use(
      "/api/eval",
      createEvalRouter({
        evalService: deps.evalService,
        requestTimeoutMs: deps.evalRequestTimeoutMs,
      })
    );
  }
  if (deps.demo) {
    router.use("/api/demo", createDemoRouter(deps.demo));
  }
  if (deps.ops) {
    router.use("/api/ops", createOpsRouter(deps.ops));
  }
  return router;
}
