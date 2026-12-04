import type { NextFunction, Request, Response } from "express";
import type { CampaignService } from "../services/campaignService.js";
import type { ReplyWorker } from "../workers/replyWorker.js";
import type { SendWorker } from "../workers/sendWorker.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";

function parseListQuery(query: Request["query"]) {
  return {
    status: query.status !== undefined ? String(query.status) : undefined,
    search: query.search !== undefined ? String(query.search) : undefined,
    limit:
      query.limit !== undefined && query.limit !== ""
        ? Number(query.limit)
        : undefined,
    offset:
      query.offset !== undefined && query.offset !== ""
        ? Number(query.offset)
        : undefined,
    page:
      query.page !== undefined && query.page !== ""
        ? Number(query.page)
        : undefined,
  };
}

export function createCampaignsController(
  campaignService: CampaignService,
  sendWorker?: SendWorker,
  replyWorker?: ReplyWorker,
) {
  return {
    async overview(_req: Request, res: Response, next: NextFunction) {
      try {
        const data = await campaignService.getDashboardOverview();
        res.json({ success: true, ...data });
      } catch (err) {
        next(err);
      }
    },

    async list(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await campaignService.listCampaignsPaginated(
          parseListQuery(req.query),
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async create(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.createCampaign(req.body);
        res.status(201).json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async details(req: Request, res: Response, next: NextFunction) {
      try {
        const details = await campaignService.getCampaignDetails(
          Number(req.params.id),
          parseListQuery(req.query),
        );
        if (!details) throw new NotFoundError("Campaign not found");
        res.json({ success: true, ...details });
      } catch (err) {
        next(err);
      }
    },

    async contacts(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await campaignService.getCampaignContacts(
          Number(req.params.id),
          parseListQuery(req.query),
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async update(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.updateCampaign(
          Number(req.params.id),
          req.body,
        );
        res.json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async addContacts(req: Request, res: Response, next: NextFunction) {
      try {
        const result = req.body.select_all_matching
          ? await campaignService.addMatchingContactsToCampaign(
              Number(req.params.id),
              {
                domain: req.body.domain,
                search: req.body.search,
              },
            )
          : await campaignService.addContactsToCampaign(
              Number(req.params.id),
              req.body.contact_ids,
            );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async preview(req: Request, res: Response, next: NextFunction) {
      try {
        const preview = await campaignService.previewCampaignEmail(
          Number(req.params.id),
          req.body?.contact_id ? Number(req.body.contact_id) : undefined,
          {
            subject_template: req.body?.subject_template,
            body_template: req.body?.body_template,
          },
        );
        res.json({ success: true, preview });
      } catch (err) {
        next(err);
      }
    },

    async start(req: Request, res: Response, next: NextFunction) {
      try {
        const scheduleOnly = Boolean(req.body?.scheduleOnly);
        const result = await campaignService.startCampaign(
          Number(req.params.id),
          { scheduleOnly },
        );
        if (!scheduleOnly && sendWorker) {
          sendWorker.tick().catch(() => {});
        }
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async pause(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.pauseCampaign(
          Number(req.params.id),
        );
        res.json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async resume(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await campaignService.resumeCampaign(
          Number(req.params.id),
        );
        if (sendWorker) {
          sendWorker.tick().catch(() => {});
        }
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async cancel(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.cancelCampaign(
          Number(req.params.id),
        );
        res.json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async cancelContact(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await campaignService.cancelCampaignContact(
          Number(req.params.id),
          Number(req.params.contactId),
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async duplicate(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.duplicateCampaign(
          Number(req.params.id),
        );
        res.status(201).json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async remove(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await campaignService.deleteCampaign(
          Number(req.params.id),
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async messages(req: Request, res: Response, next: NextFunction) {
      try {
        const messages = await campaignService.getCampaignMessages(
          Number(req.params.id),
        );
        res.json({ success: true, messages });
      } catch (err) {
        next(err);
      }
    },

    async events(req: Request, res: Response, next: NextFunction) {
      try {
        const events = await campaignService.getCampaignEvents(
          Number(req.params.id),
        );
        res.json({ success: true, events });
      } catch (err) {
        next(err);
      }
    },

    async analytics(req: Request, res: Response, next: NextFunction) {
      try {
        const analytics = await campaignService.getCampaignAnalytics(
          Number(req.params.id),
        );
        res.json({ success: true, analytics });
      } catch (err) {
        next(err);
      }
    },

    async syncReplies(_req: Request, res: Response, next: NextFunction) {
      try {
        if (!replyWorker) {
          return res
            .status(503)
            .json({ success: false, error: "Reply detector not configured" });
        }
        const result = await replyWorker.pollReplies();
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },

    async immediateSend(req: Request, res: Response, next: NextFunction) {
      try {
        if (!sendWorker) {
          return res
            .status(503)
            .json({ success: false, error: "Send worker not configured" });
        }
        const contactIds = Array.isArray(req.body?.contact_ids)
          ? req.body.contact_ids.map(Number)
          : undefined;
        const delayMs =
          req.query.delayMs !== undefined
            ? Math.max(0, Number(req.query.delayMs))
            : 1000;
        const batch = await sendWorker.startImmediateSend({
          campaignId: Number(req.params.id),
          contactIds,
          delayMs,
        });
        if (req.query.wait === "true") {
          const finalStats = await batch.runPromise;
          return res.json({
            success: true,
            queuedCount: batch.queuedCount,
            failedValidationCount: batch.failedValidationCount,
            ...finalStats,
          });
        }
        batch.runPromise.catch(() => {});
        res.json({
          success: true,
          queuedCount: batch.queuedCount,
          failedValidationCount: batch.failedValidationCount,
          delayMs: batch.delayMs,
        });
      } catch (err) {
        next(err);
      }
    },

    async uploadAttachment(req: Request, res: Response, next: NextFunction) {
      try {
        if (!req.file) {
          throw new ValidationError("PDF file is required");
        }
        const origName = (req.file.originalname || "resume.pdf").trim();
        const mime = (req.file.mimetype || "").toLowerCase();
        if (!origName.toLowerCase().endsWith(".pdf")) {
          throw new ValidationError("Only .pdf resume files are permitted");
        }
        if (
          mime &&
          !["application/pdf", "application/x-pdf", "application/octet-stream"].includes(mime)
        ) {
          throw new ValidationError(`Unsupported attachment MIME type: ${mime}`);
        }
        const magic = req.file.buffer.subarray(0, 5).toString("ascii");
        if (magic !== "%PDF-") {
          throw new ValidationError("Uploaded file is not a valid PDF document");
        }
        const campaign = await campaignService.setCampaignAttachment(
          Number(req.params.id),
          {
            filename: origName,
            contentType: "application/pdf",
            data: req.file.buffer,
          },
        );
        res.json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },

    async downloadAttachment(req: Request, res: Response, next: NextFunction) {
      try {
        const att = await campaignService.getCampaignAttachment(
          Number(req.params.id),
        );
        if (!att) {
          throw new NotFoundError("No resume attached to this campaign");
        }
        res.setHeader("Content-Type", att.contentType);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${encodeURIComponent(att.filename)}"`,
        );
        res.send(att.data);
      } catch (err) {
        next(err);
      }
    },

    async deleteAttachment(req: Request, res: Response, next: NextFunction) {
      try {
        const campaign = await campaignService.removeCampaignAttachment(
          Number(req.params.id),
        );
        res.json({ success: true, campaign });
      } catch (err) {
        next(err);
      }
    },
  };
}
