import { Router } from "express";
import type { HealthService } from "../services/healthService.js";

export function createHealthRouter(healthService: HealthService): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.status(200).json(healthService.getHealth());
  });

  return router;
}
