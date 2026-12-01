import type { NextFunction, Request, Response } from "express";
import type { IMessageRepository } from "../repositories/interfaces.js";
import type { GmailService } from "../services/gmailService.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";

export function createMessagesController(
  messageRepo: IMessageRepository,
  gmailService: GmailService,
) {
  return {
    async getById(req: Request, res: Response, next: NextFunction) {
      try {
        const message = await messageRepo.findById(Number(req.params.id));
        if (!message) throw new NotFoundError("Email message not found");
        res.json({ success: true, message });
      } catch (err) {
        next(err);
      }
    },

    async getThread(req: Request, res: Response, next: NextFunction) {
      try {
        const message = await messageRepo.findById(Number(req.params.id));
        if (!message) throw new NotFoundError("Email message not found");
        if (!message.emailAccountId || !message.providerThreadId) {
          throw new ValidationError(
            "Message has no associated Gmail thread yet",
          );
        }
        if (message.isDryRun) {
          return res.json({
            success: true,
            thread: {
              id: message.providerThreadId,
              dryRun: true,
              messages: [
                {
                  id: message.providerMessageId,
                  snippet: message.body.slice(0, 120),
                },
              ],
            },
          });
        }
        const thread = await gmailService.getThread(
          message.emailAccountId,
          message.providerThreadId,
        );
        res.json({ success: true, thread });
      } catch (err) {
        next(err);
      }
    },
  };
}
