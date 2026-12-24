import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";
import express, { type Express } from "express";
import {
  computeConversationLeaseFromEnv,
  type EnvConfig,
} from "./config/env.js";
import { createErrorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createRequestLogger } from "./middleware/requestLogger.js";
import { securityHeadersMiddleware } from "./middleware/security.js";
import { createPrismaConversationRepository } from "./repositories/conversationRepository.js";
import { createPrismaEvalRepository } from "./repositories/evalRepository.js";
import { createPrismaNdrIngestionRepository } from "./repositories/ndrIngestionRepository.js";
import { createPrismaOpsRepository } from "./repositories/opsRepository.js";
import { checkDatabaseReadiness, getPrismaClient } from "./repositories/prisma.js";
import { createRootRouter } from "./routes/index.js";
import type { DemoRouterOptions } from "./routes/demo.js";
import type { OpsRouterOptions } from "./routes/ops.js";
import { createConversationEngineFromEnv } from "./services/conversationEngineFactory.js";
import { EvalApiKeyVault } from "./services/evalApiKeyVault.js";
import { EvalConversationService } from "./services/evalConversationService.js";
import { createHealthService, type HealthService } from "./services/healthService.js";
import { OpsService } from "./services/opsService.js";
import { createReadinessService, type ReadinessService } from "./services/readinessService.js";
import { TmsClient } from "./tms/client.js";
import { createLogger, type Logger } from "./utils/logger.js";

export interface AppDependencies {
  env: EnvConfig;
  logger?: Logger;
  healthService?: HealthService;
  readinessService?: ReadinessService;
  prisma?: PrismaClient;
  tmsClient?: TmsClient;
  evalService?: EvalConversationService;
  evalRequestTimeoutMs?: number;
  opsService?: OpsService;
}

