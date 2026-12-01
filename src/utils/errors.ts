export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly retryable: boolean;

  constructor(
    message: string,
    {
      statusCode = 500,
      code = "INTERNAL_ERROR",
      details = undefined,
      retryable = false,
    }: {
      statusCode?: number;
      code?: string;
      details?: unknown;
      retryable?: boolean;
    } = {},
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { statusCode: 400, code: "VALIDATION_ERROR", details });
  }
}

export class AuthenticationError extends AppError {
  constructor(message = "Authentication required", details?: unknown) {
    super(message, { statusCode: 401, code: "AUTHENTICATION_ERROR", details });
  }
}

export class AuthorizationError extends AppError {
  constructor(message = "Forbidden", details?: unknown) {
    super(message, { statusCode: 403, code: "AUTHORIZATION_ERROR", details });
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(message, { statusCode: 404, code: "NOT_FOUND" });
  }
}

export class ProviderError extends AppError {
  constructor(
    message: string,
    {
      statusCode = 502,
      code = "PROVIDER_ERROR",
      retryable = false,
      details = undefined,
    }: {
      statusCode?: number;
      code?: string;
      retryable?: boolean;
      details?: unknown;
    } = {},
  ) {
    super(message, { statusCode, code, retryable, details });
  }
}

export class RateLimitError extends ProviderError {
  constructor(message = "Provider rate limit exceeded", details?: unknown) {
    super(message, {
      statusCode: 429,
      code: "RATE_LIMIT_ERROR",
      retryable: true,
      details,
    });
  }
}

export class EmailSendError extends ProviderError {
  constructor(
    message: string,
    {
      statusCode = 500,
      code = "EMAIL_SEND_ERROR",
      retryable = false,
      details = undefined,
    }: {
      statusCode?: number;
      code?: string;
      retryable?: boolean;
      details?: unknown;
    } = {},
  ) {
    super(message, { statusCode, code, retryable, details });
  }
}

export class DatabaseError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { statusCode: 500, code: "DATABASE_ERROR", details });
  }
}
