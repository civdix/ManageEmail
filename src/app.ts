import type { Express } from "express";
import { loadJobConfig, type JobConfig } from "./config/jobEnv.js";
import type { IRepositoryBundle } from "./repositories/interfaces.js";
import { createPrismaRepositories } from "./repositories/prismaRepository.js";
import { createLogger, type AppLogger } from "./utils/logger.js";
import {
  createSecurityMiddleware,
  requestIdMiddleware,
} from "./middleware/security.js";
import {
  createGmailService,
  type GmailClientAdapter,
  type GmailService,
} from "./services/gmailService.js";
import { createAccountService } from "./services/accountService.js";
import { createContactService } from "./services/contactService.js";
import { createSchedulerService } from "./services/schedulerService.js";
import { createCampaignService } from "./services/campaignService.js";
import { createTrackingService } from "./services/trackingService.js";
import { createSendWorker } from "./workers/sendWorker.js";
import { createReplyWorker } from "./workers/replyWorker.js";
import { createCronScheduler } from "./jobs/cronScheduler.js";
import { createContactsController } from "./controllers/contactsController.js";
import { createCampaignsController } from "./controllers/campaignsController.js";
import {
  createAccountsController,
  createOAuthController,
  createOAuthStateStore,
} from "./controllers/accountsController.js";
import { createMessagesController } from "./controllers/messagesController.js";
import { createSystemController } from "./controllers/systemController.js";
import { createBlocklistController } from "./controllers/blocklistController.js";
import { createContactsRouter } from "./routes/contactsRoutes.js";
import { createCampaignsRouter } from "./routes/campaignsRoutes.js";
import {
  createAccountsRouter,
  createOAuthRouter,
} from "./routes/accountsRoutes.js";
import { createMessagesRouter } from "./routes/messagesRoutes.js";
import {
  createSystemRouter,
  createTrackingRouter,
} from "./routes/systemRoutes.js";
import { createBlocklistRouter } from "./routes/blocklistRoutes.js";

export interface OutreachModuleOptions {
  jobConfig?: JobConfig;
  jobConfigOptions?: {
    cwd?: string;
    jobEnvPath?: string;
    overrides?: Record<string, unknown>;
  };
  repos?: IRepositoryBundle;
  logger?: AppLogger;
  gmailAdapter?: GmailClientAdapter;
  gmailService?: GmailService;
  quietLogs?: boolean;
}

export function buildOutreachModule(
  app: Express,
  options: OutreachModuleOptions = {},
) {
  const jobConfig =
    options.jobConfig || loadJobConfig(options.jobConfigOptions);
  const repos =
    options.repos ||
    createPrismaRepositories(jobConfig.databaseUrl || undefined);
  const logger =
    options.logger ||
    createLogger(repos.system, { quietConsole: Boolean(options.quietLogs) });

  const gmailService =
    options.gmailService ||
    createGmailService({
      jobConfig,
      accountRepo: repos.accounts,
      logger,
      adapter: options.gmailAdapter,
    });
  const accountService = createAccountService(
    repos.accounts,
    jobConfig,
    logger,
  );
  const contactService = createContactService(repos.contacts, logger);
  const schedulerService = createSchedulerService(
    repos.campaigns,
    repos.messages,
    logger,
    repos.blocklist,
  );
  const campaignService = createCampaignService(
    repos,
    schedulerService,
    accountService.sanitizeAccount,
    logger,
  );
  const trackingService = createTrackingService(repos.messages, logger);
  const sendWorker = createSendWorker({
    repos,
    jobConfig,
    gmailService,
    logger,
  });
  const replyWorker = createReplyWorker({
    repos,
    jobConfig,
    gmailService,
    logger,
  });
  const cronScheduler = createCronScheduler({
    jobConfig,
    sendWorker,
    replyWorker,
    logger,
  });

  const security = createSecurityMiddleware(jobConfig, logger);

  if (jobConfig.nodeEnv === "production") {
    app.set("trust proxy", 1);
  }

  // Global security & observability middlewares
  app.use(requestIdMiddleware);
  app.use(security.helmetMiddleware);

  return {
    jobConfig,
    repos,
    logger,
    security,
    services: {
      gmailService,
      accountService,
      contactService,
      schedulerService,
      campaignService,
      trackingService,
      sendWorker,
      replyWorker,
      cronScheduler,
    },
    mountRoutes(targetApp: Express) {
      targetApp.use("/t", createTrackingRouter(trackingService));
      targetApp.use("/api", (_req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
      });
      targetApp.use("/api", security.apiWriteRateLimiter);
      targetApp.use("/api", security.csrfProtection);
      security.registerAuthRoutes(targetApp);
      targetApp.use("/api", security.requireAuth);

      const oauthStateStore = createOAuthStateStore();
      const contactsCtrl = createContactsController(contactService);
      const campaignsCtrl = createCampaignsController(
        campaignService,
        sendWorker,
        replyWorker,
      );
      const accountsCtrl = createAccountsController(
        accountService,
        gmailService,
        oauthStateStore,
      );
      const oauthCtrl = createOAuthController(
        gmailService,
        accountService,
        oauthStateStore,
        logger,
      );
      const messagesCtrl = createMessagesController(
        repos.messages,
        gmailService,
      );
      const systemCtrl = createSystemController(repos, jobConfig, logger);
      const blocklistCtrl = createBlocklistController(repos.blocklist, logger);

      targetApp.use("/api/contacts", createContactsRouter(contactsCtrl));
      targetApp.use("/api/campaigns", createCampaignsRouter(campaignsCtrl));
      targetApp.use("/api/email-accounts", createAccountsRouter(accountsCtrl));
      targetApp.use(
        "/api/outreach-accounts",
        createAccountsRouter(accountsCtrl),
      );
      targetApp.use("/api/oauth", createOAuthRouter(oauthCtrl));
      targetApp.use("/api/email-messages", createMessagesRouter(messagesCtrl));
      targetApp.use("/api/blocklist", createBlocklistRouter(blocklistCtrl));
      targetApp.use("/api/system", createSystemRouter(systemCtrl));
    },
    mountErrorHandler(targetApp: Express) {
      targetApp.use(security.errorHandler);
    },
  };
}
