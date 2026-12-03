import fs from "node:fs";
import type { Readable } from "node:stream";
import type { NextFunction, Request, Response } from "express";
import type { ContactService } from "../services/contactService.js";
import { ValidationError } from "../utils/errors.js";

async function extractCsvInput(req: Request): Promise<{
  input: Readable | Buffer | string;
  cleanup: () => Promise<void>;
}> {
  if (req.file) {
    const filePath = req.file.path;
    const cleanup = async () => {
      if (filePath) {
        await fs.promises.unlink(filePath).catch(() => {});
      }
    };

    try {
      const name = (req.file.originalname || "").toLowerCase();
      const mime = (req.file.mimetype || "").toLowerCase();
      if (name && !name.endsWith(".csv") && !name.endsWith(".txt")) {
        throw new ValidationError("Only .csv files are permitted");
      }
      if (
        mime &&
        ![
          "text/csv",
          "application/csv",
          "text/plain",
          "application/vnd.ms-excel",
          "application/octet-stream",
        ].includes(mime)
      ) {
        throw new ValidationError(`Unsupported file MIME type: ${mime}`);
      }

      const input = filePath
        ? fs.createReadStream(filePath)
        : req.file.buffer;
      return { input, cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  const csvText = String(req.body?.csvText || "");
  if (!csvText.trim()) {
    throw new ValidationError("CSV file or csvText is required");
  }
  return { input: csvText, cleanup: async () => {} };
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
        const filters = {
          search: req.query.search ? String(req.query.search) : undefined,
          domain: req.query.domain ? String(req.query.domain) : undefined,
          campaignId: req.query.campaignId
            ? Number(req.query.campaignId)
            : undefined,
          status: req.query.status ? String(req.query.status) : undefined,
          limit: req.query.limit ? Number(req.query.limit) : undefined,
          offset: req.query.offset ? Number(req.query.offset) : undefined,
        };
        const [contacts, stats] = await Promise.all([
          contactService.listContacts(filters),
          contactService.getDirectoryStats({
            search: filters.search,
            domain: filters.domain,
            campaignId: filters.campaignId,
            status: filters.status,
          }),
        ]);
        res.json({ success: true, contacts, ...stats });
      } catch (err) {
        next(err);
      }
    },

    async listUnique(req: Request, res: Response, next: NextFunction) {
      try {
        const excludeCampaignId = req.query.excludeCampaignId
          ? Number(req.query.excludeCampaignId)
          : undefined;
        const filters = {
          search: req.query.search ? String(req.query.search) : undefined,
          domain: req.query.domain ? String(req.query.domain) : undefined,
          excludeCampaignId:
            excludeCampaignId && Number.isFinite(excludeCampaignId)
              ? excludeCampaignId
              : undefined,
          limit: req.query.limit ? Number(req.query.limit) : undefined,
          offset: req.query.offset ? Number(req.query.offset) : undefined,
        };
        const [contacts, stats] = await Promise.all([
          contactService.listUniqueContacts(filters),
          contactService.getDirectoryStats({
            search: filters.search,
            domain: filters.domain,
            excludeCampaignId: filters.excludeCampaignId,
          }),
        ]);
        res.json({ success: true, contacts, ...stats });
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
      let cleanup = async () => {};
      try {
        const extracted = await extractCsvInput(req);
        cleanup = extracted.cleanup;
        const mapping = parseMapping(req.body?.mapping);
        const updateExisting =
          req.body?.updateExisting === true ||
          req.body?.updateExisting === "true";
        const preview = await contactService.previewImport(extracted.input, {
          mapping,
          updateExisting,
        });
        res.json({ success: true, preview });
      } catch (err) {
        next(err);
      } finally {
        await cleanup();
      }
    },

    async commitImport(req: Request, res: Response, next: NextFunction) {
      let cleanup = async () => {};
      try {
        const extracted = await extractCsvInput(req);
        cleanup = extracted.cleanup;
        const mapping = parseMapping(req.body?.mapping);
        const updateExisting =
          req.body?.updateExisting === true ||
          req.body?.updateExisting === "true";
        const result = await contactService.commitImport(extracted.input, {
          mapping,
          updateExisting,
        });
        res.json({ success: true, result });
      } catch (err) {
        next(err);
      } finally {
        await cleanup();
      }
    },

    async errorReport(req: Request, res: Response, next: NextFunction) {
      let cleanup = async () => {};
      try {
        const extracted = await extractCsvInput(req);
        cleanup = extracted.cleanup;
        const mapping = parseMapping(req.body?.mapping);
        const preview = await contactService.previewImport(extracted.input, {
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
      } finally {
        await cleanup();
      }
    },
  };
}
