import type { PrismaClient } from "@prisma/client";
import {
  computeConversationLeaseFromEnv,
  type EnvConfig,
} from "../config/env.js";
import {
  LlmIntentExtractor,
  type IntentExtractor,
} from "../llm/extractor.js";
import { createLlmProviderFromEnv } from "../llm/factory.js";
import type { FetchLike } from "../llm/providers/httpHelpers.js";
import {
  LlmResponseGenerator,
  type ResponseGenerator,
} from "../llm/responder.js";
import type { LlmProvider } from "../llm/types.js";
import {
  createPrismaConversationRepository,
  type ConversationRepository,
} from "../repositories/conversationRepository.js";
import { getPrismaClient } from "../repositories/prisma.js";
import {
  createPrismaWritebackRepository,
  type WritebackRepository,
} from "../repositories/writebackRepository.js";
import { TmsClient } from "../tms/client.js";
import type { Logger } from "../utils/logger.js";
import { ConversationEngine } from "./conversationEngine.js";
import { WritebackService } from "./writebackService.js";

export interface CreateConversationEngineFromEnvDeps {
  env: EnvConfig;
  prisma?: PrismaClient;
  logger?: Logger;
  repository?: ConversationRepository;
  writebackRepository?: WritebackRepository;
  tmsClient?: TmsClient;
  tmsFetchImpl?: FetchLike;
  llmProvider?: LlmProvider;
  llmFetchImpl?: FetchLike;
  intentExtractor?: IntentExtractor;
  responseGenerator?: ResponseGenerator;
}

/**
 * Production construction path. Derives the processing lease from the exact
 * env-configured LLM/TMS retry, backoff, and rate-limiter budgets and wires it
 * into both the engine and the PostgreSQL conversation repository.
 */
export function createConversationEngineFromEnv(
  deps: CreateConversationEngineFromEnvDeps
): ConversationEngine {
  const { env, logger } = deps;
  const leaseMs = computeConversationLeaseFromEnv(env);
  const prisma = deps.prisma ?? getPrismaClient();

  const repository =
    deps.repository ??
    createPrismaConversationRepository(prisma, {
      leaseMs,
      defaultLeaseMs: leaseMs,
    });

  const tmsClient =
    deps.tmsClient ??
    new TmsClient({
      baseUrl: env.TMS_BASE_URL,
      timeoutMs: env.TMS_TIMEOUT_MS,
      maxRetries: env.TMS_MAX_RETRIES,
      fetchImpl: deps.tmsFetchImpl,
      logger,
    });

  const writebackRepository =
    deps.writebackRepository ?? createPrismaWritebackRepository(prisma);
  const writebackService = new WritebackService({
    repository: writebackRepository,
    tmsClient,
    logger,
  });

  const provider =
    deps.llmProvider ??
    (env.LLM_PROVIDER === "none"
      ? undefined
      : createLlmProviderFromEnv(env, {
          fetchImpl: deps.llmFetchImpl,
          logger,
        }));

  const intentExtractor =
    deps.intentExtractor ??
    (provider && provider.isConfigured
      ? new LlmIntentExtractor({ provider, logger })
      : undefined);
  const responseGenerator =
    deps.responseGenerator ??
    (provider && provider.isConfigured
      ? new LlmResponseGenerator({ provider, logger })
      : undefined);

  return new ConversationEngine({
    repository,
    tmsClient,
    writebackService,
    intentExtractor,
    responseGenerator,
    logger,
    leaseMs,
  });
}
