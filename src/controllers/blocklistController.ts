import type { NextFunction, Request, Response } from "express";
import type { IBlocklistRepository } from "../repositories/interfaces.js";
import type { AppLogger } from "../utils/logger.js";

export function createBlocklistController(
  blocklistRepo: IBlocklistRepository,
  logger?: AppLogger,
) {
  return {
    async list(_req: Request, res: Response, next: NextFunction) {
      try {
        const items = await blocklistRepo.findAll();
        res.json({
          success: true,
          blocked: items.map((b) => ({
            id: b.id,
            email: b.email,
            reason: b.reason,
            created_at: b.createdAt.toISOString(),
          })),
        });
      } catch (err) {
        next(err);
      }
    },

    async add(req: Request, res: Response, next: NextFunction) {
      try {
        const { email, reason } = req.body as { email: string; reason?: string };
        const result = await blocklistRepo.blockEmail(email, reason || "");
        logger?.info("blocklist", "Added email to campaign blocklist", {
          operation: "block_contact",
          email: result.blocked.email,
          cancelledPendingCount: result.cancelledPendingCount,
        });
        res.status(201).json({
          success: true,
          blocked: {
            id: result.blocked.id,
            email: result.blocked.email,
            reason: result.blocked.reason,
            created_at: result.blocked.createdAt.toISOString(),
          },
          cancelledPendingCount: result.cancelledPendingCount,
        });
      } catch (err) {
        next(err);
      }
    },

    async remove(req: Request, res: Response, next: NextFunction) {
      try {
        await blocklistRepo.unblockById(Number(req.params.id));
        logger?.info("blocklist", "Removed email from campaign blocklist", {
          operation: "unblock_contact",
        });
        res.json({ success: true, removed: true });
      } catch (err) {
        next(err);
      }
    },
  };
}
