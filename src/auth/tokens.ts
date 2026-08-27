import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import { env } from '../config/env.js';
import { AppError } from '../shared/errors.js';

const jwks = createRemoteJWKSet(new URL(env.SUPABASE_JWKS_URL), {
  timeoutDuration: 5_000,
  cooldownDuration: 30_000,
});
const symmetricSupabaseKey = env.SUPABASE_JWT_SECRET
  ? new TextEncoder().encode(env.SUPABASE_JWT_SECRET)
  : undefined;
const mediaKey = new TextEncoder().encode(env.MEDIA_SESSION_SECRET);

export interface AuthIdentity {
  userId: string;
  email?: string;
  expiresAt: number;
}

export const verifySupabaseAccessToken = async (token: string): Promise<AuthIdentity> => {
  try {
    const result = await jwtVerify(token, symmetricSupabaseKey ?? jwks, {
      issuer: env.SUPABASE_JWT_ISSUER,
      audience: env.SUPABASE_JWT_AUDIENCE,
      ...(symmetricSupabaseKey ? { algorithms: ['HS256'] } : {}),
    });
    const expiresAt = result.payload.exp;
    if (!result.payload.sub || !expiresAt) {
      throw new Error('Required JWT claims are missing');
    }
    return {
      userId: result.payload.sub,
      ...(typeof result.payload.email === 'string' ? { email: result.payload.email } : {}),
      expiresAt,
    };
  } catch {
    throw new AppError(401, 'INVALID_ACCESS_TOKEN', 'Authentication token is invalid or expired');
  }
};

export const issueMediaSession = async (identity: AuthIdentity): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);
  const expiration = Math.min(identity.expiresAt, now + env.MEDIA_SESSION_TTL_SECONDS);
  return new SignJWT({ scope: 'asset:read' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(identity.userId)
    .setIssuer('ai-factory-backend')
    .setAudience('ai-factory-media')
    .setIssuedAt(now)
    .setExpirationTime(expiration)
    .sign(mediaKey);
};

export const verifyMediaSession = async (token: string): Promise<AuthIdentity> => {
  try {
    const result = await jwtVerify(token, mediaKey, {
      issuer: 'ai-factory-backend',
      audience: 'ai-factory-media',
      algorithms: ['HS256'],
    });
    if (!result.payload.sub || result.payload.scope !== 'asset:read' || !result.payload.exp) {
      throw new Error('Invalid media claims');
    }
    return { userId: result.payload.sub, expiresAt: result.payload.exp };
  } catch {
    throw new AppError(401, 'INVALID_MEDIA_SESSION', 'Media session is invalid or expired');
  }
};
