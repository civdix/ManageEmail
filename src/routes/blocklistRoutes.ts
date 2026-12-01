import express from "express";
import type { createBlocklistController } from "../controllers/blocklistController.js";
import { validateBody } from "../middleware/security.js";
import { blockContactSchema } from "../models/validationSchemas.js";

export function createBlocklistRouter(
  controller: ReturnType<typeof createBlocklistController>,
) {
  const router = express.Router();

  router.get("/", controller.list);
  router.post("/", validateBody(blockContactSchema), controller.add);
  router.delete("/:id", controller.remove);

  return router;
}
