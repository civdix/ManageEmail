import express from "express";
import type { createSystemController } from "../controllers/systemController.js";
import { validateBody } from "../middleware/security.js";
import { killSwitchSchema } from "../models/validationSchemas.js";
import type { TrackingService } from "../services/trackingService.js";

const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

export function createSystemRouter(
  controller: ReturnType<typeof createSystemController>,
) {
  const router = express.Router();

  router.get("/status", controller.status);
  router.post(
    "/kill-switch",
    validateBody(killSwitchSchema),
    controller.toggleKillSwitch,
  );
  router.get("/logs", controller.listLogs);

  return router;
}

export function createTrackingRouter(trackingService: TrackingService) {
  const router = express.Router();

  router.get("/o/:trackingId.gif", (req, res) => {
    trackingService
      .recordOpenByTrackingId(req.params.trackingId)
      .catch(() => {});
    res.setHeader("Content-Type", "image/gif");
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, private",
    );
    res.setHeader("Pragma", "no-cache");
    res.status(200).send(TRANSPARENT_GIF);
  });

  return router;
}
