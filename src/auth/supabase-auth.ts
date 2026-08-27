import { env } from '../config/env.js';
import { AppError } from '../shared/errors.js';

export interface SupabaseAuthUser {
  id: string;
  email?: string;
  userMetadata?: Record<string, unknown>;
}

export interface SupabaseAuthSession {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: SupabaseAuthUser;
}

const toSession = (session: {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: { id: string; email?: string; user_metadata?: Record<string, unknown> };
}): SupabaseAuthSession => ({
  accessToken: session.access_token,
  refreshToken: session.refresh_token,
  expiresIn: session.expires_in,
  user: {
    id: session.user.id,
    ...(session.user.email ? { email: session.user.email } : {}),
    ...(session.user.user_metadata ? { userMetadata: session.user.user_metadata } : {}),
  },
});

const authRequest = async <ResponseBody>(path: string, body: Record<string, string>) => {
  let response: Response;
  try {
    response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1${path}`, {
      method: 'POST',
      headers: {
        apikey: env.SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new AppError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Authentication service is unavailable');
  }
  const payload = (await response.json().catch(() => null)) as ResponseBody | null;
  return { response, payload };
};

export const signInWithPassword = async (
  email: string,
  password: string,
): Promise<SupabaseAuthSession> => {
  const { response, payload } = await authRequest<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    user?: { id: string; email?: string; user_metadata?: Record<string, unknown> };
  }>('/token?grant_type=password', { email, password });
  if (
    !response.ok ||
    !payload?.access_token ||
    !payload.refresh_token ||
    !payload.expires_in ||
    !payload.user
  ) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không chính xác');
  }
  return toSession({
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    expires_in: payload.expires_in,
    user: payload.user,
  });
};

export const refreshSupabaseSession = async (
  refreshToken: string,
): Promise<SupabaseAuthSession> => {
  const { response, payload } = await authRequest<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    user?: { id: string; email?: string; user_metadata?: Record<string, unknown> };
  }>('/token?grant_type=refresh_token', { refresh_token: refreshToken });
  if (
    !response.ok ||
    !payload?.access_token ||
    !payload.refresh_token ||
    !payload.expires_in ||
    !payload.user
  ) {
    throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'Phiên đăng nhập đã hết hạn');
  }
  return toSession({
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    expires_in: payload.expires_in,
    user: payload.user,
  });
};

export const signOutSupabaseSession = async (accessToken: string): Promise<void> => {
  await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/logout`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
};
