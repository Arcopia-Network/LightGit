/** Unified application error type, converted to an HTTP response by the Fastify error handler */

export type ErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthorized'
  | 'two_factor_required'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'gone'
  | 'unprocessable'
  | 'rate_limited'
  | 'payload_too_large'
  | 'internal_error'
  | 'not_implemented'
  | 'service_unavailable'
  | 'git_error'
  | 'merge_conflict'
  | 'protected_branch'
  | 'quota_exceeded';

const STATUS_MAP: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthorized: 401,
  two_factor_required: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  unprocessable: 422,
  rate_limited: 429,
  payload_too_large: 413,
  internal_error: 500,
  not_implemented: 501,
  service_unavailable: 503,
  git_error: 500,
  merge_conflict: 409,
  protected_branch: 403,
  quota_exceeded: 413,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details: unknown;
  readonly expose: boolean;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = STATUS_MAP[code];
    this.details = details;
    this.expose = this.statusCode < 500;
  }

  static badRequest(message: string, details?: unknown): AppError {
    return new AppError('bad_request', message, details);
  }
  static unauthorized(message = 'Authentication required'): AppError {
    return new AppError('unauthorized', message);
  }
  static forbidden(message = 'You do not have permission to perform this action'): AppError {
    return new AppError('forbidden', message);
  }
  static notFound(message = 'Resource not found'): AppError {
    return new AppError('not_found', message);
  }
  static conflict(message: string, details?: unknown): AppError {
    return new AppError('conflict', message, details);
  }
  static unprocessable(message: string, details?: unknown): AppError {
    return new AppError('unprocessable', message, details);
  }
  static internal(message = 'Internal server error', details?: unknown): AppError {
    return new AppError('internal_error', message, details);
  }
  static git(message: string, details?: unknown): AppError {
    return new AppError('git_error', message, details);
  }
  static notImplemented(message = 'Not implemented yet'): AppError {
    return new AppError('not_implemented', message);
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
