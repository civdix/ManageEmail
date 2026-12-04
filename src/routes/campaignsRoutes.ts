import express from "express";
import multer from "multer";
import type { createCampaignsController } from "../controllers/campaignsController.js";
import { validateBody } from "../middleware/security.js";
import {
  campaignConfigSchema,
  campaignContactsAddSchema,
  campaignPatchSchema,
  immediateSendSchema,
} from "../models/validationSchemas.js";

const uploadPdf = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

export function createCampaignsRouter(
  controller: ReturnType<typeof createCampaignsController>,
) {
  const router = express.Router();

  router.get("/dashboard/overview", controller.overview);
  router.get("/", controller.list);
  router.post("/", validateBody(campaignConfigSchema), controller.create);
  router.get("/:id", controller.details);
  router.patch("/:id", validateBody(campaignPatchSchema), controller.update);
  router.put("/:id", validateBody(campaignPatchSchema), controller.update);
  router.delete("/:id", controller.remove);

  router.post(
    "/:id/contacts",
    validateBody(campaignContactsAddSchema),
    controller.addContacts,
  );
  router.post("/:id/preview", controller.preview);
  router.post("/:id/start", controller.start);
  router.post("/:id/pause", controller.pause);
  router.post("/:id/resume", controller.resume);
  router.post("/:id/cancel", controller.cancel);
  router.post("/:id/contacts/:contactId/cancel", controller.cancelContact);
  router.post("/:id/duplicate", controller.duplicate);
  router.post("/:id/sync-replies", controller.syncReplies);
  router.post(
    "/:id/immediate-send",
    validateBody(immediateSendSchema),
    controller.immediateSend,
  );

  router.get("/:id/contacts", controller.contacts);
  router.get("/:id/messages", controller.messages);
  router.get("/:id/events", controller.events);
  router.get("/:id/analytics", controller.analytics);

  router.post(
    "/:id/attachment",
    uploadPdf.single("file"),
    controller.uploadAttachment,
  );
  router.get("/:id/attachment", controller.downloadAttachment);
  router.delete("/:id/attachment", controller.deleteAttachment);

  return router;
}
