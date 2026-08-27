process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ALLOWED_ORIGINS = 'http://localhost:5173';
process.env.DATABASE_URL = 'postgresql://postgres:test@127.0.0.1:57322/postgres';
process.env.SUPABASE_URL = 'http://127.0.0.1:57321';
process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key-that-is-long-enough';
process.env.SUPABASE_SECRET_KEY = 'test-secret-key-that-is-long-enough';
process.env.SUPABASE_JWKS_URL = 'http://127.0.0.1:57321/auth/v1/.well-known/jwks.json';
process.env.SUPABASE_JWT_SECRET = 'test-supabase-jwt-secret-that-is-long-enough';
process.env.SUPABASE_JWT_ISSUER = 'http://127.0.0.1:57321/auth/v1';
process.env.SUPABASE_JWT_AUDIENCE = 'authenticated';
process.env.MEDIA_SESSION_SECRET = 'test-media-session-secret-that-is-at-least-32-characters';
process.env.CURSOR_SIGNING_SECRET = 'test-cursor-signing-secret-that-is-at-least-32-characters';
process.env.GEMINI_API_KEY = 'test-gemini-api-key-that-is-long-enough';
process.env.CONTENT_MASTER_PROMPT_B64 = Buffer.from('Test master prompt', 'utf8').toString(
  'base64',
);
