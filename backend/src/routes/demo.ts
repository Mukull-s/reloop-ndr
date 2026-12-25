import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  createIpRateLimiter,
  createOriginGuard,
} from "../middleware/security.js";
import {
  EvalHttpError,
  type EvalConversationService,
} from "../services/evalConversationService.js";
import type { TmsClient } from "../tms/client.js";
import type { TmsNdrItem, TmsShipmentResponse } from "../tms/schemas.js";
import { AppError, ValidationError } from "../utils/errors.js";

const AwbSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{3,64}$/, "Invalid shipment AWB format");

const StartDemoBodySchema = z.object({
  awb: AwbSchema,
});

const ConversationIdParamsSchema = z.object({
  id: z.string().uuid("conversation id must be a valid UUID"),
});

const SendDemoMessageBodySchema = z.object({
  text: z.string().trim().min(1, "text is required").max(4000, "text is too long"),
});

const IdempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9._:-]{1,128}$/,
    "Idempotency-Key must be 1-128 characters of [A-Za-z0-9._:-]"
  );

export interface SanitizedDemoShipment {
  awb: string;
  brand: string;
  reasonCode: string;
  ndrStatus: string | null;
  status: string;
  paymentMode: string;
  codAmount: number;
  city: string | null;
  pincode: string | null;
  preferredLanguage: string | null;
  attemptNo: number | null;
  optedOut: boolean;
  nextAttempt: { date?: string; slot?: string } | null;
  paymentLink: string | null;
  timeline: Array<{ at: string; event: string; detail: string }>;
}

export interface DemoRouterOptions {
  evalService: EvalConversationService;
  tmsClient: TmsClient;
  tmsApiKey: string;
  allowedOrigin?: string;
  requestTimeoutMs?: number;
  startRateLimitMax?: number;
  messageRateLimitMax?: number;
}

const LIST_CACHE_TTL_MS = 30_000;
const SHIPMENT_CACHE_TTL_MS = 8_000;

function sanitizeTimeline(
  timeline: TmsShipmentResponse["timeline"]
): Array<{ at: string; event: string; detail: string }> {
  return timeline.map((entry) => ({
    at: entry.at,
    event: entry.event,
    // Never expose raw street address updates through the public demo BFF.
    detail:
      entry.event === "ADDRESS_UPDATED" ? "Address updated in TMS" : entry.detail,
  }));
}

function sanitizeNextAttempt(
  raw: TmsShipmentResponse["next_attempt"]
): { date?: string; slot?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const date = typeof raw.date === "string" ? raw.date : undefined;
  const slot = typeof raw.slot === "string" ? raw.slot : undefined;
  if (!date && !slot) return null;
  return { date, slot };
}

function mapNdrListItem(item: TmsNdrItem): SanitizedDemoShipment {
  return {
    awb: item.awb,
    brand: item.brand?.trim() || "Shipment",
    reasonCode: item.reason_code,
    ndrStatus: item.status ?? "open",
    status: "NDR",
    paymentMode: item.payment_mode?.trim() || "UNKNOWN",
    codAmount: typeof item.cod_amount === "number" ? item.cod_amount : 0,
    city: item.address?.city ?? null,
    pincode: item.address?.pincode ?? null,
    preferredLanguage: item.customer?.preferred_language ?? null,
    attemptNo: item.attempt_no,
    optedOut: Boolean(item.opted_out),
    nextAttempt: null,
    paymentLink: null,
    timeline: [],
  };
}

function extractOptionalIdempotencyKey(req: Request): string | undefined {
  const raw = req.header("idempotency-key") ?? req.header("x-idempotency-key");
  if (raw === undefined) return undefined;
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

function forwardError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof EvalHttpError && err.retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(err.retryAfterSeconds));
  }
  next(err);
}

/**
 * Production Customer Demo BFF mounted at /api/demo.
 * Keeps TMS_API_KEY strictly server-side, never exposes customer phone/street addresses,
 * rate-limits public traffic, and leaves frozen /api/eval/* contracts completely unchanged.
 */
