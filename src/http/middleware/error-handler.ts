import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import { AppError } from '../../shared/errors.js';

export const notFoundHandler: RequestHandler = (request, _response, next) => {
  next(
    new AppError(404, 'ROUTE_NOT_FOUND', `Route ${request.method} ${request.path} was not found`),
  );
};

export const errorHandler: ErrorRequestHandler = (error, request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const requestId = request.id;
  if (error instanceof AppError) {
    response
      .status(error.status)
      .type('application/problem+json')
      .json({
        type: `https://ai-factory.local/problems/${error.code.toLowerCase()}`,
        title: error.code,
        status: error.status,
        detail: error.message,
        requestId,
        ...(error.details === undefined ? {} : { details: error.details }),
      });
    return;
  }
  if (error instanceof ZodError) {
    response
      .status(422)
      .type('application/problem+json')
      .json({
        type: 'https://ai-factory.local/problems/validation-error',
        title: 'VALIDATION_ERROR',
        status: 422,
        detail: 'Request validation failed',
        requestId,
        errors: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    return;
  }
  logger.error({ err: error, requestId }, 'Unhandled request error');
  response.status(500).type('application/problem+json').json({
    type: 'https://ai-factory.local/problems/internal-error',
    title: 'INTERNAL_ERROR',
    status: 500,
    detail: 'An unexpected error occurred',
    requestId,
  });
};
