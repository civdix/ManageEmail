import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AccountService } from "../services/accountService.js";
import type { GmailService } from "../services/gmailService.js";
import { NotFoundError } from "../utils/errors.js";
import type { AppLogger } from "../utils/logger.js";

export function createOAuthStateStore() {
  const pendingStates = new Map<
    string,
    { createdAt: number; reconnectEmail: string }
  >();

  return {
    issue(reconnectEmail = ""): string {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const [k, v] of pendingStates.entries()) {
        if (v.createdAt < cutoff) pendingStates.delete(k);
      }
      const state = crypto.randomBytes(24).toString("hex");
      pendingStates.set(state, { createdAt: Date.now(), reconnectEmail });
      return state;
    },
    consume(state: string): boolean {
      if (!state || !pendingStates.has(state)) return false;
      pendingStates.delete(state);
      return true;
    },
  };
}

export function createAccountsController(
  accountService: AccountService,
  gmailService: GmailService,
  oauthStateStore: ReturnType<typeof createOAuthStateStore>,
) {
  return {
    async list(_req: Request, res: Response, next: NextFunction) {
      try {
        const accounts = await accountService.listAccounts();
        res.json({
          success: true,
          oauthConfigured: gmailService.isOAuthConfigured(),
          accounts,
        });
      } catch (err) {
        next(err);
      }
    },

    async initiateConnect(req: Request, res: Response, next: NextFunction) {
      try {
        const id = req.params.id ? Number(req.params.id) : null;
        let email = String(req.body?.email || "").trim();
        if (id) {
          const acc = await accountService.getAccountById(id);
          if (!acc) throw new NotFoundError("Email account not found");
          email = acc.email;
        }
        const state = oauthStateStore.issue(email);
        const authUrl = gmailService.buildAuthUrl(state, email);
        res.json({ success: true, authUrl });
      } catch (err) {
        next(err);
      }
    },

    async update(req: Request, res: Response, next: NextFunction) {
      try {
        const account = await accountService.updateAccountSettings(
          Number(req.params.id),
          req.body,
        );
        res.json({ success: true, account });
      } catch (err) {
        next(err);
      }
    },

    async pause(req: Request, res: Response, next: NextFunction) {
      try {
        const account = await accountService.pauseAccount(
          Number(req.params.id),
        );
        res.json({ success: true, account });
      } catch (err) {
        next(err);
      }
    },

    async resume(req: Request, res: Response, next: NextFunction) {
      try {
        const account = await accountService.resumeAccount(
          Number(req.params.id),
        );
        res.json({ success: true, account });
      } catch (err) {
        next(err);
      }
    },

    async remove(req: Request, res: Response, next: NextFunction) {
      try {
        const result = await accountService.removeAccount(
          Number(req.params.id),
        );
        res.json({ success: true, ...result });
      } catch (err) {
        next(err);
      }
    },
  };
}

export function createOAuthController(
  gmailService: GmailService,
  accountService: AccountService,
  oauthStateStore: ReturnType<typeof createOAuthStateStore>,
  logger?: AppLogger,
) {
  return {
    status(_req: Request, res: Response) {
      res.json({
        success: true,
        configured: gmailService.isOAuthConfigured(),
      });
    },

    start(req: Request, res: Response, next: NextFunction) {
      try {
        const email = String(req.query.email || "").trim();
        const state = oauthStateStore.issue(email);
        const authUrl = gmailService.buildAuthUrl(state, email);
        if (req.query.format === "json") {
          return res.json({ success: true, authUrl });
        }
        res.redirect(authUrl);
      } catch (err) {
        next(err);
      }
    },

    async callback(req: Request, res: Response) {
      const { code, state, error: oauthError } = req.query;
      if (oauthError) {
        logger?.warn("oauth", "Google OAuth returned error", {
          operation: "oauth_callback",
          error: String(oauthError),
        });
        return res.redirect(
          `/?page=email-accounts&oauth=error&message=${encodeURIComponent(String(oauthError))}`,
        );
      }

      if (!state || !oauthStateStore.consume(String(state))) {
        return res
          .status(400)
          .send(
            "Invalid or expired OAuth state parameter. Please restart connection.",
          );
      }

      if (!code) {
        return res.status(400).send("Missing authorization code.");
      }

      try {
        const tokens = await gmailService.exchangeCodeForTokens(String(code));
        const email = await gmailService.fetchProfileEmail(tokens.access_token);
        if (!email) {
          throw new Error(
            "Could not determine Gmail address from OAuth profile",
          );
        }
        await accountService.upsertOAuthAccount({ email, tokens });
        res.redirect(
          `/?page=email-accounts&oauth=success&email=${encodeURIComponent(email)}`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger?.error("oauth", "Failed OAuth callback exchange", {
          operation: "oauth_callback",
          error: message,
        });
        res.redirect(
          `/?page=email-accounts&oauth=error&message=${encodeURIComponent(message)}`,
        );
      }
    },
  };
}
