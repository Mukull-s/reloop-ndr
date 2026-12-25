import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  clearOpsSessionCookie,
  constantTimeStringEqual,
  createOpsAuthMiddleware,
  createSignedOpsSessionToken,
  getOpsAuthContext,
  OPS_SESSION_COOKIE_NAME,
  parseCookieHeader,
  setOpsSessionCookie,
  verifySignedOpsSessionToken,
} from "../middleware/opsAuth.js";
import {
  createIpRateLimiter,
  createOriginGuard,
} from "../middleware/security.js";
import type { OpsService } from "../services/opsService.js";
import { AppError } from "../utils/errors.js";

const ListShipmentsQuerySchema = z.object({
  search: z.string().trim().max(128).optional(),
  reasonCode: z.string().trim().max(64).optional(),
  paymentMode: z.string().trim().max(32).optional(),
  status: z.string().trim().max(48).optional(),
  sortBy: z
    .enum(["lastActivity", "attemptedAt", "awb", "codAmount"])
    .default("lastActivity"),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(25),
});

const ConversationIdParamsSchema = z.object({
  id: z.string().uuid("conversation id must be a valid UUID"),
});

const OpsLoginBodySchema = z.object({
  passcode: z.string().trim().min(1, "Passcode is required").max(256),
});

export interface OpsRouterOptions {
  opsService: OpsService;
  apiToken: string;
  sessionSecret: string;
  loginPasscode: string;
  tenantId: string;
  operatorId: string;
  isProduction: boolean;
  allowedOrigin?: string;
  loginRateLimitMax?: number;
}

export function createOpsRouter(options: OpsRouterOptions): Router {
  const router = Router();
  const originGuard = createOriginGuard({
    allowedOrigin: options.allowedOrigin,
    requireOriginHeader: false,
  });
  const loginLimiter = createIpRateLimiter({
    keyPrefix: "ops_login",
    windowMs: 15 * 60_000,
    maxRequests: options.loginRateLimitMax ?? 10,
    message: "Too many login attempts. Please wait 15 minutes before trying again.",
  });

  // Public auth status check (never returns tokens or secrets)
  router.get("/auth/me", (req: Request, res: Response) => {
    const authHeader = req.header("authorization");
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (token && constantTimeStringEqual(token, options.apiToken)) {
        res.status(200).json({ authenticated: true, operatorId: options.operatorId });
        return;
      }
      res.status(200).json({ authenticated: false });
      return;
    }

    const cookies = parseCookieHeader(req.header("cookie"));
    const cookieToken = cookies[OPS_SESSION_COOKIE_NAME];
    if (cookieToken) {
      const verified = verifySignedOpsSessionToken({
        token: cookieToken,
        secret: options.sessionSecret,
        expectedTenantId: options.tenantId,
      });
      if (verified) {
        res.status(200).json({ authenticated: true, operatorId: verified.operatorId });
        return;
      }
    }
    res.status(200).json({ authenticated: false });
  });

  // Browser operator login using separate DEMO_OPS_PASSCODE -> sets signed HttpOnly cookie.
  // Never returns OPS_API_TOKEN or OPS_SESSION_SECRET.
  router.post(
    "/auth/login",
    originGuard,
    loginLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = OpsLoginBodySchema.parse(req.body);
        if (!constantTimeStringEqual(body.passcode, options.loginPasscode)) {
          next(new AppError("Invalid operator passcode", 401, "INVALID_CREDENTIALS"));
          return;
        }
        const sessionToken = createSignedOpsSessionToken({
          secret: options.sessionSecret,
          tenantId: options.tenantId,
          operatorId: options.operatorId,
        });
        setOpsSessionCookie(res, sessionToken, options.isProduction);
        res.status(200).json({
          authenticated: true,
          operatorId: options.operatorId,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post("/auth/logout", originGuard, (_req: Request, res: Response) => {
    clearOpsSessionCookie(res, options.isProduction);
    res.status(200).json({ authenticated: false });
  });

  // Authenticate all remaining /api/ops/* routes via Bearer OPS_API_TOKEN OR signed HttpOnly cookie.
  router.use(
    createOpsAuthMiddleware({
      apiToken: options.apiToken,
      sessionSecret: options.sessionSecret,
      tenantId: options.tenantId,
      operatorId: options.operatorId,
      isProduction: options.isProduction,
    })
  );

  // GET /api/ops/metrics
  router.get(
    "/metrics",
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getOpsAuthContext(res);
        const metrics = await options.opsService.getMetrics(auth.tenantId);
        res.status(200).json(metrics);
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/ops/shipments
  router.get(
    "/shipments",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getOpsAuthContext(res);
        const query = ListShipmentsQuerySchema.parse(req.query);
        const result = await options.opsService.listShipments({
          tenantId: auth.tenantId,
          search: query.search || undefined,
          reasonCode: query.reasonCode || undefined,
          paymentMode: query.paymentMode || undefined,
          statusFilter: query.status || undefined,
          sortBy: query.sortBy,
          sortDir: query.sortDir,
          page: query.page,
          perPage: query.perPage,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/ops/conversations/:id
  router.get(
    "/conversations/:id",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getOpsAuthContext(res);
        const params = ConversationIdParamsSchema.parse(req.params);
        const detail = await options.opsService.getConversationDetail(
          auth.tenantId,
          params.id
        );
        res.status(200).json(detail);
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/ops/conversations/:id/takeover
  // Enforces Origin validation for cookie-authenticated browsers and derives operatorId server-side.
  router.post(
    "/conversations/:id/takeover",
    originGuard,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getOpsAuthContext(res);
        const params = ConversationIdParamsSchema.parse(req.params);
        const result = await options.opsService.takeoverConversation({
          tenantId: auth.tenantId,
          conversationId: params.id,
          operatorId: auth.operatorId,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
