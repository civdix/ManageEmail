import cron, { type ScheduledTask } from "node-cron";
import type { JobConfig } from "../config/jobEnv.js";
import type { SendWorker } from "../workers/sendWorker.js";
import type { ReplyWorker } from "../workers/replyWorker.js";
import type { AppLogger } from "../utils/logger.js";

/**
 * Database-backed cron scheduler using `node-cron`.
 * All critical scheduling timestamps reside in PostgreSQL so restarts recover cleanly.
 */
export function createCronScheduler({
  jobConfig,
  sendWorker,
  replyWorker,
  logger,
}: {
  jobConfig: JobConfig;
  sendWorker: SendWorker;
  replyWorker: ReplyWorker;
  logger?: AppLogger;
}) {
  let sendTask: ScheduledTask | null = null;
  let replyTask: ScheduledTask | null = null;

  function start() {
    if (!sendTask) {
      const workerCron = cron.validate(jobConfig.workerCron)
        ? jobConfig.workerCron
        : "*/5 * * * * *";
      sendTask = cron.schedule(workerCron, () => {
        sendWorker.tick().catch(() => {});
      });
      sendWorker.tick().catch(() => {});
    }

    if (!replyTask) {
      const replyCron = cron.validate(jobConfig.replyCron)
        ? jobConfig.replyCron
        : "0 * * * * *";
      replyTask = cron.schedule(replyCron, () => {
        replyWorker.tick().catch(() => {});
      });
    }

    logger?.info("scheduler", "Started node-cron background workers", {
      operation: "cron_start",
      workerCron: jobConfig.workerCron,
      replyCron: jobConfig.replyCron,
    });
  }

  function stop() {
    sendTask?.stop();
    replyTask?.stop();
    sendTask = null;
    replyTask = null;
  }

  return { start, stop };
}
