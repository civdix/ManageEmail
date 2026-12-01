import express from "express";
import type {
  createAccountsController,
  createOAuthController,
} from "../controllers/accountsController.js";
import { validateBody } from "../middleware/security.js";
import { accountPatchSchema } from "../models/validationSchemas.js";

export function createAccountsRouter(
  controller: ReturnType<typeof createAccountsController>,
) {
  const router = express.Router();

  router.get("/", controller.list);
  router.post("/", controller.initiateConnect);
  router.post("/:id/connect", controller.initiateConnect);
  router.patch("/:id", validateBody(accountPatchSchema), controller.update);
  router.post("/:id/pause", controller.pause);
  router.post("/:id/resume", controller.resume);
  router.delete("/:id", controller.remove);

  return router;
}

export function createOAuthRouter(
  controller: ReturnType<typeof createOAuthController>,
) {
  const router = express.Router();

  router.get("/gmail/status", controller.status);
  router.get("/gmail/start", controller.start);
  router.get("/gmail/callback", controller.callback);

  return router;
}
