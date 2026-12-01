import dotenv from "dotenv";
dotenv.config({ override: true });
import express from "express";
import multer from "multer";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  deleteEmail,
  deleteEmails,
  emptyTrash,
  getLatestEmails,
  getEmailDetails,
  getEmailAttachment,
  getSenderFrequency,
  moveDomainToSpam,
  moveSenderToSpam,
  sendEmailReply,
} from "./fetchEmails.js";
import { buildOutreachModule } from "./dist/app.js";

const ACTIVE_ATTACHMENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
]);

function parseConfiguredAccounts({ allowMissing = false } = {}) {
  const rawAccounts = process.env.EMAIL_ACCOUNTS;
  if (!rawAccounts) {
    if (allowMissing) return [];
    throw new Error(
      "EMAIL_ACCOUNTS is required. Set it to a JSON list such as [[\"user@gmail.com\",\"app-password\",\"gmail\"]].",
    );
  }

  let accounts;
  try {
    accounts = JSON.parse(rawAccounts);
  } catch (error) {
    throw new Error(`EMAIL_ACCOUNTS must contain valid JSON: ${error.message}`);
  }

  if (!Array.isArray(accounts) || accounts.length === 0) {
    if (allowMissing) return [];
    throw new Error("EMAIL_ACCOUNTS must be a non-empty JSON list");
  }

  return accounts.map((account, index) => {
    if (
      !Array.isArray(account) ||
      account.length < 2 ||
      account.length > 3 ||
      typeof account[0] !== "string" ||
      typeof account[1] !== "string" ||
      !account[0].trim() ||
      !account[1].trim()
    ) {
      throw new Error(
        `EMAIL_ACCOUNTS entry ${index + 1} must be [email, password, server?]`,
      );
    }

    return {
      id: String(index + 1),
      email: account[0].trim(),
      password: account[1].trim(),
      server: String(account[2] || "gmail").trim() || "gmail",
    };
  });
}

