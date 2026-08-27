import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { authRouter } from './auth/auth.routes.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { assetRouter } from './features/assets/asset.routes.js';
import { contentRouter } from './features/content/content.routes.js';
import { errorHandler, notFoundHandler } from './http/middleware/error-handler.js';
import { query } from './infra/database.js';
import { AppError } from './shared/errors.js';

export const createApp = () => {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-origin' } }));
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || env.allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new AppError(403, 'ORIGIN_NOT_ALLOWED', 'Request origin is not allowed'));
      },
      credentials: true,
      methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Idempotency-Key', 'Range'],
      exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
    }),
  );
  app.use(
    pinoHttp({
      logger,
      genReqId(request, response) {
        const requestId = request.headers['x-request-id']?.toString() ?? randomUUID();
        response.setHeader('X-Request-Id', requestId);
        return requestId;
      },
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: env.JSON_BODY_LIMIT }));
  app.use(
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX_REQUESTS,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
    }),
  );

  app.get('/health/live', (_request, response) => response.json({ status: 'ok' }));
  app.get('/health/ready', async (_request, response) => {
    await query('SELECT 1');
    response.json({ status: 'ready' });
  });
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/assets', assetRouter);
  app.use('/api/v1', contentRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};
