import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  getAuthIdentity,
  requireAccessToken,
  requireMediaSession,
} from '../../http/middleware/auth.js';
import { fetchPrivateObject } from '../../infra/supabase.js';
import { AppError } from '../../shared/errors.js';
import { decodeSignedCursor } from '../../shared/pagination/signed-cursor.js';
import { getAssetObjectForUser, listAssetsForUser } from '../content/content.repository.js';

const router = Router();

const assetCursorSchema = z.object({
  version: z.literal(1),
  resource: z.literal('assets'),
  userId: z.string().uuid(),
  createdAt: z.iso.datetime(),
  id: z.string().uuid(),
  name: z.string().max(255),
  kind: z.string().max(64),
  projectId: z.string().uuid().nullable(),
  search: z.string().max(120).nullable(),
  mediaTypes: z
    .string()
    .regex(/^(image|video|audio)(,(image|video|audio)){0,2}$/)
    .nullable(),
  sort: z.enum(['createdAt', 'name', 'kind']),
  order: z.enum(['asc', 'desc']),
});

router.get('/', requireAccessToken, async (request, response) => {
  const query = z
    .object({
      kind: z
        .enum(['main_character', 'storyboard', 'raw_video', 'voiceover_audio', 'final_video'])
        .optional(),
      projectId: z.string().uuid().optional(),
      q: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
        z.string().trim().min(2).max(120).optional(),
      ),
      mediaTypes: z
        .string()
        .regex(/^(image|video|audio)(,(image|video|audio)){0,2}$/)
        .optional(),
      sort: z.enum(['createdAt', 'name', 'kind']).default('createdAt'),
      order: z.enum(['asc', 'desc']).default('desc'),
      cursor: z.string().max(1024).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(30),
    })
    .parse(request.query);
  const userId = getAuthIdentity(request).userId;
  const cursor = query.cursor
    ? decodeSignedCursor(
        query.cursor,
        assetCursorSchema,
        env.CURSOR_SIGNING_SECRET,
        'INVALID_ASSET_CURSOR',
      )
    : undefined;
  const search = query.q?.toLowerCase() ?? null;
  const mediaTypes = query.mediaTypes
    ? (query.mediaTypes.split(',') as Array<'image' | 'video' | 'audio'>)
    : undefined;
  if (
    cursor &&
    (cursor.userId !== userId ||
      cursor.projectId !== (query.projectId ?? null) ||
      cursor.kind !== (query.kind ?? null) ||
      cursor.search !== search ||
      cursor.mediaTypes !== (query.mediaTypes ?? null) ||
      cursor.sort !== query.sort ||
      cursor.order !== query.order)
  ) {
    throw new AppError(422, 'INVALID_ASSET_CURSOR', 'Asset cursor does not match this query');
  }
  response.setHeader('Cache-Control', 'private, no-store');
  response.json(
    await listAssetsForUser({
      userId,
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(search ? { search } : {}),
      ...(mediaTypes ? { mediaTypes } : {}),
      sort: query.sort,
      order: query.order,
      ...(cursor
        ? {
            before: {
              createdAt: new Date(cursor.createdAt),
              id: cursor.id,
              name: cursor.name,
              kind: cursor.kind,
            },
          }
        : {}),
      limit: query.limit,
    }),
  );
});

const streamAsset = async (request: Request, response: Response) => {
  const assetId = z.string().uuid().parse(request.params.assetId);
  const asset = await getAssetObjectForUser(assetId, getAuthIdentity(request).userId);
  const upstream = await fetchPrivateObject(asset.objectPath, request.header('range'));
  if (!upstream.ok && upstream.status !== 206) {
    throw new AppError(502, 'ASSET_STREAM_FAILED', 'Storage could not stream this asset');
  }
  response.status(upstream.status);
  response.setHeader('Content-Type', asset.mimeType);
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Cache-Control', 'private, max-age=300');
  for (const header of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const value = upstream.headers.get(header);
    if (value) response.setHeader(header, value);
  }
  if (request.method === 'HEAD' || !upstream.body) {
    response.end();
    return;
  }
  await pipeline(Readable.fromWeb(upstream.body), response);
};

router.get('/:assetId/content', requireMediaSession, streamAsset);
router.head('/:assetId/content', requireMediaSession, streamAsset);

router.get('/:assetId/download', requireMediaSession, async (request, response) => {
  const assetId = z.string().uuid().parse(request.params.assetId);
  const asset = await getAssetObjectForUser(assetId, getAuthIdentity(request).userId);
  const upstream = await fetchPrivateObject(asset.objectPath);
  if (!upstream.ok || !upstream.body) {
    throw new AppError(502, 'ASSET_DOWNLOAD_FAILED', 'Storage could not download this asset');
  }
  const safeName = (
    asset.originalName ?? `${assetId}.${asset.mimeType.split('/')[1] ?? 'bin'}`
  ).replace(/[^a-zA-Z0-9._-]/g, '_');
  response.setHeader('Content-Type', asset.mimeType);
  response.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  await pipeline(Readable.fromWeb(upstream.body), response);
});

export const assetRouter = router;
