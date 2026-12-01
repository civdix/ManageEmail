import express from "express";
import type { createMessagesController } from "../controllers/messagesController.js";

export function createMessagesRouter(
  controller: ReturnType<typeof createMessagesController>,
) {
  const router = express.Router();

  router.get("/:id", controller.getById);
  router.get("/:id/thread", controller.getThread);

  return router;
}
