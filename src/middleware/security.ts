import crypto from "node:crypto";
import type { NextFunction, Request, Response, Express } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import type { ZodSchema } from "zod";
import type { JobConfig } from "../config/jobEnv.js";
import { verifyPassword } from "../utils/crypto.js";
import {
  AppError,
  AuthenticationError,
  AuthorizationError,
  ValidationError,
} from "../utils/errors.js";
import type { AppLogger } from "../utils/logger.js";

const SESSION_COOKIE_NAME = "mailplot_session";

function parseCookies(cookieHeader = ""): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const pair of String(cookieHeader).split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function signToken(payload: Record<string, unknown>, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken(
  token: string | undefined,
  secret: string,
): Record<string, unknown> | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(data, "base64url").toString("utf8"),
    ) as { exp?: number };
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const reqId =
    (req.headers["x-request-id"] as string) || crypto.randomUUID();
  (req as Request & { requestId?: string }).requestId = reqId;
  res.setHeader("X-Request-Id", reqId);
  next();
}

export function validateBody<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ");
      return next(new ValidationError(msg, parsed.error.issues));
    }
    req.body = parsed.data;
    next();
  };
}

export function createSecurityMiddleware(
  jobConfig: JobConfig,
  logger?: AppLogger,
) {
  const authEnabled = Boolean(
    jobConfig.appAuthPassword || jobConfig.appAuthPasswordHash,
  );
  const sessionSecret = jobConfig.sessionSecret;

  const helmetMiddleware = helmet({
    // Keep inline styles/CDN FontAwesome + Google Fonts working in existing public/index.html
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: "Too many authentication attempts, please try again later.",
    },
  });

  const apiWriteRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === "GET" || jobConfig.nodeEnv === "test",
    message: {
      success: false,
      error: "Rate limit exceeded for API write operations.",
    },
  });

  function csrfProtection(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): void {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      return next();
    }
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.headers.host;

    const allowedOrigins = new Set<string>();
    if (host) {
      allowedOrigins.add(`http://${host}`);
      allowedOrigins.add(`https://${host}`);
    }
    if (jobConfig.appBaseUrl) {
      try {
        allowedOrigins.add(new URL(jobConfig.appBaseUrl).origin);
      } catch {
        // ignore invalid base url
      }
    }

    if (origin) {
      if (!allowedOrigins.has(origin)) {
        return next(new AuthorizationError("Forbidden cross-origin request"));
      }
      return next();
    }

    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (!allowedOrigins.has(refOrigin)) {
          return next(new AuthorizationError("Forbidden cross-site referer"));
        }
      } catch {
        return next(new AuthorizationError("Invalid referer header"));
      }
    }

    return next();
  }

  function requireAuth(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): void {
    if (!authEnabled) return next();
    if (
      req.path.startsWith("/auth/") ||
      req.path === "/oauth/gmail/callback"
    ) {
      return next();
    }
    const cookies = parseCookies(req.headers.cookie);
    const session = verifyToken(cookies[SESSION_COOKIE_NAME], sessionSecret);
    if (!session) {
      return next(new AuthenticationError("Authentication required"));
    }
    (req as Request & { userSession?: Record<string, unknown> }).userSession =
      session;
    return next();
  }

  function registerAuthRoutes(app: Express): void {
    app.get("/api/auth/status", (req, res) => {
      if (!authEnabled) {
        return res.json({
          success: true,
          authEnabled: false,
          authenticated: true,
        });
      }
      const cookies = parseCookies(req.headers.cookie);
      const session = verifyToken(cookies[SESSION_COOKIE_NAME], sessionSecret);
      return res.json({
        success: true,
        authEnabled: true,
        authenticated: Boolean(session),
      });
    });

    app.post("/api/auth/login", authRateLimiter, async (req, res, next) => {
      try {
        if (!authEnabled) {
          return res.json({ success: true, authenticated: true });
        }
        const candidate = String(req.body?.password || "");
        const ok = await verifyPassword(candidate, {
          hash: jobConfig.appAuthPasswordHash || undefined,
          plain: jobConfig.appAuthPassword || undefined,
        });
        if (!ok) {
          throw new AuthenticationError("Invalid password");
        }
        const token = signToken(
          { sub: "owner", exp: Date.now() + 7 * 24 * 60 * 60 * 1000 },
          sessionSecret,
        );
        const isHttps = jobConfig.appBaseUrl.startsWith("https://");
        const cookieParts = [
          `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
          "HttpOnly",
          "SameSite=Lax",
          "Path=/",
          `Max-Age=${7 * 24 * 60 * 60}`,
        ];
        if (isHttps) cookieParts.push("Secure");
        res.setHeader("Set-Cookie", cookieParts.join("; "));
        return res.json({ success: true, authenticated: true });
      } catch (err) {
        return next(err);
      }
    });

    app.post("/api/auth/logout", (_req, res) => {
      res.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
      );
      res.json({ success: true });
    });
  }

  function errorHandler(
    err: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void {
    const reqId = (req as Request & { requestId?: string }).requestId || null;
    if (err instanceof AppError) {
      logger?.warn("http", err.message, {
        request_id: reqId,
        error_code: err.code,
        status: err.statusCode,
        path: req.path,
      });
      res.status(err.statusCode).json({
        success: false,
        error: err.message,
        code: err.code,
        ...(jobConfig.nodeEnv !== "production" && err.details
          ? { details: err.details }
          : {}),
      });
      return;
    }

    const errObj = err as { type?: string; status?: number; name?: string; code?: string; message?: string };
    if (errObj?.type === "entity.too.large" || errObj?.status === 413 || errObj?.code === "LIMIT_FILE_SIZE") {
      const msg =
        errObj?.code === "LIMIT_FILE_SIZE"
          ? "Uploaded file exceeds the 20 MB limit"
          : "Request payload too large";
      logger?.warn("http", msg, {
        request_id: reqId,
        error_code: "PAYLOAD_TOO_LARGE",
        status: 413,
        path: req.path,
      });
      res.status(413).json({
        success: false,
        error: msg,
        code: "PAYLOAD_TOO_LARGE",
      });
      return;
    }

    if (errObj?.name === "MulterError") {
      const msg = errObj.message || "File upload failed";
      logger?.warn("http", msg, {
        request_id: reqId,
        error_code: "UPLOAD_ERROR",
        status: 400,
        path: req.path,
      });
      res.status(400).json({
        success: false,
        error: msg,
        code: "UPLOAD_ERROR",
      });
      return;
    }

    const message =
      err instanceof Error ? err.message : "Internal server error";
    logger?.error("http", "Unhandled server error", {
      request_id: reqId,
      error_code: "INTERNAL_ERROR",
      path: req.path,
      error: message,
    });
    res.status(500).json({
      success: false,
      error:
        jobConfig.nodeEnv === "production"
          ? "Internal server error"
          : message,
      code: "INTERNAL_ERROR",
    });
  }

  return {
    helmetMiddleware,
    apiWriteRateLimiter,
    csrfProtection,
    requireAuth,
    registerAuthRoutes,
    errorHandler,
  };
}
