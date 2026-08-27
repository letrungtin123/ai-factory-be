import type { PoolClient } from 'pg';
import { env } from '../../config/env.js';
import { query, withTransaction } from '../../infra/database.js';
import type { ProjectPlan, StoryboardReview } from '../../providers/ai/provider.types.js';
import { AppError, invariant } from '../../shared/errors.js';
import { encodeSignedCursor } from '../../shared/pagination/signed-cursor.js';
import type {
  GenerationJob,
  JobType,
  ProjectContext,
  SceneContext,
  StoredAssetInput,
} from './content.types.js';

interface JobRow {
  id: string;
  user_id: string;
  project_id: string;
  scene_id: string | null;
  job_type: JobType;
  status: 'queued' | 'running';
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

const mapJob = (row: JobRow): GenerationJob => ({
  id: row.id,
  userId: row.user_id,
  projectId: row.project_id,
  sceneId: row.scene_id,
  jobType: row.job_type,
  status: row.status,
  payload: row.payload,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
});

const requireRow = <Row>(row: Row | undefined, operation: string): Row => {
  if (!row) {
    throw new AppError(500, 'DATABASE_RESULT_MISSING', `Database returned no row for ${operation}`);
  }
  return row;
};

const insertAsset = async (client: PoolClient, asset: StoredAssetInput): Promise<void> => {
  await client.query(
    `INSERT INTO public.assets
      (id, user_id, project_id, scene_id, kind, version, original_name, mime_type, byte_size,
       width, height, duration_seconds)
     VALUES ($1, $2, $3, $4, $5,
       COALESCE((SELECT MAX(version) + 1 FROM public.assets
                 WHERE project_id = $3 AND scene_id IS NOT DISTINCT FROM $4 AND kind = $5), 1),
       $6, $7, $8, $9, $10, $11)`,
    [
      asset.id,
      asset.userId,
      asset.projectId,
      asset.sceneId ?? null,
      asset.kind,
      asset.originalName ?? null,
      asset.mimeType,
      asset.byteSize,
      asset.width ?? null,
      asset.height ?? null,
      asset.durationSeconds ?? null,
    ],
  );
  await client.query(
    `INSERT INTO app_private.asset_objects
      (asset_id, bucket_id, object_path, storage_provider, provider_reference)
     VALUES ($1, $2, $3, 'supabase', $4)`,
    [asset.id, env.ASSET_BUCKET, asset.objectPath, asset.providerReference ?? null],
  );
};

const enqueue = async (
  client: PoolClient,
  input: {
    userId: string;
    projectId: string;
    sceneId?: string;
    jobType: JobType;
    payload?: Record<string, unknown>;
    idempotencyKey: string;
    priority?: number;
  },
): Promise<string> => {
  const result = await client.query<{ id: string }>(
    `INSERT INTO app_private.generation_jobs
      (user_id, project_id, scene_id, job_type, payload, idempotency_key, priority, max_attempts)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL
     DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
     RETURNING id`,
    [
      input.userId,
      input.projectId,
      input.sceneId ?? null,
      input.jobType,
      JSON.stringify(input.payload ?? {}),
      input.idempotencyKey,
      input.priority ?? 0,
      env.JOB_MAX_ATTEMPTS,
    ],
  );
  return requireRow(result.rows[0], 'job enqueue').id;
};

const findIdempotentJob = async (
  client: PoolClient,
  userId: string,
  idempotencyKey: string,
): Promise<{ id: string; projectId: string } | null> => {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `${userId}:${idempotencyKey}`,
  ]);
  const existing = await client.query<{ id: string; project_id: string }>(
    `SELECT id, project_id FROM app_private.generation_jobs
     WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, idempotencyKey],
  );
  return existing.rows[0]
    ? { id: existing.rows[0].id, projectId: existing.rows[0].project_id }
    : null;
};

const markProjectReadyIfPrepared = async (client: PoolClient, projectId: string): Promise<void> => {
  await client.query(
    `UPDATE public.content_projects project
     SET status = 'ready_for_video', error_message = NULL
     WHERE project.id = $1
       AND project.status IN ('planning', 'storyboard_generating', 'ready_for_video')
       AND 6 = (
         SELECT count(*) FROM public.content_scenes scene
         WHERE scene.project_id = project.id
           AND scene.storyboard_locked
           AND scene.current_tts_asset_id IS NOT NULL
       )`,
    [projectId],
  );
};

const enqueueFinalizationIfReady = async (
  client: PoolClient,
  input: { sceneId: string; userId: string; projectId: string },
): Promise<boolean> => {
  const scene = await client.query<{
    current_raw_video_asset_id: string | null;
    current_tts_asset_id: string | null;
  }>(
    `SELECT current_raw_video_asset_id, current_tts_asset_id
     FROM public.content_scenes WHERE id = $1 FOR UPDATE`,
    [input.sceneId],
  );
  invariant(scene.rowCount === 1, 404, 'SCENE_NOT_FOUND', 'Scene was not found');
  const sceneRow = requireRow(scene.rows[0], 'scene finalization lookup');
  const rawVideoAssetId = sceneRow.current_raw_video_asset_id;
  const ttsAssetId = sceneRow.current_tts_asset_id;
  if (!rawVideoAssetId || !ttsAssetId) return false;

  await client.query(`UPDATE public.content_scenes SET status = 'postprocessing' WHERE id = $1`, [
    input.sceneId,
  ]);
  await enqueue(client, {
    userId: input.userId,
    projectId: input.projectId,
    sceneId: input.sceneId,
    jobType: 'finalize_video',
    idempotencyKey: `scene:${input.sceneId}:finalize:${rawVideoAssetId}:${ttsAssetId}`,
    priority: 30,
  });
  return true;
};

export const createContentProject = async (input: {
  projectId: string;
  userId: string;
  email?: string;
  lessonContent: string;
  aspectRatio: '16:9' | '9:16';
  mainCharacterAsset: StoredAssetInput;
  idempotencyKey: string;
}): Promise<{ projectId: string; jobId: string; created: boolean }> =>
  withTransaction(async (client) => {
    const existing = await findIdempotentJob(client, input.userId, input.idempotencyKey);
    if (existing) {
      return {
        projectId: existing.projectId,
        jobId: existing.id,
        created: false,
      };
    }
    await client.query(
      `INSERT INTO public.profiles (id, email, display_name)
       VALUES ($1, $2, COALESCE(NULLIF(split_part($2, '@', 1), ''), 'User'))
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`,
      [input.userId, input.email ?? null],
    );
    await client.query(
      `INSERT INTO public.content_projects
        (id, user_id, lesson_content, aspect_ratio, status, prompt_version)
       VALUES ($1, $2, $3, $4, 'planning', $5)`,
      [
        input.projectId,
        input.userId,
        input.lessonContent,
        input.aspectRatio,
        env.CONTENT_PROMPT_VERSION,
      ],
    );
    await insertAsset(client, input.mainCharacterAsset);
    await client.query(
      'UPDATE public.content_projects SET main_character_asset_id = $1 WHERE id = $2',
      [input.mainCharacterAsset.id, input.projectId],
    );
    const jobId = await enqueue(client, {
      userId: input.userId,
      projectId: input.projectId,
      jobType: 'plan_project',
      idempotencyKey: input.idempotencyKey,
      priority: 100,
    });
    return { projectId: input.projectId, jobId, created: true };
  });

export const getProjectForUser = async (projectId: string, userId: string): Promise<unknown> => {
  const project = await query<{
    id: string;
    title: string | null;
    summary: string | null;
    learning_objective: string | null;
    lesson_content: string;
    aspect_ratio: '16:9' | '9:16';
    status: string;
    error_message: string | null;
    main_character_asset_id: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, title, summary, learning_objective, lesson_content, aspect_ratio, status, error_message,
            main_character_asset_id, created_at, updated_at
     FROM public.content_projects WHERE id = $1 AND user_id = $2`,
    [projectId, userId],
  );
  invariant(project.rowCount === 1, 404, 'PROJECT_NOT_FOUND', 'Project was not found');
  const scenes = await query<{
    id: string;
    scene_number: number;
    title: string;
    summary: string;
    voiceover_text: string;
    estimated_voiceover_seconds: number;
    timeline: unknown;
    storyboard_prompt: string;
    video_prompt: string | null;
    status: string;
    storyboard_locked: boolean;
    current_storyboard_asset_id: string | null;
    current_raw_video_asset_id: string | null;
    current_tts_asset_id: string | null;
    current_final_video_asset_id: string | null;
    version: number;
    updated_at: Date;
  }>(
    `SELECT id, scene_number, title, summary, voiceover_text, estimated_voiceover_seconds,
            timeline, storyboard_prompt, video_prompt, status, storyboard_locked,
            current_storyboard_asset_id, current_raw_video_asset_id, current_tts_asset_id,
            current_final_video_asset_id, version, updated_at
     FROM public.content_scenes WHERE project_id = $1 AND user_id = $2 ORDER BY scene_number`,
    [projectId, userId],
  );
  const row = requireRow(project.rows[0], 'project lookup');
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    learningObjective: row.learning_objective,
    lessonContent: row.lesson_content,
    aspectRatio: row.aspect_ratio,
    status: row.status,
    errorMessage: row.error_message,
    mainCharacterAssetId: row.main_character_asset_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    scenes: scenes.rows.map((scene) => ({
      id: scene.id,
      sceneNumber: scene.scene_number,
      title: scene.title,
      summary: scene.summary,
      voiceoverText: scene.voiceover_text,
      estimatedVoiceoverSeconds: Number(scene.estimated_voiceover_seconds),
      timeline: scene.timeline,
      storyboardPrompt: scene.storyboard_prompt,
      videoPrompt: scene.video_prompt,
      status: scene.status,
      storyboardLocked: scene.storyboard_locked,
      storyboardAssetId: scene.current_storyboard_asset_id,
      rawVideoAssetId: scene.current_raw_video_asset_id,
      voiceoverAssetId: scene.current_tts_asset_id,
      finalVideoAssetId: scene.current_final_video_asset_id,
      version: scene.version,
      updatedAt: scene.updated_at,
    })),
  };
};

