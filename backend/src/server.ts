import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createPrismaNdrIngestionRepository } from "./repositories/ndrIngestionRepository.js";
import { connectPrisma, disconnectPrisma, getPrismaClient } from "./repositories/prisma.js";
import { createConversationEngineFromEnv } from "./services/conversationEngineFactory.js";
import { NdrIngestionService } from "./services/ndrIngestionService.js";
import { TmsClient } from "./tms/client.js";
import { createLogger } from "./utils/logger.js";
import { computeKeyedHmac } from "./utils/pii.js";
import { NdrPollingWorker } from "./workers/ndrPoller.js";

async function startServer(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL);

  await connectPrisma();
  logger.info("Connected to PostgreSQL database");

  const prisma = getPrismaClient();
  const tmsClient =
    env.ENABLE_TMS_POLLER || env.ENABLE_EVAL_ROUTES
      ? new TmsClient({
          baseUrl: env.TMS_BASE_URL,
          timeoutMs: env.TMS_TIMEOUT_MS,
          maxRetries: env.TMS_MAX_RETRIES,
          logger,
        })
      : undefined;

  let poller: NdrPollingWorker | null = null;
  if (env.ENABLE_TMS_POLLER) {
    if (!env.TMS_API_KEY) {
      throw new Error("TMS_API_KEY is required when ENABLE_TMS_POLLER=true");
    }
    const ingestionRepo = createPrismaNdrIngestionRepository(prisma);
    const tenant = await ingestionRepo.ensureTenant({
      name: env.TMS_TENANT_NAME,
      apiKeyHmac: computeKeyedHmac(env.TMS_API_KEY, env.PII_HMAC_KEY),
      source: "ops",
    });
    const conversationEngine = createConversationEngineFromEnv({
      env,
      prisma,
      tmsClient,
      logger,
    });
    const ingestionService = new NdrIngestionService({
      repository: ingestionRepo,
      tmsClient: tmsClient!,
      conversationEngine,
      logger,
      piiEncryptionKey: env.PII_ENCRYPTION_KEY,
      piiHmacKey: env.PII_HMAC_KEY,
      staleRunningLeaseMs: env.TMS_POLL_LEASE_MS,
      heartbeatIntervalMs: env.TMS_POLL_HEARTBEAT_MS,
    });
    poller = new NdrPollingWorker({
      ingestionService,
      tenantId: tenant.id,
      apiKey: env.TMS_API_KEY,
      intervalMs: env.TMS_POLL_INTERVAL_MS,
      pageSize: env.TMS_POLL_PAGE_SIZE,
      logger,
    });
    poller.start();
  }

  const app = createApp({ env, logger, prisma, tmsClient });

  const server = app.listen(env.PORT, () => {
    logger.info("Reloop backend server listening", {
      port: env.PORT,
      environment: env.NODE_ENV,
      evalRoutesEnabled: env.ENABLE_EVAL_ROUTES,
      tmsPollerEnabled: env.ENABLE_TMS_POLLER,
    });
  });

  const shutdown = (signal: string): void => {
    logger.info("Shutdown signal received", { signal });
    server.close(async (closeErr) => {
      if (closeErr) {
        logger.error("Error closing HTTP server", { error: closeErr });
        process.exitCode = 1;
      }
      if (poller) {
        await poller.stop();
      }
      await disconnectPrisma();
      process.exit();
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

void startServer().catch((err: unknown) => {
  const logger = createLogger("error");
  logger.error("Fatal server startup failure", {
    error: err instanceof Error ? err : new Error("Unknown startup failure"),
  });
  process.exit(1);
});
