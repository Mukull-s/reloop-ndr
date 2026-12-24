import { Router } from "express";
import type { ReadinessService } from "../services/readinessService.js";

export function createReadyRouter(readinessService: ReadinessService): Router {
  const router = Router();

  router.get("/", async (_req, res, next) => {
    try {
      const readiness = await readinessService.getReadiness();
      res.status(readiness.ok ? 200 : 503).json(readiness);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
