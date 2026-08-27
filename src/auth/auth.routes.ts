import type { Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getAuthIdentity, requireAccessToken } from '../http/middleware/auth.js';
import {
  refreshSupabaseSession,
  type SupabaseAuthSession,
  signInWithPassword,
  signOutSupabaseSession,
} from './supabase-auth.js';
import { issueMediaSession, verifySupabaseAccessToken } from './tokens.js';

const router = Router();
const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(512),
});

type PublicAuthUser = {
  id: string;
  email: string;
  displayName: string;
};

const displayNameFor = (email: string): string => email.split('@')[0] || 'User';

const authEmailFor = (identifier: string): string =>
  identifier.includes('@') ? identifier : `${identifier}@${env.AUTH_USERNAME_DOMAIN}`;

const setCookieOptions = (path: string, maxAge: number) => ({
  httpOnly: true,
  secure: env.COOKIE_SECURE,
  sameSite: env.COOKIE_SAME_SITE,
  path,
  maxAge,
});

const clearCookieOptions = (path: string) => ({
  httpOnly: true,
  secure: env.COOKIE_SECURE,
  sameSite: env.COOKIE_SAME_SITE,
  path,
});

const publicUser = (
  user: { id: string; email?: string },
  fallbackEmail?: string,
): PublicAuthUser => {
  const email = user.email ?? fallbackEmail ?? '';
  return { id: user.id, email, displayName: displayNameFor(email) };
};

const setMediaSessionCookie = async (response: Response, accessToken: string): Promise<void> => {
  const identity = await verifySupabaseAccessToken(accessToken);
  const token = await issueMediaSession(identity);
  response.cookie(
    'ai_factory_media',
    token,
    setCookieOptions('/api/v1/assets', env.MEDIA_SESSION_TTL_SECONDS * 1_000),
  );
};

const setAuthCookies = async (response: Response, session: SupabaseAuthSession): Promise<void> => {
  response.cookie(
    env.AUTH_ACCESS_COOKIE,
    session.accessToken,
    setCookieOptions('/api/v1', Math.max(1, session.expiresIn) * 1_000),
  );
  response.cookie(
    env.AUTH_REFRESH_COOKIE,
    session.refreshToken,
    setCookieOptions('/api/v1/auth', env.AUTH_REFRESH_TTL_SECONDS * 1_000),
  );
  await setMediaSessionCookie(response, session.accessToken);
};

const clearAuthCookies = (response: Response): void => {
  response.clearCookie(env.AUTH_ACCESS_COOKIE, clearCookieOptions('/api/v1'));
  response.clearCookie(env.AUTH_REFRESH_COOKIE, clearCookieOptions('/api/v1/auth'));
  response.clearCookie('ai_factory_media', clearCookieOptions('/api/v1/assets'));
};

const refreshFromCookie = async (request: Request, response: Response): Promise<PublicAuthUser> => {
  const refreshToken = request.cookies?.[env.AUTH_REFRESH_COOKIE] as string | undefined;
  if (!refreshToken) throw new Error('No refresh cookie');
  const session = await refreshSupabaseSession(refreshToken);
  await setAuthCookies(response, session);
  return publicUser(session.user);
};

router.post('/login', async (request, response) => {
  const body = loginSchema.parse(request.body);
  const email = authEmailFor(body.identifier);
  const session = await signInWithPassword(email, body.password);
  await setAuthCookies(response, session);
  response.json(publicUser(session.user, email));
});

router.post('/refresh', async (request, response) => {
  try {
    response.json({ user: await refreshFromCookie(request, response) });
  } catch {
    clearAuthCookies(response);
    response.status(401).type('application/problem+json').json({
      type: 'https://ai-factory.local/problems/authentication-required',
      title: 'AUTHENTICATION_REQUIRED',
      status: 401,
      detail: 'Phiên đăng nhập đã hết hạn',
    });
  }
});

router.get('/session', async (request, response) => {
  const accessToken = request.cookies?.[env.AUTH_ACCESS_COOKIE] as string | undefined;
  if (accessToken) {
    try {
      const identity = await verifySupabaseAccessToken(accessToken);
      await setMediaSessionCookie(response, accessToken);
      response.json({
        user: publicUser({
          id: identity.userId,
          ...(identity.email ? { email: identity.email } : {}),
        }),
      });
      return;
    } catch {
      // The refresh cookie is the recovery path for an expired access cookie.
    }
  }

  try {
    response.json({ user: await refreshFromCookie(request, response) });
  } catch {
    clearAuthCookies(response);
    response.status(401).type('application/problem+json').json({
      type: 'https://ai-factory.local/problems/authentication-required',
      title: 'AUTHENTICATION_REQUIRED',
      status: 401,
      detail: 'Phiên đăng nhập đã hết hạn',
    });
  }
});

router.post('/logout', async (request, response) => {
  const accessToken = request.cookies?.[env.AUTH_ACCESS_COOKIE] as string | undefined;
  if (accessToken) await signOutSupabaseSession(accessToken);
  clearAuthCookies(response);
  response.status(204).end();
});

router.post('/media-session', requireAccessToken, async (request, response) => {
  const token = await issueMediaSession(getAuthIdentity(request));
  response.cookie(
    'ai_factory_media',
    token,
    setCookieOptions('/api/v1/assets', env.MEDIA_SESSION_TTL_SECONDS * 1_000),
  );
  response.status(204).end();
});

router.delete('/media-session', (_request, response) => {
  response.clearCookie('ai_factory_media', clearCookieOptions('/api/v1/assets'));
  response.status(204).end();
});

export const authRouter = router;
