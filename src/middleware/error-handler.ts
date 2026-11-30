import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { logger } from '../infrastructure/logging/logger.js';
import { AppError } from '../shared/errors/app-error.js';

type ErrorBody = {
  error: {
    code: string;
    message: string;
    details?: { field: string; message: string }[];
    requestId: string;
  };
};

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Resource not found.'));
};

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const requestId = String(req.id);

  let appError: AppError;
  if (err instanceof AppError) {
    appError = err;
  } else if (err instanceof ZodError) {
    appError = new AppError(
      400,
      'VALIDATION_ERROR',
      'The request is invalid.',
      err.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
    );
  } else if (isMissingRecordError(err)) {
    // A record vanished between the check and the write (for example a concurrent delete).
    appError = new AppError(404, 'NOT_FOUND', 'Resource not found.');
  } else if (isTooLargeError(err)) {
    appError = new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
  } else if (isBodyParserError(err)) {
    appError = new AppError(400, 'VALIDATION_ERROR', 'The request body is invalid.');
  } else {
    // Unexpected: log the cause, but never send internals to the client.
    logger.error({ err, requestId }, 'Unhandled error');
    appError = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong.');
  }

  const body: ErrorBody = {
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details ? { details: appError.details } : {}),
      requestId,
    },
  };
  res.status(appError.status).json(body);
};

function isMissingRecordError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    (err.code === 'P2025' || err.code === 'P2003')
  );
}

function isTooLargeError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && 'type' in err && err.type === 'entity.too.large'
  );
}

function isBodyParserError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    typeof err.type === 'string' &&
    err.type.startsWith('entity.')
  );
}
