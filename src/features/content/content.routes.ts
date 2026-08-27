import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getAuthIdentity, requireAccessToken } from '../../http/middleware/auth.js';
import { removePrivateObjects, uploadPrivateObject } from '../../infra/supabase.js';
import { AppError } from '../../shared/errors.js';
import { decodeSignedCursor } from '../../shared/pagination/signed-cursor.js';
import {
  createContentProject,
  enqueueSceneVideo,
  enqueueStoryboardRegeneration,
  getJobForUser,
  getProjectForUser,
  listContentProjectsForUser,
  retrySceneFinalization,
  updateSceneEditableFields,
} from './content.repository.js';
import type { StoredAssetInput } from './content.types.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.UPLOAD_MAX_BYTES, files: 1, fields: 4 },
  fileFilter: (_request, file, callback) => {
    callback(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype));
  },
});

const idempotencyKey = (header: string | undefined): string => {
  const parsed = z.string().min(8).max(200).safeParse(header);
  if (!parsed.success) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'A valid Idempotency-Key header is required',
    );
  }
  return parsed.data;
};

router.use(requireAccessToken);

const projectCursorSchema = z.object({
  version: z.literal(1),
  resource: z.literal('content-projects'),
  userId: z.string().uuid(),
  search: z.string().nullable(),
  createdAt: z.iso.datetime(),
  id: z.string().uuid(),
});

router.get('/content-projects', async (request, response) => {
  const query = z
    .object({
      q: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
        z.string().trim().min(2).max(120).optional(),
      ),
      cursor: z.string().max(1024).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(24),
    })
    .parse(request.query);
  const userId = getAuthIdentity(request).userId;
  const cursor = query.cursor
    ? decodeSignedCursor(
        query.cursor,
        projectCursorSchema,
        env.CURSOR_SIGNING_SECRET,
        'INVALID_PROJECT_CURSOR',
      )
    : undefined;
  const search = query.q?.toLowerCase();
  if (cursor && (cursor.userId !== userId || cursor.search !== (search ?? null))) {
    throw new AppError(422, 'INVALID_PROJECT_CURSOR', 'Project cursor does not match this search');
  }
  response.setHeader('Cache-Control', 'private, no-store');
  response.json(
    await listContentProjectsForUser({
      userId,
      ...(search ? { search } : {}),
      ...(cursor ? { before: { createdAt: new Date(cursor.createdAt), id: cursor.id } } : {}),
      limit: query.limit,
    }),
  );
});

router.post('/content-projects', upload.single('mainCharacter'), async (request, response) => {
  if (!request.file) {
    throw new AppError(422, 'MAIN_CHARACTER_REQUIRED', 'A main character image is required');
  }
  const body = z
    .object({
      lessonContent: z.string().trim().min(20).max(50_000),
      aspectRatio: z.enum(['16:9', '9:16']),
    })
    .parse(request.body);
  const image = sharp(request.file.buffer, {
    failOn: 'error',
    limitInputPixels: 40_000_000,
  }).rotate();
  const metadata = await image.metadata();
  if (!metadata.width || !metadata.height) {
    throw new AppError(422, 'INVALID_CHARACTER_IMAGE', 'Character image could not be decoded');
  }
  const normalized = await image
    .resize({ width: 2_048, height: 2_048, fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 8 })
    .toBuffer();
  const normalizedMetadata = await sharp(normalized).metadata();
  const identity = getAuthIdentity(request);
  const userId = identity.userId;
  const projectId = randomUUID();
  const assetId = randomUUID();
  const objectPath = `${userId}/${projectId}/project/main_character/${assetId}.png`;
  await uploadPrivateObject(objectPath, normalized, 'image/png');
  const asset: StoredAssetInput = {
    id: assetId,
    userId,
    projectId,
    kind: 'main_character',
    originalName: request.file.originalname.slice(0, 255),
    mimeType: 'image/png',
    byteSize: normalized.length,
    width: normalizedMetadata.width ?? metadata.width,
    height: normalizedMetadata.height ?? metadata.height,
    objectPath,
  };
  try {
    const created = await createContentProject({
      projectId,
      userId,
      ...(identity.email ? { email: identity.email } : {}),
      lessonContent: body.lessonContent,
      aspectRatio: body.aspectRatio,
      mainCharacterAsset: asset,
      idempotencyKey: idempotencyKey(request.header('idempotency-key')),
    });
    if (!created.created) await removePrivateObjects([objectPath]);
    response.status(202).json({ projectId: created.projectId, jobId: created.jobId });
  } catch (error) {
    await removePrivateObjects([objectPath]);
    throw error;
  }
});

