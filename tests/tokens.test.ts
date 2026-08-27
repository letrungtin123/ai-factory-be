import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  issueMediaSession,
  verifyMediaSession,
  verifySupabaseAccessToken,
} from '../src/auth/tokens.js';

describe('authentication tokens', () => {
  it('verifies local Supabase HS256 access tokens', async () => {
    const now = Math.floor(Date.now() / 1_000);
    const issuer = 'http://127.0.0.1:57321/auth/v1';
    const secret = 'test-supabase-jwt-secret-that-is-long-enough';
    const token = await new SignJWT({ email: 'user@example.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('5be84554-6afd-43f0-b1f8-0b932dad52dc')
      .setIssuer(issuer)
      .setAudience('authenticated')
      .setIssuedAt(now)
      .setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode(secret));

    await expect(verifySupabaseAccessToken(token)).resolves.toMatchObject({
      userId: '5be84554-6afd-43f0-b1f8-0b932dad52dc',
      email: 'user@example.com',
    });
  });

  it('round-trips the short-lived media session', async () => {
    const mediaToken = await issueMediaSession({
      userId: '5be84554-6afd-43f0-b1f8-0b932dad52dc',
      expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
    });

    await expect(verifyMediaSession(mediaToken)).resolves.toMatchObject({
      userId: '5be84554-6afd-43f0-b1f8-0b932dad52dc',
    });
  });
});
