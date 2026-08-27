import { createClient } from '@supabase/supabase-js';
import { env } from '../config/env.js';
import { AppError } from '../shared/errors.js';

export const supabaseAdmin = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

export const uploadPrivateObject = async (
  objectPath: string,
  body: Buffer,
  contentType: string,
): Promise<void> => {
  const { error } = await supabaseAdmin.storage.from(env.ASSET_BUCKET).upload(objectPath, body, {
    contentType,
    upsert: false,
    cacheControl: '31536000',
  });
  if (error) {
    throw new AppError(502, 'STORAGE_UPLOAD_FAILED', 'Could not persist generated asset');
  }
};

export const downloadPrivateObject = async (objectPath: string): Promise<Buffer> => {
  const { data, error } = await supabaseAdmin.storage.from(env.ASSET_BUCKET).download(objectPath);
  if (error || !data) {
    throw new AppError(404, 'ASSET_OBJECT_NOT_FOUND', 'Asset content is unavailable');
  }
  return Buffer.from(await data.arrayBuffer());
};

export const removePrivateObjects = async (objectPaths: string[]): Promise<void> => {
  if (objectPaths.length === 0) return;
  await supabaseAdmin.storage.from(env.ASSET_BUCKET).remove(objectPaths);
};

export const fetchPrivateObject = async (objectPath: string, range?: string): Promise<Response> => {
  const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
  const headers: Record<string, string> = {
    apikey: env.SUPABASE_SECRET_KEY,
    authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
  };
  if (range) headers.range = range;
  return fetch(
    `${env.SUPABASE_URL}/storage/v1/object/authenticated/${env.ASSET_BUCKET}/${encodedPath}`,
    { headers, signal: AbortSignal.timeout(env.STORAGE_REQUEST_TIMEOUT_MS) },
  );
};
