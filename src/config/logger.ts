import pino from 'pino';
import { env } from './env.js';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: {
    service: 'ai-factory-backend',
    environment: env.NODE_ENV,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers.set-cookie',
      '*.apiKey',
      '*.accessToken',
      '*.refreshToken',
      '*.providerReference',
      '*.objectPath',
    ],
    censor: '[REDACTED]',
  },
});
