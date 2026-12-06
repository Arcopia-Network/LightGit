import type { FastifyError, FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { AppError, isAppError } from '@lightgit/shared';
import { isPrismaInitError, isPrismaKnownError } from '@lightgit/db';

function prismaToAppError(err: { code: string; meta?: Record<string, unknown> }): AppError {
  switch (err.code) {
    case 'P2002':
      return AppError.conflict('Resource already exists', { fields: err.meta?.target ?? '' });
    case 'P2025':
      return AppError.notFound('Resource not found');
    case 'P2003':
      return AppError.badRequest('Related resource does not exist');
    default:
      return AppError.internal('Database operation failed');
  }
}

function statusToCode(status: number) {
  switch (status) {
    case 429:
      return 'rate_limited' as const;
    case 413:
      return 'payload_too_large' as const;
    case 404:
      return 'not_found' as const;
    case 401:
      return 'unauthorized' as const;
    case 403:
      return 'forbidden' as const;
    default:
      return 'bad_request' as const;
  }
}

export const errorHandlerPlugin = fp(async (app: FastifyInstance) => {
  app.setErrorHandler((rawErr: FastifyError | Error, request, reply) => {
    let err: AppError;
    const fe = rawErr as FastifyError;

    if (isAppError(rawErr)) {
      err = rawErr;
    } else if (rawErr instanceof ZodError) {
      err = new AppError('validation_failed', 'Validation failed', rawErr.flatten());
    } else if (fe.validation) {
      err = new AppError('validation_failed', fe.message, fe.validation);
    } else if (isPrismaKnownError(rawErr)) {
      err = prismaToAppError(rawErr);
    } else if (isPrismaInitError(rawErr)) {
      request.log.error({ err: rawErr }, 'database unavailable');
      err = new AppError('service_unavailable', 'The database is unavailable');
    } else if (fe.statusCode && fe.statusCode < 500) {
      err = new AppError(statusToCode(fe.statusCode), fe.message);
    } else {
      request.log.error({ err: rawErr }, 'unhandled error');
      err = AppError.internal();
    }

    if (err.statusCode >= 500 && isAppError(rawErr) && err.code !== 'service_unavailable') {
      request.log.error({ err: rawErr }, 'application error');
    }

    request.errorSummary = { code: err.code, message: err.message };
    if (err.statusCode < 500) {
      request.log.debug({ code: err.code, details: err.details }, err.message);
    }

    void reply.status(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        requestId: request.id,
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    void reply.status(404).send({
      error: { code: 'not_found', message: `Route not found: ${request.method} ${request.url}`, requestId: request.id },
    });
  });
});
