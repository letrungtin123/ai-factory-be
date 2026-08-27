import type { NextFunction, Request, Response } from 'express';
import type { AuthIdentity } from '../../auth/tokens.js';
import { verifyMediaSession, verifySupabaseAccessToken } from '../../auth/tokens.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

export const getAuthIdentity = (request: Request): AuthIdentity => {
  if (!request.auth) {
    throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required');
  }
  return request.auth;
};

export const requireAccessToken = async (
  request: Request,
  _response: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const accessToken = request.cookies?.[env.AUTH_ACCESS_COOKIE] as string | undefined;
    if (!accessToken) {
      throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'An authenticated session is required');
    }
    request.auth = await verifySupabaseAccessToken(accessToken);
    next();
  } catch (error) {
    next(error);
  }
};

export const requireMediaSession = async (
  request: Request,
  _response: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const mediaSession = request.cookies?.ai_factory_media as string | undefined;
    if (!mediaSession) {
      throw new AppError(401, 'MEDIA_SESSION_REQUIRED', 'A media session is required');
    }
    request.auth = await verifyMediaSession(mediaSession);
    next();
  } catch (error) {
    next(error);
  }
};
