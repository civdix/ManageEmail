import crypto from "node:crypto";
import os from "node:os";
import express from "express";
import multer from "multer";
import type { createContactsController } from "../controllers/contactsController.js";
import { validateBody } from "../middleware/security.js";
import { contactCreateSchema } from "../models/validationSchemas.js";

const uploadCsv = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) =>
      cb(null, `mailplot-csv-${crypto.randomUUID()}.csv`),
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

export function createContactsRouter(
  controller: ReturnType<typeof createContactsController>,
) {
  const router = express.Router();

  router.get("/", controller.list);
  router.get("/unique", controller.listUnique);
  router.get("/:id", controller.getById);
  router.post("/", validateBody(contactCreateSchema), controller.create);

  router.post("/import", uploadCsv.single("file"), controller.commitImport);
  router.post(
    "/import/preview",
    uploadCsv.single("file"),
    controller.previewImport,
  );
  router.post(
    "/import/commit",
    uploadCsv.single("file"),
    controller.commitImport,
  );
  router.post(
    "/import/error-report",
    uploadCsv.single("file"),
    controller.errorReport,
  );

  return router;
}
