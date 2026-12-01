import type { NextFunction, Request, Response } from "express";
import type { JobConfig } from "../config/jobEnv.js";
import type { IRepositoryBundle } from "../repositories/interfaces.js";
import type { AppLogger } from "../utils/logger.js";

export function createSystemController(
  repos: IRepositoryBundle,
  jobConfig: JobConfig,
  logger?: AppLogger,
) {
  return {
    async status(_req: Request, res: Response, next: NextFunction) {
      try {
        const killSwitchActive = await repos.system.isKillSwitchActive();
        res.json({
          success: true,
          dryRun: jobConfig.dryRun,
          jobEnvExists: jobConfig.jobEnvExists,
          defaultTimezone: jobConfig.defaultTimezone,
          killSwitchActive,
          authEnabled: Boolean(
            jobConfig.appAuthPassword || jobConfig.appAuthPasswordHash,
          ),
        });
      } catch (err) {
        next(err);
      }
    },

    async toggleKillSwitch(req: Request, res: Response, next: NextFunction) {
      try {
        const active = req.body?.active !== false;
        await repos.system.setSetting(
          "global_kill_switch",
          active ? "true" : "false",
        );
        let pausedCampaigns = 0;
        if (active) {
          pausedCampaigns = await repos.campaigns.pauseAllActive();
          logger?.warn("kill_switch", "GLOBAL STOP ALL SENDING activated", {
            operation: "kill_switch",
            pausedCampaigns,
          });
        } else {
          logger?.info("kill_switch", "Global sending kill switch cleared", {
            operation: "kill_switch",
          });
        }
        res.json({
          success: true,
          killSwitchActive: await repos.system.isKillSwitchActive(),
          pausedCampaigns,
        });
      } catch (err) {
        next(err);
      }
    },

    async listLogs(req: Request, res: Response, next: NextFunction) {
      try {
        const logs = await repos.system.listLogs({
          level: req.query.level
            ? String(req.query.level).toLowerCase()
            : undefined,
          campaignId: req.query.campaignId
            ? Number(req.query.campaignId)
            : undefined,
          limit: req.query.limit ? Number(req.query.limit) : 100,
        });
        res.json({
          success: true,
          logs: logs.map((l) => ({
            id: l.id,
            level: l.level,
            component: l.component,
            message: l.message,
            request_id: l.requestId,
            campaign_id: l.campaignId,
            contact_id: l.contactId,
            email_message_id: l.emailMessageId,
            account_id: l.accountId,
            operation: l.operation,
            duration_ms: l.durationMs,
            error_code: l.errorCode,
            context: JSON.stringify(l.context),
            created_at: l.createdAt.toISOString(),
          })),
        });
      } catch (err) {
        next(err);
      }
    },
  };
}