export function createApp(deps: AppDependencies): Express {
  const logger = deps.logger ?? createLogger(deps.env.LOG_LEVEL);
  const healthService = deps.healthService ?? createHealthService(deps.env.NODE_ENV);
  const readinessService =
    deps.readinessService ??
    createReadinessService({
      checkDatabase: () => checkDatabaseReadiness(),
      logger,
    });

  let sharedConversationEngine: ReturnType<typeof createConversationEngineFromEnv> | undefined;
  let sharedPrisma: PrismaClient | undefined = deps.prisma;
  let sharedTmsClient: TmsClient | undefined = deps.tmsClient;

  const ensurePrisma = () => {
    sharedPrisma = sharedPrisma ?? getPrismaClient();
    return sharedPrisma;
  };
  const ensureTmsClient = () => {
    sharedTmsClient =
      sharedTmsClient ??
      new TmsClient({
        baseUrl: deps.env.TMS_BASE_URL,
        timeoutMs: deps.env.TMS_TIMEOUT_MS,
        maxRetries: deps.env.TMS_MAX_RETRIES,
        logger,
      });
    return sharedTmsClient;
  };

  let evalService = deps.evalService;
  let evalRequestTimeoutMs = deps.evalRequestTimeoutMs;
  if (deps.env.ENABLE_EVAL_ROUTES && !evalService) {
    const prisma = ensurePrisma();
    const leaseMs = computeConversationLeaseFromEnv(deps.env);
    const tmsClient = ensureTmsClient();
    const conversationRepo = createPrismaConversationRepository(prisma, {
      leaseMs,
      defaultLeaseMs: leaseMs,
    });
    const conversationEngine = createConversationEngineFromEnv({
      env: deps.env,
      prisma,
      repository: conversationRepo,
      tmsClient,
      logger,
    });
    sharedConversationEngine = conversationEngine;
    const keyVault = new EvalApiKeyVault({
      encryptionKeyHex: deps.env.PII_ENCRYPTION_KEY,
    });
    evalService = new EvalConversationService({
      evalRepo: createPrismaEvalRepository(prisma),
      ingestionRepo: createPrismaNdrIngestionRepository(prisma),
      conversationRepo,
      conversationEngine,
      tmsClient,
      keyVault,
      piiEncryptionKey: deps.env.PII_ENCRYPTION_KEY,
      piiHmacKey: deps.env.PII_HMAC_KEY,
      fallbackOpsApiKey: deps.env.TMS_API_KEY,
      logger,
    });
    evalRequestTimeoutMs =
      evalRequestTimeoutMs ?? Math.min(leaseMs, 180_000);
  }

  let demoConfig: DemoRouterOptions | undefined;
  if (deps.env.ENABLE_DEMO_BFF && evalService && deps.env.TMS_API_KEY) {
    demoConfig = {
      evalService,
      tmsClient: ensureTmsClient(),
      tmsApiKey: deps.env.TMS_API_KEY,
      allowedOrigin: deps.env.APP_ORIGIN,
      requestTimeoutMs: evalRequestTimeoutMs,
    };
  }

  let opsConfig: OpsRouterOptions | undefined;
  if (deps.env.ENABLE_OPS_ROUTES) {
    if (!deps.env.OPS_API_TOKEN || !deps.env.OPS_TENANT_ID) {
      throw new Error(
        "OPS_API_TOKEN and OPS_TENANT_ID are required when ENABLE_OPS_ROUTES=true"
      );
    }
    const sessionSecret =
      deps.env.OPS_SESSION_SECRET ??
      (deps.env.NODE_ENV === "production"
        ? (() => {
            throw new Error(
              "OPS_SESSION_SECRET is required in production when ENABLE_OPS_ROUTES=true"
            );
          })()
        : crypto.createHash("sha256").update(`dev:${deps.env.OPS_API_TOKEN}`).digest("hex"));
    let opsService = deps.opsService;
    if (!opsService) {
      const prisma = ensurePrisma();
      const leaseMs = computeConversationLeaseFromEnv(deps.env);
      const engine =
        sharedConversationEngine ??
        createConversationEngineFromEnv({
          env: deps.env,
          prisma,
          repository: createPrismaConversationRepository(prisma, {
            leaseMs,
            defaultLeaseMs: leaseMs,
          }),
          tmsClient: ensureTmsClient(),
          logger,
        });
      opsService = new OpsService({
        opsRepo: createPrismaOpsRepository(prisma),
        conversationEngine: engine,
      });
    }
    opsConfig = {
      opsService,
      apiToken: deps.env.OPS_API_TOKEN,
      sessionSecret,
      loginPasscode: deps.env.DEMO_OPS_PASSCODE ?? deps.env.OPS_API_TOKEN,
      tenantId: deps.env.OPS_TENANT_ID,
      operatorId: deps.env.OPS_OPERATOR_ID,
      isProduction: deps.env.NODE_ENV === "production",
      allowedOrigin: deps.env.APP_ORIGIN,
    };
  }

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(securityHeadersMiddleware);
  app.use(createRequestLogger(logger));
  app.use(express.json({ limit: "256kb" }));

  app.use(
    createRootRouter({
      healthService,
      readinessService,
      evalService: deps.env.ENABLE_EVAL_ROUTES ? evalService : undefined,
      evalRequestTimeoutMs,
      demo: demoConfig,
      ops: opsConfig,
    })
  );

  // Serve built React SPA from the same Express origin when STATIC_DIR / frontend/dist exists.
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateStaticDir =
    deps.env.STATIC_DIR ?? path.resolve(currentDir, "../../frontend/dist");
  const indexHtmlPath = path.join(candidateStaticDir, "index.html");
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(candidateStaticDir, { index: false, maxAge: "1h" }));
    app.get("*", (req, res, next) => {
      if (
        req.path === "/health" ||
        req.path === "/ready" ||
        req.path === "/api" ||
        req.path.startsWith("/api/")
      ) {
        next();
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.sendFile(indexHtmlPath);
    });
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
