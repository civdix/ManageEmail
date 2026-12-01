import type { NextFunction, Request, Response } from "express";
import type { ContactService } from "../services/contactService.js";
import { ValidationError } from "../utils/errors.js";

function extractCsvInput(req: Request): Buffer | string {
  if (req.file) {
    const name = (req.file.originalname || "").toLowerCase();
    const mime = (req.file.mimetype || "").toLowerCase();
    if (
      name &&
      !name.endsWith(".csv") &&
      !name.endsWith(".txt")
    ) {
      throw new ValidationError("Only .csv files are permitted");
    }
    if (
      mime &&
      !["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"].includes(mime)
    ) {
      throw new ValidationError(`Unsupported file MIME type: ${mime}`);
    }
    return req.file.buffer;
  }
  const csvText = String(req.body?.csvText || "");
  if (!csvText.trim()) {
    throw new ValidationError("CSV file or csvText is required");
  }
  return csvText;
}

function parseMapping(raw: unknown): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      throw new ValidationError("Invalid JSON mapping parameter");
    }
  }
  if (typeof raw === "object") return raw as Record<string, string>;
  return {};
}

export function createContactsController(contactService: ContactService) {
  return {
    async list(req: Request, res: Response, next: NextFunction) {
      try {
        const contacts = await contactService.listContacts({
          search: req.query.search ? String(req.query.search) : undefined,
          campaignId: req.query.campaignId
            ? Number(req.query.campaignId)
            : undefined,
          status: req.query.status ? String(req.query.status) : undefined,
          limit: req.query.limit ? Number(req.query.limit) : undefined,
          offset: req.query.offset ? Number(req.query.offset) : undefined,
        });
        res.json({ success: true, contacts });
      } catch (err) {
        next(err);
      }
    },

    async listUnique(req: Request, res: Response, next: NextFunction) {
      try {
        const contacts = await contactService.listUniqueContacts(
          String(req.query.search || ""),
        );
        res.json({ success: true, contacts });
      } catch (err) {
        next(err);
      }
    },

    async getById(req: Request, res: Response, next: NextFunction) {
      try {
        const contact = await contactService.getContactById(
          Number(req.params.id),
        );
        res.json({ success: true, contact });
      } catch (err) {
        next(err);
      }
    },

    async create(req: Request, res: Response, next: NextFunction) {
      try {
        const contact = await contactService.createOrUpdateContact(req.body);
        res.status(201).json({ success: true, contact });
      } catch (err) {
        next(err);
      }
    },

    async previewImport(req: Request, res: Response, next: NextFunction) {
      try {
        const input = extractCsvInput(req);
        const mapping = parseMapping(req.body?.mapping);
        const updateExisting =
          req.body?.updateExisting === true ||
          req.body?.updateExisting === "true";
        const preview = await contactService.previewImport(input, {
          mapping,
          updateExisting,
        });
        res.json({ success: true, preview });
      } catch (err) {
        next(err);
      }
    },

    async commitImport(req: Request, res: Response, next: NextFunction) {
      try {
        const input = extractCsvInput(req);
        const mapping = parseMapping(req.body?.mapping);
        const updateExisting =
          req.body?.updateExisting === true ||
          req.body?.updateExisting === "true";
        const result = await contactService.commitImport(input, {
          mapping,
          updateExisting,
        });
        res.json({ success: true, result });
      } catch (err) {
        next(err);
      }
    },

    async errorReport(req: Request, res: Response, next: NextFunction) {
      try {
        const csvText = String(req.body?.csvText || "");
        if (!csvText.trim()) {
          throw new ValidationError("csvText is required");
        }
        const mapping = parseMapping(req.body?.mapping);
        const preview = await contactService.previewImport(csvText, {
          mapping,
        });
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          'attachment; filename="csv-import-errors.csv"',
        );
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.send(preview.errorReportCsv);
      } catch (err) {
        next(err);
      }
    },
  };
}