export const listContentProjectsForUser = async (input: {
  userId: string;
  search?: string;
  before?: { createdAt: Date; id: string };
  limit: number;
}): Promise<{ items: unknown[]; nextCursor: string | null }> => {
  const conditions = ['user_id = $1'];
  const values: unknown[] = [input.userId];

  if (input.search) {
    values.push(input.search.toLowerCase());
    conditions.push(
      `lower(coalesce(title, '') || ' ' || coalesce(summary, '')) LIKE '%' || $${values.length} || '%'`,
    );
  }
  if (input.before) {
    values.push(input.before.createdAt, input.before.id);
    const createdAtParameter = values.length - 1;
    const idParameter = values.length;
    conditions.push(
      `(created_at, id) < ($${createdAtParameter}::timestamptz, $${idParameter}::uuid)`,
    );
  }

  const limitParameter = values.length + 1;
  values.push(input.limit + 1);
  const projects = await query<{
    id: string;
    title: string | null;
    summary: string | null;
    status: string;
    aspect_ratio: '16:9' | '9:16';
    main_character_asset_id: string | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, title, summary, status, aspect_ratio, main_character_asset_id, created_at, updated_at
     FROM public.content_projects
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at DESC, id DESC
     LIMIT $${limitParameter}`,
    values,
  );

  const hasMore = projects.rows.length > input.limit;
  const rows = projects.rows.slice(0, input.limit);
  if (rows.length === 0) return { items: [], nextCursor: null };

  const projectIds = rows.map((row) => row.id);
  const [scenes, assets] = await Promise.all([
    query<{
      project_id: string;
      scene_count: number;
      completed_scene_count: number;
    }>(
      `SELECT project_id,
              count(*)::int AS scene_count,
              count(*) FILTER (
                WHERE current_final_video_asset_id IS NOT NULL OR status = 'video_completed'
              )::int AS completed_scene_count
       FROM public.content_scenes
       WHERE user_id = $1 AND project_id = ANY($2::uuid[])
       GROUP BY project_id`,
      [input.userId, projectIds],
    ),
    query<{
      project_id: string;
      asset_count: number;
      image_asset_count: number;
      video_asset_count: number;
    }>(
      `SELECT project_id,
              count(*)::int AS asset_count,
              count(*) FILTER (WHERE mime_type LIKE 'image/%')::int AS image_asset_count,
              count(*) FILTER (WHERE mime_type LIKE 'video/%')::int AS video_asset_count
       FROM public.assets
       WHERE user_id = $1 AND project_id = ANY($2::uuid[])
       GROUP BY project_id`,
      [input.userId, projectIds],
    ),
  ]);
  const sceneCounts = new Map(scenes.rows.map((row) => [row.project_id, row]));
  const assetCounts = new Map(assets.rows.map((row) => [row.project_id, row]));
  const lastRow = rows.at(-1);

  return {
    items: rows.map((row) => {
      const sceneCount = sceneCounts.get(row.id);
      const assetCount = assetCounts.get(row.id);
      return {
        id: row.id,
        title: row.title,
        summary: row.summary,
        status: row.status,
        aspectRatio: row.aspect_ratio,
        mainCharacterAssetId: row.main_character_asset_id,
        sceneCount: sceneCount?.scene_count ?? 0,
        completedSceneCount: sceneCount?.completed_scene_count ?? 0,
        assetCount: assetCount?.asset_count ?? 0,
        imageAssetCount: assetCount?.image_asset_count ?? 0,
        videoAssetCount: assetCount?.video_asset_count ?? 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }),
    nextCursor:
      hasMore && lastRow
        ? encodeSignedCursor(
            {
              version: 1,
              resource: 'content-projects',
              userId: input.userId,
              search: input.search?.toLowerCase() ?? null,
              createdAt: lastRow.created_at.toISOString(),
              id: lastRow.id,
            },
            env.CURSOR_SIGNING_SECRET,
          )
        : null,
  };
};

export const listAssetsForUser = async (input: {
  userId: string;
  kind?: 'main_character' | 'storyboard' | 'raw_video' | 'voiceover_audio' | 'final_video';
  projectId?: string;
  search?: string;
  mediaTypes?: Array<'image' | 'video' | 'audio'>;
  sort: 'createdAt' | 'name' | 'kind';
  order: 'asc' | 'desc';
  before?: {
    createdAt: Date;
    id: string;
    name: string;
    kind: string;
  };
  limit: number;
}): Promise<{ items: unknown[]; nextCursor: string | null }> => {
  const conditions = ['user_id = $1'];
  const values: unknown[] = [input.userId];
  if (input.kind) {
    values.push(input.kind);
    conditions.push(`kind = $${values.length}`);
  }
  if (input.projectId) {
    values.push(input.projectId);
    conditions.push(`project_id = $${values.length}::uuid`);
  }
  if (input.search) {
    values.push(input.search.toLowerCase());
    conditions.push(`lower(coalesce(original_name, '')) LIKE '%' || $${values.length} || '%'`);
  }
  if (input.mediaTypes?.length) {
    const mediaConditions = input.mediaTypes.map((mediaType) => {
      values.push(`${mediaType}/%`);
      return `mime_type LIKE $${values.length}`;
    });
    conditions.push(`(${mediaConditions.join(' OR ')})`);
  }
  if (input.before) {
    const direction = input.order === 'desc' ? '<' : '>';
    if (input.sort === 'createdAt') {
      values.push(input.before.createdAt, input.before.id);
      const createdAtParameter = values.length - 1;
      const idParameter = values.length;
      conditions.push(
        `(created_at, id) ${direction} ($${createdAtParameter}::timestamptz, $${idParameter}::uuid)`,
      );
    } else if (input.sort === 'name') {
      values.push(input.before.name, input.before.id);
      const nameParameter = values.length - 1;
      const idParameter = values.length;
      conditions.push(
        `(lower(coalesce(original_name, '')), id) ${direction} ($${nameParameter}::text, $${idParameter}::uuid)`,
      );
    } else {
      values.push(input.before.kind, input.before.createdAt, input.before.id);
      const kindParameter = values.length - 2;
      const createdAtParameter = values.length - 1;
      const idParameter = values.length;
      conditions.push(
        `(kind, created_at, id) ${direction} ($${kindParameter}::text, $${createdAtParameter}::timestamptz, $${idParameter}::uuid)`,
      );
    }
  }

  const orderDirection = input.order === 'desc' ? 'DESC' : 'ASC';
  const orderBy =
    input.sort === 'name'
      ? `lower(coalesce(original_name, '')) ${orderDirection}, id ${orderDirection}`
      : input.sort === 'kind'
        ? `kind ${orderDirection}, created_at ${orderDirection}, id ${orderDirection}`
        : `created_at ${orderDirection}, id ${orderDirection}`;
  const limitParameter = values.length + 1;
  values.push(input.limit + 1);
  const result = await query<{
    id: string;
    project_id: string;
    scene_id: string | null;
    kind: string;
    version: number;
    original_name: string | null;
    mime_type: string;
    byte_size: number;
    width: number | null;
    height: number | null;
    duration_seconds: number | null;
    created_at: Date;
  }>(
    `SELECT id, project_id, scene_id, kind, version, original_name, mime_type, byte_size,
            width, height, duration_seconds, created_at
     FROM public.assets
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${orderBy}
     LIMIT $${limitParameter}`,
    values,
  );
  const hasMore = result.rows.length > input.limit;
  const rows = result.rows.slice(0, input.limit);
  const lastRow = rows.at(-1);
  return {
    items: rows.map((asset) => ({
      id: asset.id,
      projectId: asset.project_id,
      sceneId: asset.scene_id,
      kind: asset.kind,
      version: asset.version,
      originalName: asset.original_name,
      mimeType: asset.mime_type,
      byteSize: Number(asset.byte_size),
      width: asset.width,
      height: asset.height,
      durationSeconds: asset.duration_seconds === null ? null : Number(asset.duration_seconds),
      createdAt: asset.created_at,
    })),
    nextCursor:
      hasMore && lastRow
        ? encodeSignedCursor(
            {
              version: 1,
              resource: 'assets',
              userId: input.userId,
              createdAt: lastRow.created_at.toISOString(),
              id: lastRow.id,
              name: (lastRow.original_name ?? '').toLowerCase(),
              kind: lastRow.kind,
              projectId: input.projectId ?? null,
              search: input.search?.toLowerCase() ?? null,
              mediaTypes: input.mediaTypes?.join(',') ?? null,
              sort: input.sort,
              order: input.order,
            },
            env.CURSOR_SIGNING_SECRET,
          )
        : null,
  };
};

export const getAssetObjectForUser = async (assetId: string, userId: string) => {
  const result = await query<{
    object_path: string;
    mime_type: string;
    byte_size: number;
    original_name: string | null;
  }>(
    `SELECT object.object_path, asset.mime_type, asset.byte_size, asset.original_name
     FROM public.assets asset
     JOIN app_private.asset_objects object ON object.asset_id = asset.id
     WHERE asset.id = $1 AND asset.user_id = $2`,
    [assetId, userId],
  );
  invariant(result.rowCount === 1, 404, 'ASSET_NOT_FOUND', 'Asset was not found');
  const row = requireRow(result.rows[0], 'asset object lookup');
  return {
    objectPath: row.object_path,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    originalName: row.original_name,
  };
};

export const enqueueSceneVideo = async (input: {
  sceneId: string;
  userId: string;
  idempotencyKey: string;
  requestedPrompt?: string;
}): Promise<{ jobId: string; projectId: string }> =>
  withTransaction(async (client) => {
    const existing = await findIdempotentJob(client, input.userId, input.idempotencyKey);
    if (existing) return { jobId: existing.id, projectId: existing.projectId };
    const scene = await client.query<{ project_id: string; storyboard_locked: boolean }>(
      `SELECT project_id, storyboard_locked FROM public.content_scenes
       WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [input.sceneId, input.userId],
    );
    invariant(scene.rowCount === 1, 404, 'SCENE_NOT_FOUND', 'Scene was not found');
    const sceneRow = requireRow(scene.rows[0], 'video scene lookup');
    invariant(
      sceneRow.storyboard_locked,
      409,
      'STORYBOARD_NOT_LOCKED',
      'Storyboard must pass review before video generation',
    );
    const projectId = sceneRow.project_id;
    const active = await client.query<{ id: string }>(
      `SELECT id FROM app_private.generation_jobs
       WHERE scene_id = $1 AND job_type = 'generate_video' AND status IN ('queued', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      [input.sceneId],
    );
    if (active.rows[0]) return { jobId: active.rows[0].id, projectId };
    const jobId = await enqueue(client, {
      userId: input.userId,
      projectId,
      sceneId: input.sceneId,
      jobType: 'generate_video',
      payload: input.requestedPrompt ? { requestedPrompt: input.requestedPrompt } : {},
      idempotencyKey: input.idempotencyKey,
      priority: 50,
    });
    await client.query(`UPDATE public.content_scenes SET status = 'video_queued' WHERE id = $1`, [
      input.sceneId,
    ]);
    await client.query(
      `UPDATE public.content_projects
       SET status = 'video_in_progress', error_message = NULL WHERE id = $1`,
      [projectId],
    );
    return { jobId, projectId };
  });

export const retrySceneFinalization = async (input: {
  sceneId: string;
  userId: string;
  idempotencyKey: string;
}): Promise<{ jobId: string; projectId: string }> =>
  withTransaction(async (client) => {
    const existing = await findIdempotentJob(client, input.userId, input.idempotencyKey);
    if (existing) return { jobId: existing.id, projectId: existing.projectId };

    const scene = await client.query<{
      project_id: string;
      current_raw_video_asset_id: string | null;
      current_tts_asset_id: string | null;
      current_final_video_asset_id: string | null;
    }>(
      `SELECT project_id, current_raw_video_asset_id, current_tts_asset_id,
              current_final_video_asset_id
       FROM public.content_scenes
       WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [input.sceneId, input.userId],
    );
    invariant(scene.rowCount === 1, 404, 'SCENE_NOT_FOUND', 'Scene was not found');
    const sceneRow = requireRow(scene.rows[0], 'finalization retry scene lookup');
    invariant(
      !sceneRow.current_final_video_asset_id,
      409,
      'FINAL_VIDEO_ALREADY_EXISTS',
      'Final video has already been created',
    );
    invariant(
      sceneRow.current_raw_video_asset_id && sceneRow.current_tts_asset_id,
      409,
      'FINALIZE_INPUT_MISSING',
      'Raw video and voiceover are required before finalization',
    );

    const active = await client.query<{ id: string }>(
      `SELECT id FROM app_private.generation_jobs
       WHERE scene_id = $1 AND job_type = 'finalize_video' AND status IN ('queued', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      [input.sceneId],
    );
    if (active.rows[0]) return { jobId: active.rows[0].id, projectId: sceneRow.project_id };

    const jobId = await enqueue(client, {
      userId: input.userId,
      projectId: sceneRow.project_id,
      sceneId: input.sceneId,
      jobType: 'finalize_video',
      payload: { retry: true },
      idempotencyKey: input.idempotencyKey,
      priority: 40,
    });
    await client.query(`UPDATE public.content_scenes SET status = 'postprocessing' WHERE id = $1`, [
      input.sceneId,
    ]);
    await client.query(
      `UPDATE public.content_projects
       SET status = 'video_in_progress', error_message = NULL
       WHERE id = $1`,
      [sceneRow.project_id],
    );
    return { jobId, projectId: sceneRow.project_id };
  });

export const enqueueStoryboardRegeneration = async (input: {
  sceneId: string;
  userId: string;
  guidance?: string;
  storyboardPrompt?: string;
  version?: number;
  idempotencyKey: string;
}): Promise<{ jobId: string; projectId: string }> =>
  withTransaction(async (client) => {
    const existing = await findIdempotentJob(client, input.userId, input.idempotencyKey);
    if (existing) return { jobId: existing.id, projectId: existing.projectId };
    const scene = await client.query<{ project_id: string; version: number }>(
      `SELECT project_id, version FROM public.content_scenes
       WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [input.sceneId, input.userId],
    );
    invariant(scene.rowCount === 1, 404, 'SCENE_NOT_FOUND', 'Scene was not found');
    const sceneRow = requireRow(scene.rows[0], 'storyboard scene lookup');
    const projectId = sceneRow.project_id;
    const active = await client.query<{ id: string }>(
      `SELECT id FROM app_private.generation_jobs
       WHERE scene_id = $1 AND job_type IN ('generate_storyboard', 'review_storyboard')
         AND status IN ('queued', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      [input.sceneId],
    );
    invariant(
      active.rowCount === 0,
      409,
      'STORYBOARD_GENERATION_IN_PROGRESS',
      'Storyboard generation is already in progress',
    );
    if (input.storyboardPrompt) {
      invariant(
        sceneRow.version === input.version,
        409,
        'SCENE_VERSION_CONFLICT',
        'Scene changed since it was loaded',
      );
    }
    await client.query(
      `UPDATE public.content_scenes
       SET storyboard_locked = false,
           status = 'storyboard_queued',
           storyboard_prompt = COALESCE($2, storyboard_prompt),
           version = version + CASE WHEN $2::text IS NULL THEN 0 ELSE 1 END
       WHERE id = $1`,
      [input.sceneId, input.storyboardPrompt ?? null],
    );
    await client.query(
      `UPDATE public.content_projects
       SET status = 'storyboard_generating', error_message = NULL WHERE id = $1`,
      [projectId],
    );
    const jobId = await enqueue(client, {
      userId: input.userId,
      projectId,
      sceneId: input.sceneId,
      jobType: 'generate_storyboard',
      payload: { qualityAttempt: 1, regenerationGuidance: input.guidance ?? '' },
      idempotencyKey: input.idempotencyKey,
      priority: 60,
    });
    return { jobId, projectId };
  });

export const updateSceneEditableFields = async (input: {
  sceneId: string;
  userId: string;
  version: number;
  voiceoverText?: string;
  storyboardPrompt?: string;
  videoPrompt?: string;
}): Promise<void> => {
  const result = await query(
    `UPDATE public.content_scenes
     SET voiceover_text = COALESCE($4, voiceover_text),
         storyboard_prompt = COALESCE($5, storyboard_prompt),
         video_prompt = COALESCE($6, video_prompt),
         version = version + 1
     WHERE id = $1 AND user_id = $2 AND version = $3`,
    [
      input.sceneId,
      input.userId,
      input.version,
      input.voiceoverText ?? null,
      input.storyboardPrompt ?? null,
      input.videoPrompt ?? null,
    ],
  );
  if (result.rowCount !== 1) {
    throw new AppError(409, 'SCENE_VERSION_CONFLICT', 'Scene changed since it was loaded');
  }
};

export const recoverStaleJobs = async (): Promise<number> => {
  const result = await query(
    `UPDATE app_private.generation_jobs
     SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
         locked_by = NULL,
         lease_expires_at = NULL,
         available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE now() END,
         finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
         error_code = CASE WHEN attempts >= max_attempts THEN 'JOB_LEASE_EXPIRED' ELSE error_code END
     WHERE status = 'running' AND lease_expires_at < now()`,
  );
  return result.rowCount ?? 0;
};

export const claimNextJob = async (workerId: string): Promise<GenerationJob | null> =>
  withTransaction(async (client) => {
    const result = await client.query<JobRow>(
      `WITH next_job AS (
         SELECT id FROM app_private.generation_jobs
         WHERE status = 'queued' AND available_at <= now()
         ORDER BY priority DESC, created_at ASC
         FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE app_private.generation_jobs job
       SET status = 'running', locked_by = $1,
           lease_expires_at = now() + make_interval(secs => $2),
           attempts = attempts + 1, started_at = COALESCE(started_at, now())
       FROM next_job
       WHERE job.id = next_job.id
       RETURNING job.id, job.user_id, job.project_id, job.scene_id, job.job_type,
                 job.status, job.payload, job.attempts, job.max_attempts`,
      [workerId, env.JOB_LEASE_SECONDS],
    );
    return result.rows[0] ? mapJob(result.rows[0]) : null;
  });

export const heartbeatJob = async (jobId: string, workerId: string): Promise<void> => {
  await query(
    `UPDATE app_private.generation_jobs
     SET lease_expires_at = now() + make_interval(secs => $3)
     WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [jobId, workerId, env.JOB_LEASE_SECONDS],
  );
};

export const completeJob = async (jobId: string, workerId: string): Promise<void> => {
  await query(
    `UPDATE app_private.generation_jobs
     SET status = 'completed', finished_at = now(), lease_expires_at = NULL, locked_by = NULL
     WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [jobId, workerId],
  );
};

export const failJob = async (
  job: GenerationJob,
  workerId: string,
  error: Error,
): Promise<void> => {
  const terminal = job.attempts >= job.maxAttempts;
  const backoffSeconds = Math.min(300, 2 ** job.attempts * 5 + Math.floor(Math.random() * 5));
  await query(
    `UPDATE app_private.generation_jobs
     SET status = $3,
         available_at = CASE WHEN $3 = 'queued' THEN now() + make_interval(secs => $4) ELSE available_at END,
         finished_at = CASE WHEN $3 = 'failed' THEN now() ELSE NULL END,
         error_code = $5, error_message = $6,
         lease_expires_at = NULL, locked_by = NULL
     WHERE id = $1 AND locked_by = $2`,
    [
      job.id,
      workerId,
      terminal ? 'failed' : 'queued',
      backoffSeconds,
      error instanceof AppError ? error.code : 'UNEXPECTED_JOB_ERROR',
      error.message.slice(0, 2_000),
    ],
  );
  if (terminal) {
    await query(
      `UPDATE public.content_projects SET status = 'failed', error_message = $2 WHERE id = $1`,
      [job.projectId, 'A generation step failed after all retry attempts'],
    );
    if (job.sceneId) {
      await query(`UPDATE public.content_scenes SET status = 'failed' WHERE id = $1`, [
        job.sceneId,
      ]);
    }
  }
};

export const startGenerationAttempt = async (
  job: GenerationJob,
  provider: string,
  model: string,
): Promise<string> => {
  const result = await query<{ id: string }>(
    `INSERT INTO app_private.generation_attempts
      (job_id, attempt_number, provider, model, prompt_version, status)
     VALUES ($1, $2, $3, $4, $5, 'running') RETURNING id`,
    [job.id, job.attempts, provider, model, env.CONTENT_PROMPT_VERSION],
  );
  return requireRow(result.rows[0], 'generation attempt insert').id;
};

export const finishGenerationAttempt = async (
  attemptId: string,
  status: 'completed' | 'failed',
  metadata: Record<string, unknown>,
): Promise<void> => {
  await query(
    `UPDATE app_private.generation_attempts
     SET status = $2, metadata = $3::jsonb, finished_at = now() WHERE id = $1`,
    [attemptId, status, JSON.stringify(metadata)],
  );
};

export const getProjectContext = async (projectId: string): Promise<ProjectContext> => {
  const result = await query<{
    project_id: string;
    user_id: string;
    lesson_content: string;
    aspect_ratio: '16:9' | '9:16';
    main_character_asset_id: string;
    object_path: string;
    mime_type: string;
  }>(
    `SELECT project.id AS project_id, project.user_id, project.lesson_content, project.aspect_ratio,
            asset.id AS main_character_asset_id, object.object_path, asset.mime_type
     FROM public.content_projects project
     JOIN public.assets asset ON asset.id = project.main_character_asset_id
     JOIN app_private.asset_objects object ON object.asset_id = asset.id
     WHERE project.id = $1`,
    [projectId],
  );
  invariant(result.rowCount === 1, 404, 'PROJECT_NOT_FOUND', 'Project context was not found');
  const row = requireRow(result.rows[0], 'project context lookup');
  return {
    projectId: row.project_id,
    userId: row.user_id,
    lessonContent: row.lesson_content,
    aspectRatio: row.aspect_ratio,
    mainCharacterAssetId: row.main_character_asset_id,
    mainCharacterObjectPath: row.object_path,
    mainCharacterMimeType: row.mime_type,
  };
};

export const getSceneContext = async (sceneId: string): Promise<SceneContext> => {
  const result = await query<{
    scene_id: string;
    scene_number: number;
    title: string;
    summary: string;
    voiceover_text: string;
    estimated_voiceover_seconds: number;
    timeline: SceneContext['scene']['timeline'];
    storyboard_prompt: string;
    storyboard_asset_id: string | null;
    storyboard_path: string | null;
    storyboard_mime: string | null;
    raw_video_asset_id: string | null;
    raw_video_path: string | null;
    raw_video_mime: string | null;
    tts_asset_id: string | null;
    tts_path: string | null;
    tts_mime: string | null;
    project_id: string;
    user_id: string;
    lesson_content: string;
    aspect_ratio: '16:9' | '9:16';
    main_character_asset_id: string;
    main_character_path: string;
    main_character_mime: string;
  }>(
    `SELECT scene.id AS scene_id, scene.scene_number, scene.title, scene.summary,
            scene.voiceover_text, scene.estimated_voiceover_seconds, scene.timeline,
            scene.storyboard_prompt,
            storyboard.id AS storyboard_asset_id, storyboard_object.object_path AS storyboard_path,
            storyboard.mime_type AS storyboard_mime,
            raw.id AS raw_video_asset_id, raw_object.object_path AS raw_video_path,
            raw.mime_type AS raw_video_mime,
            tts.id AS tts_asset_id, tts_object.object_path AS tts_path, tts.mime_type AS tts_mime,
            project.id AS project_id, project.user_id, project.lesson_content, project.aspect_ratio,
            main.id AS main_character_asset_id, main_object.object_path AS main_character_path,
            main.mime_type AS main_character_mime
     FROM public.content_scenes scene
     JOIN public.content_projects project ON project.id = scene.project_id
     JOIN public.assets main ON main.id = project.main_character_asset_id
     JOIN app_private.asset_objects main_object ON main_object.asset_id = main.id
     LEFT JOIN public.assets storyboard ON storyboard.id = scene.current_storyboard_asset_id
     LEFT JOIN app_private.asset_objects storyboard_object ON storyboard_object.asset_id = storyboard.id
     LEFT JOIN public.assets raw ON raw.id = scene.current_raw_video_asset_id
     LEFT JOIN app_private.asset_objects raw_object ON raw_object.asset_id = raw.id
     LEFT JOIN public.assets tts ON tts.id = scene.current_tts_asset_id
     LEFT JOIN app_private.asset_objects tts_object ON tts_object.asset_id = tts.id
     WHERE scene.id = $1`,
    [sceneId],
  );
  invariant(result.rowCount === 1, 404, 'SCENE_NOT_FOUND', 'Scene context was not found');
  const row = requireRow(result.rows[0], 'scene context lookup');
  return {
    projectId: row.project_id,
    userId: row.user_id,
    lessonContent: row.lesson_content,
    aspectRatio: row.aspect_ratio,
    mainCharacterAssetId: row.main_character_asset_id,
    mainCharacterObjectPath: row.main_character_path,
    mainCharacterMimeType: row.main_character_mime,
    sceneId: row.scene_id,
    scene: {
      sceneNumber: row.scene_number,
      title: row.title,
      summary: row.summary,
      voiceoverText: row.voiceover_text,
      estimatedVoiceoverSeconds: Number(row.estimated_voiceover_seconds),
      timeline: row.timeline,
      storyboardPrompt: row.storyboard_prompt,
    },
    storyboardAssetId: row.storyboard_asset_id,
    storyboardObjectPath: row.storyboard_path,
    storyboardMimeType: row.storyboard_mime,
    rawVideoAssetId: row.raw_video_asset_id,
    rawVideoObjectPath: row.raw_video_path,
    rawVideoMimeType: row.raw_video_mime,
    ttsAssetId: row.tts_asset_id,
    ttsObjectPath: row.tts_path,
    ttsMimeType: row.tts_mime,
  };
};

export const saveProjectPlan = async (context: ProjectContext, plan: ProjectPlan): Promise<void> =>
  withTransaction(async (client) => {
    await client.query(
      `UPDATE public.content_projects
       SET title = $2, summary = $3, learning_objective = $4, status = 'storyboard_generating'
       WHERE id = $1`,
      [context.projectId, plan.title, plan.summary, plan.learningObjective],
    );
    for (const scene of plan.scenes) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO public.content_scenes
          (project_id, user_id, scene_number, title, summary, voiceover_text,
           estimated_voiceover_seconds, timeline, storyboard_prompt, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'storyboard_queued')
         ON CONFLICT (project_id, scene_number) DO UPDATE
         SET title = EXCLUDED.title, summary = EXCLUDED.summary,
             voiceover_text = EXCLUDED.voiceover_text,
             estimated_voiceover_seconds = EXCLUDED.estimated_voiceover_seconds,
             timeline = EXCLUDED.timeline, storyboard_prompt = EXCLUDED.storyboard_prompt
         RETURNING id`,
        [
          context.projectId,
          context.userId,
          scene.sceneNumber,
          scene.title,
          scene.summary,
          scene.voiceoverText,
          scene.estimatedVoiceoverSeconds,
          JSON.stringify(scene.timeline),
          scene.storyboardPrompt,
        ],
      );
      const sceneId = requireRow(inserted.rows[0], 'scene plan upsert').id;
      await enqueue(client, {
        userId: context.userId,
        projectId: context.projectId,
        sceneId,
        jobType: 'generate_storyboard',
        payload: { qualityAttempt: 1 },
        idempotencyKey: `project:${context.projectId}:scene:${scene.sceneNumber}:storyboard:1`,
        priority: 80,
      });
      await enqueue(client, {
        userId: context.userId,
        projectId: context.projectId,
        sceneId,
        jobType: 'generate_tts',
        idempotencyKey: `project:${context.projectId}:scene:${scene.sceneNumber}:tts:1`,
        priority: 80,
      });
    }
  });

