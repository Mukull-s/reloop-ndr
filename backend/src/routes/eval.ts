import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  EvalHttpError,
  type EvalConversationService,
} from "../services/evalConversationService.js";
import { AppError, ValidationError } from "../utils/errors.js";

const StartEvalConversationBodySchema = z.object({
  awb: z.string().trim().min(1, "awb is required").max(128, "awb is too long"),
  tms_api_key: z
    .string()
    .trim()
    .min(1, "tms_api_key is required")
    .max(512, "tms_api_key is too long"),
});

const ConversationIdParamsSchema = z.object({
  id: z.string().uuid("conversation id must be a valid UUID"),
});

const SendEvalMessageBodySchema = z.object({
  text: z.string().trim().min(1, "text is required").max(4000, "text is too long"),
});

const IdempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9._:-]{1,128}$/,
    "Idempotency-Key must be 1-128 characters of [A-Za-z0-9._:-]"
  );

export interface EvalRouterOptions {
  evalService: EvalConversationService;
  requestTimeoutMs?: number;
}

const DEFAULT_EVAL_REQUEST_TIMEOUT_MS = 120_000;

function extractOptionalIdempotencyKey(req: Request): string | undefined {
  const raw = req.header("idempotency-key") ?? req.header("x-idempotency-key");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = IdempotencyKeyHeaderSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError("Invalid Idempotency-Key header", [
      {
        field: "Idempotency-Key",
        message: parsed.error.issues[0]?.message ?? "Invalid Idempotency-Key",
      },
    ]);
  }
  return parsed.data;
}

function forwardEvalError(
  err: unknown,
  res: Response,
  next: NextFunction
): void {
  if (err instanceof EvalHttpError && err.retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(err.retryAfterSeconds));
  }
  next(err);
}

export function createEvalRouter(options: EvalRouterOptions): Router {
  const router = Router();
  const timeoutMs = Math.max(
    500,
    options.requestTimeoutMs ?? DEFAULT_EVAL_REQUEST_TIMEOUT_MS
  );

  // Enforce a bounded per-request timeout on all evaluator routes.
  router.use((_req: Request, res: Response, next: NextFunction) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        const requestId =
          typeof res.locals.requestId === "string"
            ? res.locals.requestId
            : undefined;
        res.status(504).json({
          error: {
            code: "REQUEST_TIMEOUT",
            message: "Evaluation request timed out",
            ...(requestId ? { requestId } : {}),
          },
        });
      }
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    const clear = () => clearTimeout(timer);
    res.once("finish", clear);
    res.once("close", clear);
    next();
  });

  // POST /api/eval/conversations
  router.post(
    "/conversations",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = StartEvalConversationBodySchema.parse(req.body);
        const requestId =
          typeof res.locals.requestId === "string"
            ? res.locals.requestId
            : undefined;

        const result = await options.evalService.startEvalConversation({
          awb: body.awb,
          tmsApiKey: body.tms_api_key,
          requestId,
        });

        if (res.headersSent) {
          return;
        }
        res.status(200).json({
          conversation_id: result.conversationId,
          messages: result.messages,
        });
      } catch (err) {
        if (res.headersSent) {
          return;
        }
        forwardEvalError(err, res, next);
      }
    }
  );

  // POST /api/eval/conversations/:id/messages
  router.post(
    "/conversations/:id/messages",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const params = ConversationIdParamsSchema.parse(req.params);
        const body = SendEvalMessageBodySchema.parse(req.body);
        const inboundMessageId = extractOptionalIdempotencyKey(req);
        const requestId =
          typeof res.locals.requestId === "string"
            ? res.locals.requestId
            : undefined;

        const result = await options.evalService.sendEvalMessage({
          conversationId: params.id,
          text: body.text,
          inboundMessageId,
          requestId,
        });

        if (res.headersSent) {
          return;
        }
        res.status(200).json({
          messages: result.messages,
        });
      } catch (err) {
        if (res.headersSent) {
          return;
        }
        if (err instanceof AppError || err instanceof z.ZodError) {
          forwardEvalError(err, res, next);
          return;
        }
        forwardEvalError(err, res, next);
      }
    }
  );

  return router;
}