export function createDemoRouter(options: DemoRouterOptions): Router {
  const router = Router();
  const timeoutMs = Math.max(500, options.requestTimeoutMs ?? 120_000);
  const originGuard = createOriginGuard({
    allowedOrigin: options.allowedOrigin,
    requireOriginHeader: false,
  });

  const startLimiter = createIpRateLimiter({
    keyPrefix: "demo_start",
    windowMs: 60_000,
    maxRequests: options.startRateLimitMax ?? 10,
    message: "Too many demo conversation starts. Please wait a minute and try again.",
  });
  const messageLimiter = createIpRateLimiter({
    keyPrefix: "demo_msg",
    windowMs: 60_000,
    maxRequests: options.messageRateLimitMax ?? 30,
    message: "Too many demo messages. Please wait a moment and try again.",
  });
  const readLimiter = createIpRateLimiter({
    keyPrefix: "demo_read",
    windowMs: 60_000,
    maxRequests: 40,
    message: "Too many shipment lookups. Please wait a moment.",
  });

  let listCache: { at: number; items: SanitizedDemoShipment[] } | null = null;
  const shipmentCache = new Map<string, { at: number; data: SanitizedDemoShipment }>();

  // GET /api/demo/shipments (sanitized open NDR picker)
  router.get(
    "/shipments",
    readLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const forceRefresh = req.query.refresh === "1";
        if (
          !forceRefresh &&
          listCache &&
          Date.now() - listCache.at < LIST_CACHE_TTL_MS
        ) {
          res.status(200).json({ items: listCache.items, cached: true });
          return;
        }

        const page = await options.tmsClient.listNdrs({
          apiKey: options.tmsApiKey,
          status: "open",
          page: 1,
          perPage: 20,
        });

        const seen = new Set<string>();
        const items: SanitizedDemoShipment[] = [];
        for (const raw of page.data) {
          if (seen.has(raw.awb)) continue;
          seen.add(raw.awb);
          items.push(mapNdrListItem(raw));
        }

        listCache = { at: Date.now(), items };
        res.status(200).json({ items, cached: false });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/demo/shipments/:awb (sanitized live shipment status refresh)
  router.get(
    "/shipments/:awb",
    readLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const awb = AwbSchema.parse(req.params.awb);
        const forceRefresh = req.query.refresh === "1";
        const cached = shipmentCache.get(awb);
        if (
          !forceRefresh &&
          cached &&
          Date.now() - cached.at < SHIPMENT_CACHE_TTL_MS
        ) {
          res.status(200).json(cached.data);
          return;
        }

        const [shipment, ndr] = await Promise.all([
          options.tmsClient.getShipment({ apiKey: options.tmsApiKey, awb }),
          options.tmsClient.getNdrByAwb({ apiKey: options.tmsApiKey, awb }),
        ]);

        const timeline = sanitizeTimeline(shipment.timeline);
        const reasonCode =
          ndr?.reason_code ??
          timeline.find((t) => t.event === "DELIVERY_FAILED")?.detail ??
          "NDR";

        const summary: SanitizedDemoShipment = {
          awb: shipment.awb,
          brand: shipment.brand,
          reasonCode,
          ndrStatus: ndr?.status ?? null,
          status: shipment.status,
          paymentMode: shipment.payment_mode,
          codAmount: shipment.cod_amount,
          city: shipment.address.city ?? null,
          pincode: shipment.address.pincode ?? null,
          preferredLanguage: ndr?.customer?.preferred_language ?? null,
          attemptNo: ndr?.attempt_no ?? null,
          optedOut: shipment.opted_out,
          nextAttempt: sanitizeNextAttempt(shipment.next_attempt),
          paymentLink:
            typeof shipment.payment_link === "string" &&
            shipment.payment_link.trim().length > 0
              ? shipment.payment_link.trim()
              : null,
          timeline,
        };

        shipmentCache.set(awb, { at: Date.now(), data: summary });
        res.status(200).json(summary);
      } catch (err) {
        if (err instanceof AppError || err instanceof z.ZodError) {
          next(err);
          return;
        }
        next(err);
      }
    }
  );

  // Bounded timeout for write/conversation turns
  const turnTimeout = (_req: Request, res: Response, next: NextFunction) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        const requestId =
          typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;
        res.status(504).json({
          error: {
            code: "REQUEST_TIMEOUT",
            message: "Request timed out while waiting for shipment confirmation",
            ...(requestId ? { requestId } : {}),
          },
        });
      }
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const clear = () => clearTimeout(timer);
    res.once("finish", clear);
    res.once("close", clear);
    next();
  };

  // POST /api/demo/conversations (server-side TMS_API_KEY injection)
  router.post(
    "/conversations",
    originGuard,
    startLimiter,
    turnTimeout,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = StartDemoBodySchema.parse(req.body);
        const requestId =
          typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;
        const result = await options.evalService.startEvalConversation({
          awb: body.awb,
          tmsApiKey: options.tmsApiKey,
          requestId,
        });
        shipmentCache.delete(body.awb);
        if (res.headersSent) return;
        res.status(200).json({
          conversation_id: result.conversationId,
          messages: result.messages,
        });
      } catch (err) {
        if (res.headersSent) return;
        forwardError(err, res, next);
      }
    }
  );

  // POST /api/demo/conversations/:id/messages (rate-limited public demo turn)
  router.post(
    "/conversations/:id/messages",
    originGuard,
    messageLimiter,
    turnTimeout,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const params = ConversationIdParamsSchema.parse(req.params);
        const body = SendDemoMessageBodySchema.parse(req.body);
        const inboundMessageId = extractOptionalIdempotencyKey(req);
        const requestId =
          typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;

        const result = await options.evalService.sendEvalMessage({
          conversationId: params.id,
          text: body.text,
          inboundMessageId,
          requestId,
        });
        if (res.headersSent) return;
        res.status(200).json({ messages: result.messages });
      } catch (err) {
        if (res.headersSent) return;
        forwardError(err, res, next);
      }
    }
  );

  return router;
}
