import 'dotenv/config';
import { z } from 'zod';

const booleanFromString = z.enum(['true', 'false']).transform((value) => value === 'true');

const optionalSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(16).optional(),
);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(57330),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: booleanFromString.default(false),
  ALLOWED_ORIGINS: z.string().min(1),
  JSON_BODY_LIMIT: z.string().default('1mb'),
  UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(12_582_912),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1_000).default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(120),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(1_000).default(15_000),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  SUPABASE_URL: z.string().url(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(20),
  SUPABASE_SECRET_KEY: z.string().min(20),
  SUPABASE_JWKS_URL: z.string().url(),
  SUPABASE_JWT_SECRET: optionalSecret,
  SUPABASE_JWT_ISSUER: z.string().url(),
  SUPABASE_JWT_AUDIENCE: z.string().default('authenticated'),
  AUTH_ACCESS_COOKIE: z.string().min(1).default('ai_factory_access'),
  AUTH_REFRESH_COOKIE: z.string().min(1).default('ai_factory_refresh'),
  AUTH_REFRESH_TTL_SECONDS: z.coerce.number().int().min(300).max(2_592_000).default(2_592_000),
  AUTH_USERNAME_DOMAIN: z.string().min(1).default('ai-factory.local'),
  ASSET_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]+$/)
    .default('ai-factory-assets'),
  STORAGE_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  MEDIA_SESSION_SECRET: z.string().min(32),
  MEDIA_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  CURSOR_SIGNING_SECRET: z.string().min(32),
  COOKIE_SECURE: booleanFromString.default(false),
  COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  GEMINI_API_KEY: z.string().min(20),
  GEMINI_SCRIPT_MODEL: z.string().min(1).default('gemini-3.7-flash'),
  GEMINI_STORYBOARD_MODEL: z.string().min(1).default('gemini-3.1-flash-image'),
  GEMINI_REVIEW_MODEL: z.string().min(1).default('gemini-3.7-flash'),
  GEMINI_VIDEO_PROMPT_MODEL: z.string().min(1).default('gemini-3.7-flash'),
  GEMINI_VIDEO_MODEL: z.string().min(1).default('gemini-omni-flash-preview'),
  GEMINI_TTS_MODEL: z.string().min(1).default('gemini-3.1-flash-tts-preview'),
  GEMINI_TTS_VOICE: z.string().min(1).default('Kore'),
  CONTENT_MASTER_PROMPT_B64: z.string().min(8),
  CONTENT_PROMPT_VERSION: z.string().min(1).default('v1'),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  PROVIDER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  PROVIDER_MAX_RETRIES: z.coerce.number().int().min(1).max(10).default(3),
  STORYBOARD_QUALITY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  JOB_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1_000),
  JOB_LEASE_SECONDS: z.coerce.number().int().min(30).default(900),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(4),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
  WORKER_ID: z.string().optional(),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  MEDIA_TARGET_DURATION_SECONDS: z.coerce.number().positive().default(10),
  MEDIA_VIDEO_FPS: z.coerce.number().int().min(12).max(60).default(30),
  MEDIA_AUDIO_LOUDNESS_LUFS: z.coerce.number().min(-30).max(-5).default(-16),
  TEMP_DIR: z.string().min(1).default('.temp'),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const fields = parsed.error.issues.map((issue) => issue.path.join('.') || 'environment');
  throw new Error(`Invalid backend environment variables: ${[...new Set(fields)].join(', ')}`);
}

export const env = {
  ...parsed.data,
  allowedOrigins: parsed.data.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()),
  masterPrompt: Buffer.from(parsed.data.CONTENT_MASTER_PROMPT_B64, 'base64').toString('utf8'),
};

if (!env.masterPrompt.trim()) {
  throw new Error('CONTENT_MASTER_PROMPT_B64 must decode to a non-empty prompt');
}

export type Env = typeof env;