router.get('/content-projects/:projectId', async (request, response) => {
  const projectId = z.string().uuid().parse(request.params.projectId);
  response.json(await getProjectForUser(projectId, getAuthIdentity(request).userId));
});

router.patch('/scenes/:sceneId', async (request, response) => {
  const sceneId = z.string().uuid().parse(request.params.sceneId);
  const body = z
    .object({
      version: z.number().int().positive(),
      voiceoverText: z.string().trim().min(20).max(1_000).optional(),
      storyboardPrompt: z.string().trim().min(50).max(8_000).optional(),
      videoPrompt: z.string().trim().min(50).max(8_000).optional(),
    })
    .refine((value) => Object.keys(value).length > 1, 'At least one editable field is required')
    .parse(request.body);
  await updateSceneEditableFields({
    sceneId,
    userId: getAuthIdentity(request).userId,
    version: body.version,
    ...(body.voiceoverText ? { voiceoverText: body.voiceoverText } : {}),
    ...(body.storyboardPrompt ? { storyboardPrompt: body.storyboardPrompt } : {}),
    ...(body.videoPrompt ? { videoPrompt: body.videoPrompt } : {}),
  });
  response.status(204).end();
});

router.post('/scenes/:sceneId/storyboard-regenerations', async (request, response) => {
  const sceneId = z.string().uuid().parse(request.params.sceneId);
  const body = z
    .object({
      guidance: z.string().trim().max(2_000).optional(),
      storyboardPrompt: z.string().trim().min(50).max(8_000).optional(),
      version: z.number().int().positive().optional(),
    })
    .refine((value) => !value.storyboardPrompt || value.version !== undefined, {
      message: 'version is required when storyboardPrompt is provided',
      path: ['version'],
    })
    .parse(request.body);
  const result = await enqueueStoryboardRegeneration({
    sceneId,
    userId: getAuthIdentity(request).userId,
    ...(body.guidance ? { guidance: body.guidance } : {}),
    ...(body.storyboardPrompt ? { storyboardPrompt: body.storyboardPrompt } : {}),
    ...(body.version ? { version: body.version } : {}),
    idempotencyKey: idempotencyKey(request.header('idempotency-key')),
  });
  response.status(202).json(result);
});

router.post('/scenes/:sceneId/video-generations', async (request, response) => {
  const sceneId = z.string().uuid().parse(request.params.sceneId);
  const body = z
    .object({ prompt: z.string().trim().min(50).max(8_000).optional() })
    .parse(request.body);
  const result = await enqueueSceneVideo({
    sceneId,
    userId: getAuthIdentity(request).userId,
    ...(body.prompt ? { requestedPrompt: body.prompt } : {}),
    idempotencyKey: idempotencyKey(request.header('idempotency-key')),
  });
  response.status(202).json(result);
});

router.post('/scenes/:sceneId/finalization-retries', async (request, response) => {
  const sceneId = z.string().uuid().parse(request.params.sceneId);
  const result = await retrySceneFinalization({
    sceneId,
    userId: getAuthIdentity(request).userId,
    idempotencyKey: idempotencyKey(request.header('idempotency-key')),
  });
  response.status(202).json(result);
});

router.get('/jobs/:jobId', async (request, response) => {
  const jobId = z.string().uuid().parse(request.params.jobId);
  response.json(await getJobForUser(jobId, getAuthIdentity(request).userId));
});

export const contentRouter = router;