export const saveStoryboardAsset = async (input: {
  asset: StoredAssetInput;
  qualityAttempt: number;
}): Promise<void> =>
  withTransaction(async (client) => {
    invariant(input.asset.sceneId, 500, 'ASSET_SCENE_MISSING', 'Storyboard asset requires a scene');
    const sceneId = input.asset.sceneId;
    await insertAsset(client, input.asset);
    await client.query(
      `UPDATE public.content_scenes
       SET current_storyboard_asset_id = $2, storyboard_locked = false, status = 'storyboard_reviewing'
       WHERE id = $1`,
      [sceneId, input.asset.id],
    );
    await enqueue(client, {
      userId: input.asset.userId,
      projectId: input.asset.projectId,
      sceneId,
      jobType: 'review_storyboard',
      payload: { qualityAttempt: input.qualityAttempt },
      idempotencyKey: `scene:${sceneId}:storyboard-review:${input.asset.id}`,
      priority: 70,
    });
  });

export const saveStoryboardReview = async (input: {
  context: SceneContext;
  review: StoryboardReview;
  qualityAttempt: number;
}): Promise<void> =>
  withTransaction(async (client) => {
    invariant(input.context.storyboardAssetId, 409, 'STORYBOARD_MISSING', 'Storyboard is missing');
    await client.query(
      `INSERT INTO public.storyboard_reviews
        (user_id, project_id, scene_id, asset_id, content_matches, character_matches,
         panel_count, passed, issues, regeneration_guidance, reviewer_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
      [
        input.context.userId,
        input.context.projectId,
        input.context.sceneId,
        input.context.storyboardAssetId,
        input.review.contentMatches,
        input.review.characterMatches,
        input.review.panelCount,
        input.review.passed,
        JSON.stringify(input.review.issues),
        input.review.regenerationGuidance,
        env.GEMINI_REVIEW_MODEL,
      ],
    );
    if (input.review.passed) {
      await client.query(
        `UPDATE public.content_scenes
         SET storyboard_locked = true, status = 'ready_for_video' WHERE id = $1`,
        [input.context.sceneId],
      );
      await markProjectReadyIfPrepared(client, input.context.projectId);
      return;
    }
    if (input.qualityAttempt >= env.STORYBOARD_QUALITY_MAX_ATTEMPTS) {
      await client.query(
        `UPDATE public.content_scenes SET status = 'storyboard_rejected' WHERE id = $1`,
        [input.context.sceneId],
      );
      await client.query(
        `UPDATE public.content_projects
         SET status = 'failed', error_message = $2 WHERE id = $1`,
        [
          input.context.projectId,
          `Storyboard scene ${input.context.scene.sceneNumber} failed quality review`,
        ],
      );
      return;
    }
    const nextAttempt = input.qualityAttempt + 1;
    await client.query(
      `UPDATE public.content_scenes SET status = 'storyboard_queued' WHERE id = $1`,
      [input.context.sceneId],
    );
    await enqueue(client, {
      userId: input.context.userId,
      projectId: input.context.projectId,
      sceneId: input.context.sceneId,
      jobType: 'generate_storyboard',
      payload: {
        qualityAttempt: nextAttempt,
        regenerationGuidance: input.review.regenerationGuidance,
      },
      idempotencyKey: `scene:${input.context.sceneId}:storyboard:${nextAttempt}:${input.context.storyboardAssetId}`,
      priority: 80,
    });
  });

export const saveRawVideoAsset = async (input: {
  asset: StoredAssetInput;
  videoPrompt: string;
}): Promise<void> =>
  withTransaction(async (client) => {
    invariant(input.asset.sceneId, 500, 'ASSET_SCENE_MISSING', 'Raw video asset requires a scene');
    const sceneId = input.asset.sceneId;
    await insertAsset(client, input.asset);
    await client.query(
      `UPDATE public.content_scenes
       SET current_raw_video_asset_id = $2, video_prompt = $3
       WHERE id = $1`,
      [sceneId, input.asset.id, input.videoPrompt],
    );
    const finalizationQueued = await enqueueFinalizationIfReady(client, {
      sceneId,
      userId: input.asset.userId,
      projectId: input.asset.projectId,
    });
    if (!finalizationQueued) {
      await client.query(`UPDATE public.content_scenes SET status = 'tts_queued' WHERE id = $1`, [
        sceneId,
      ]);
    }
  });

export const saveTtsAsset = async (asset: StoredAssetInput): Promise<void> =>
  withTransaction(async (client) => {
    invariant(asset.sceneId, 500, 'ASSET_SCENE_MISSING', 'Voiceover asset requires a scene');
    const sceneId = asset.sceneId;
    await insertAsset(client, asset);
    await client.query(`UPDATE public.content_scenes SET current_tts_asset_id = $2 WHERE id = $1`, [
      sceneId,
      asset.id,
    ]);
    await enqueueFinalizationIfReady(client, {
      sceneId,
      userId: asset.userId,
      projectId: asset.projectId,
    });
    await markProjectReadyIfPrepared(client, asset.projectId);
  });

export const saveFinalVideoAsset = async (asset: StoredAssetInput): Promise<void> =>
  withTransaction(async (client) => {
    invariant(asset.sceneId, 500, 'ASSET_SCENE_MISSING', 'Final video asset requires a scene');
    const sceneId = asset.sceneId;
    await insertAsset(client, asset);
    await client.query(
      `UPDATE public.content_scenes
       SET current_final_video_asset_id = $2, status = 'video_completed' WHERE id = $1`,
      [sceneId, asset.id],
    );
    await client.query(
      `UPDATE public.content_projects project
       SET status = 'completed'
       WHERE project.id = $1
         AND 6 = (SELECT count(*) FROM public.content_scenes scene
                  WHERE scene.project_id = project.id AND scene.status = 'video_completed')`,
      [asset.projectId],
    );
  });

export const getJobForUser = async (jobId: string, userId: string): Promise<unknown> => {
  const result = await query<{
    id: string;
    project_id: string;
    scene_id: string | null;
    job_type: JobType;
    status: string;
    attempts: number;
    max_attempts: number;
    error_code: string | null;
    error_message: string | null;
    created_at: Date;
    finished_at: Date | null;
  }>(
    `SELECT id, project_id, scene_id, job_type, status, attempts, max_attempts,
            error_code, error_message, created_at, finished_at
     FROM app_private.generation_jobs WHERE id = $1 AND user_id = $2`,
    [jobId, userId],
  );
  invariant(result.rowCount === 1, 404, 'JOB_NOT_FOUND', 'Job was not found');
  const row = requireRow(result.rows[0], 'job lookup');
  return {
    id: row.id,
    projectId: row.project_id,
    sceneId: row.scene_id,
    type: row.job_type,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
};