export async function createApp(options = {}) {
  const app = express();
  const buildModule = options.buildOutreachModule || buildOutreachModule;
  const outreach = buildModule(app, {
    jobConfig: options.jobConfig,
    jobConfigOptions: options.jobConfigOptions,
    repos: options.repos,
    logger: options.logger,
    gmailAdapter: options.gmailAdapter,
    gmailService: options.gmailService,
    quietLogs: options.quietLogs,
  });

  const uploadReplyAttachment = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
  });

  // Existing IMAP / Inbox accounts from .env (strictly isolated from campaign sending)
  const configuredAccounts = parseConfiguredAccounts({
    allowMissing: Boolean(options.allowMissingImapAccounts),
  });
  let activeAccountId =
    configuredAccounts[configuredAccounts.length - 1]?.id || "default";
  let lastConnectedAccountId = null;

  function selectAccount(accountId) {
    const account = configuredAccounts.find((item) => item.id === accountId);
    if (!account) return false;
    process.env.EMAIL = account.email;
    process.env.APP_PASSWORD = account.password;
    process.env.EMAILHOST =
      account.server.toLowerCase() === "gmail"
        ? "imap.gmail.com"
        : account.server;
    activeAccountId = account.id;
    return true;
  }

  if (configuredAccounts.length > 0) {
    selectAccount(activeAccountId);
  }

  const blockedSendersPath = new URL("./blocked-senders.json", import.meta.url);
  const blockedDomainsPath = new URL("./blocked-domains.json", import.meta.url);
  let blockedSenders = [];
  let blockedDomains = [];
  let blockCheckRunning = false;

  async function loadBlockedSenders() {
    try {
      const savedSenders = JSON.parse(await readFile(blockedSendersPath, "utf8"));
      blockedSenders = Array.isArray(savedSenders) ? savedSenders : [];
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Could not load blocked senders:", error);
      }
    }
  }

  async function saveBlockedSenders() {
    await writeFile(
      blockedSendersPath,
      `${JSON.stringify(blockedSenders, null, 2)}\n`,
      "utf8",
    );
  }

  async function loadBlockedDomains() {
    try {
      const savedDomains = JSON.parse(await readFile(blockedDomainsPath, "utf8"));
      blockedDomains = Array.isArray(savedDomains) ? savedDomains : [];
    } catch (error) {
      if (error.code !== "ENOENT")
        console.error("Could not load blocked domains:", error);
    }
  }

  async function saveBlockedDomains() {
    await writeFile(
      blockedDomainsPath,
      `${JSON.stringify(blockedDomains, null, 2)}\n`,
      "utf8",
    );
  }

  async function enforceBlockedSenders() {
    if (
      configuredAccounts.length === 0 ||
      blockCheckRunning ||
      (blockedSenders.length === 0 && blockedDomains.length === 0)
    )
      return;
    blockCheckRunning = true;

    try {
      for (const senderEmail of blockedSenders) {
        try {
          await moveSenderToSpam(senderEmail);
        } catch (error) {
          console.error(`Could not enforce block for ${senderEmail}:`, error);
        }
      }
      for (const domain of blockedDomains) {
        try {
          await moveDomainToSpam(domain);
        } catch (error) {
          console.error(`Could not enforce block for ${domain}:`, error);
        }
      }
    } finally {
      blockCheckRunning = false;
    }
  }

  await loadBlockedSenders();
  await loadBlockedDomains();

  app.use(express.json({ limit: "2mb" }));
  app.use(express.static("public"));

  // Mount TypeScript Outreach routes, security middlewares, and Zod validation
  outreach.mountRoutes(app);

  // Existing IMAP / Inbox API routes (preserved)
  app.get("/api/accounts", (req, res) => {
    res.json({
      success: true,
      activeAccountId,
      accounts: configuredAccounts.map(({ id, email }) => ({ id, email })),
    });
  });

  app.post("/api/accounts/select", (req, res) => {
    const accountId = String(req.body?.accountId || "");
    if (!selectAccount(accountId)) {
      return res
        .status(404)
        .json({ success: false, error: "Email account not found" });
    }
    res.json({ success: true, activeAccountId });
  });

  app.get("/api/emails", async (req, res) => {
    const folder = req.query.folder || "INBOX";
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 50;
    try {
      const result = await getLatestEmails(folder, page, limit);
      if (page === 1 && lastConnectedAccountId !== activeAccountId) {
        console.log(`Connected successfully: ${process.env.EMAIL}`);
        lastConnectedAccountId = activeAccountId;
      }
      res.json({ success: true, ...result });
    } catch (error) {
      console.error(`Email connection failed for ${process.env.EMAIL}:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to fetch emails",
      });
    }
  });

  app.get("/api/emails/:uid", async (req, res) => {
    const { uid } = req.params;
    const folder = req.query.folder || "INBOX";
    try {
      const details = await getEmailDetails(uid, folder);
      if (!details) {
        return res.status(404).json({ success: false, error: "Email not found" });
      }
      res.json({ success: true, data: details });
    } catch (error) {
      console.error(`Error fetching email details for UID ${uid}:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to fetch email details",
      });
    }
  });

  app.get("/api/emails/:uid/attachments/:index", async (req, res) => {
    const { uid, index } = req.params;
    const folder = req.query.folder || "INBOX";
    try {
      const attachment = await getEmailAttachment(
        uid,
        parseInt(index, 10),
        folder,
      );
      if (!attachment) {
        return res
          .status(404)
          .json({ success: false, error: "Attachment not found" });
      }
      const normalizedCt = String(attachment.contentType || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const dispositionType = ACTIVE_ATTACHMENT_TYPES.has(normalizedCt)
        ? "attachment"
        : "inline";
      res.setHeader("Content-Type", attachment.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox");
      res.setHeader(
        "Content-Disposition",
        `${dispositionType}; filename="${encodeURIComponent(attachment.filename)}"`,
      );
      res.send(attachment.content);
    } catch (error) {
      console.error(
        `Error fetching attachment index ${index} for UID ${uid}:`,
        error,
      );
      res.status(500).json({
        success: false,
        error: error.message || "Failed to fetch attachment",
      });
    }
  });

  app.post(
    "/api/emails/:uid/reply",
    uploadReplyAttachment.single("attachment"),
    async (req, res) => {
      const { uid } = req.params;
      const to = String(req.body?.to || "").trim();
      const text = String(req.body?.text || "").trim();
      const subject = String(req.body?.subject || "").trim();
      const inReplyTo = String(req.body?.inReplyTo || "").trim();
      const count = Number.parseInt(req.body?.count, 10) || 1;
      let references;
      try {
        references = JSON.parse(req.body?.references || "[]");
      } catch {
        references = [];
      }
      if (!Array.isArray(references)) references = [];

      const missingFields = [
        !to && "recipient",
        !subject && "subject",
        !text && "reply text",
      ].filter(Boolean);

      if (missingFields.length > 0) {
        return res.status(400).json({
          success: false,
          error: `${missingFields.join(", ")} ${missingFields.length === 1 ? "is" : "are"} required`,
        });
      }

      if (count < 1 || count > 100) {
        return res.status(400).json({
          success: false,
          error: "Send count must be between 1 and 100",
        });
      }

      try {
        for (let sendIndex = 0; sendIndex < count; sendIndex += 1) {
          await sendEmailReply({
            to,
            subject,
            text,
            inReplyTo,
            references,
            attachment: req.file,
          });
        }
        res.json({ success: true, sentCount: count });
      } catch (error) {
        console.error(`Error sending reply for email UID ${uid}:`, error);
        res.status(500).json({
          success: false,
          error: error.message || "Failed to send reply",
        });
      }
    },
  );

  app.delete("/api/emails/bulk", async (req, res) => {
    const folder = req.query.folder || "INBOX";
    const uids = Array.isArray(req.body?.uids)
      ? req.body.uids
          .map((uid) => Number.parseInt(uid, 10))
          .filter(Number.isInteger)
      : [];

    if (uids.length === 0) {
      return res
        .status(400)
        .json({ success: false, error: "No emails selected" });
    }

    try {
      await deleteEmails(uids, folder);
      res.json({ success: true, deleted: uids.length });
    } catch (error) {
      console.error("Error deleting selected emails:", error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to delete selected emails",
      });
    }
  });

  app.delete("/api/emails/:uid", async (req, res) => {
    const { uid } = req.params;
    const folder = req.query.folder || "INBOX";
    try {
      await deleteEmail(uid, folder);
      res.json({ success: true });
    } catch (error) {
      console.error(`Error deleting email UID ${uid}:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to delete email",
      });
    }
  });

  app.delete("/api/trash", async (req, res) => {
    const folder = "[Gmail]/Trash";
    try {
      await emptyTrash(folder);
      res.json({ success: true });
    } catch (error) {
      console.error(`Error emptying trash folder ${folder}:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to empty trash",
      });
    }
  });

  app.post("/api/spam-sender", async (req, res) => {
    const senderEmail = String(req.body?.senderEmail || "")
      .trim()
      .toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid sender email address",
      });
    }

    try {
      if (!blockedSenders.includes(senderEmail)) {
        blockedSenders.push(senderEmail);
        await saveBlockedSenders();
      }

      const moved = await moveSenderToSpam(senderEmail);
      res.json({ success: true, moved, blocked: true });
    } catch (error) {
      console.error(`Error moving emails from ${senderEmail} to Spam:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to move sender emails to Spam",
      });
    }
  });

  app.post("/api/spam-domain", async (req, res) => {
    const domain = String(req.body?.domain || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");

    if (
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
        domain,
      )
    ) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid domain such as example.com",
      });
    }

    try {
      if (!blockedDomains.includes(domain)) {
        blockedDomains.push(domain);
        await saveBlockedDomains();
      }
      const moved = await moveDomainToSpam(domain);
      res.json({ success: true, moved, blocked: true });
    } catch (error) {
      console.error(`Error moving domain emails from ${domain} to Spam:`, error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to block email domain",
      });
    }
  });

  app.get("/api/senders", async (req, res) => {
    const folder = req.query.folder || "INBOX";
    const limit = Math.min(10000, parseInt(req.query.limit, 10) || 10000);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    try {
      const result = await getSenderFrequency(folder, limit, offset);
      res.json({ success: true, ...result });
    } catch (error) {
      console.error("Error analyzing senders:", error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to analyze senders",
      });
    }
  });

  // Centralized typed error handler (must be registered last)
  outreach.mountErrorHandler(app);

  return {
    app,
    repos: outreach.repos,
    jobConfig: outreach.jobConfig,
    logger: outreach.logger,
    services: outreach.services,
    enforceBlockedSenders,
  };
}

export async function startServer() {
  const port = process.env.PORT || 3000;
  const {
    app,
    repos,
    jobConfig,
    services,
    enforceBlockedSenders,
  } = await createApp({ allowMissingImapAccounts: true });

  const spamTimer = setInterval(enforceBlockedSenders, 60 * 1000);
  if (typeof spamTimer.unref === "function") spamTimer.unref();
  enforceBlockedSenders();

  services.cronScheduler.start();

  const server = app.listen(port, jobConfig.host, () => {
    console.log(
      `MailPlot running at http://${jobConfig.host}:${port} (DRY_RUN=${jobConfig.dryRun}, .env.job=${jobConfig.jobEnvExists ? "loaded" : "not found"})`,
    );
  });

  const shutdown = async () => {
    clearInterval(spamTimer);
    services.cronScheduler.stop();
    server.close(async () => {
      await repos.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return { server, repos };
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  startServer();
}
