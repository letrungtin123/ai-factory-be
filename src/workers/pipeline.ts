import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import {
  claimNextJob,
  completeJob,
  failJob,
  finishGenerationAttempt,
  getProjectContext,
  getSceneContext,
  heartbeatJob,
  recoverStaleJobs,
  saveFinalVideoAsset,
  saveProjectPlan,
  saveRawVideoAsset,
  saveStoryboardAsset,
  saveStoryboardReview,
  saveTtsAsset,
  startGenerationAttempt,
} from '../features/content/content.repository.js';
import type { GenerationJob, StoredAssetInput } from '../features/content/content.types.js';
import { checkMediaTools, finalizeTenSecondClip, normalizeSpeechAudio } from '../infra/media.js';
import {
  downloadPrivateObject,
  removePrivateObjects,
  uploadPrivateObject,
} from '../infra/supabase.js';
import { GoogleAiProvider } from '../providers/ai/google.provider.js';
import type { GeneratedMedia } from '../providers/ai/provider.types.js';
import { AppError } from '../shared/errors.js';

const provider = new GoogleAiProvider();

const extensionForMime = (mimeType: string): string => {
  if (mimeType.includes('png')) return 'png';
  if (mimeType.includes('webp')) return 'webp';
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg';
  if (mimeType.includes('wav')) return 'wav';
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'mp3';
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('mp4')) return 'mp4';
  return 'bin';
};

const objectPathFor = (input: {
  userId: string;
  projectId: string;
  sceneId?: string;
  kind: StoredAssetInput['kind'];
  assetId: string;
  mimeType: string;
}): string => {
  const sceneSegment = input.sceneId ? `scenes/${input.sceneId}` : 'project';
  return `${input.userId}/${input.projectId}/${sceneSegment}/${input.kind}/${input.assetId}.${extensionForMime(input.mimeType)}`;
};

const prepareGeneratedAsset = async (input: {
  media: GeneratedMedia;
  userId: string;
  projectId: string;
  sceneId: string;
  kind: StoredAssetInput['kind'];
  durationSeconds?: number;
}): Promise<{ asset: StoredAssetInput; objectPath: string }> => {
  const id = randomUUID();
  const objectPath = objectPathFor({
    userId: input.userId,
    projectId: input.projectId,
    sceneId: input.sceneId,
    kind: input.kind,
    assetId: id,
    mimeType: input.media.mimeType,
  });
  let dimensions: { width?: number; height?: number } = {};
  if (input.media.mimeType.startsWith('image/')) {
    const metadata = await sharp(input.media.bytes, { failOn: 'error' }).metadata();
    if (!metadata.width || !metadata.height) {
      throw new AppError(502, 'GENERATED_IMAGE_INVALID', 'Generated image has no dimensions');
    }
    dimensions = { width: metadata.width, height: metadata.height };
  }
  await uploadPrivateObject(objectPath, input.media.bytes, input.media.mimeType);
  return {
    objectPath,
    asset: {
      id,
      userId: input.userId,
      projectId: input.projectId,
      sceneId: input.sceneId,
      kind: input.kind,
      mimeType: input.media.mimeType,
      byteSize: input.media.bytes.length,
      ...dimensions,
      ...(input.durationSeconds === undefined ? {} : { durationSeconds: input.durationSeconds }),
      ...(input.media.providerReference
        ? { providerReference: input.media.providerReference }
        : {}),
      objectPath,
    },
  };
};

const requireSceneId = (job: GenerationJob): string => {
  if (!job.sceneId) throw new AppError(500, 'JOB_SCENE_MISSING', 'Job requires a scene');
  return job.sceneId;
};

const processPlan = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  const context = await getProjectContext(job.projectId);
  const character = await downloadPrivateObject(context.mainCharacterObjectPath);
  const plan = await provider.planProject({
    lessonContent: context.lessonContent,
    aspectRatio: context.aspectRatio,
    mainCharacter: { bytes: character, mimeType: context.mainCharacterMimeType },
  });
  await saveProjectPlan(context, plan);
  return { sceneCount: plan.scenes.length };
};

const processStoryboard = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  const context = await getSceneContext(requireSceneId(job));
  const character = await downloadPrivateObject(context.mainCharacterObjectPath);
  const qualityAttempt = Number(job.payload.qualityAttempt ?? 1);
  const guidance =
    typeof job.payload.regenerationGuidance === 'string'
      ? job.payload.regenerationGuidance
      : undefined;
  const media = await provider.generateStoryboard({
    scene: context.scene,
    aspectRatio: context.aspectRatio,
    mainCharacter: { bytes: character, mimeType: context.mainCharacterMimeType },
    ...(guidance ? { regenerationGuidance: guidance } : {}),
  });
  const prepared = await prepareGeneratedAsset({
    media,
    userId: context.userId,
    projectId: context.projectId,
    sceneId: context.sceneId,
    kind: 'storyboard',
  });
  try {
    await saveStoryboardAsset({ asset: prepared.asset, qualityAttempt });
  } catch (error) {
    await removePrivateObjects([prepared.objectPath]);
    throw error;
  }
  return { assetId: prepared.asset.id, qualityAttempt };
};

const processReview = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  const context = await getSceneContext(requireSceneId(job));
  if (!context.storyboardObjectPath || !context.storyboardMimeType) {
    throw new AppError(409, 'STORYBOARD_MISSING', 'Storyboard is required for review');
  }
  const [character, storyboard] = await Promise.all([
    downloadPrivateObject(context.mainCharacterObjectPath),
    downloadPrivateObject(context.storyboardObjectPath),
  ]);
  const review = await provider.reviewStoryboard({
    scene: context.scene,
    mainCharacter: { bytes: character, mimeType: context.mainCharacterMimeType },
    storyboard: { bytes: storyboard, mimeType: context.storyboardMimeType },
  });
  const qualityAttempt = Number(job.payload.qualityAttempt ?? 1);
  await saveStoryboardReview({ context, review, qualityAttempt });
  return { passed: review.passed, panelCount: review.panelCount, qualityAttempt };
};

const processVideo = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  const context = await getSceneContext(requireSceneId(job));
  if (!context.storyboardObjectPath || !context.storyboardMimeType) {
    throw new AppError(
      409,
      'STORYBOARD_MISSING',
      'Locked storyboard is required for video generation',
    );
  }
  const [character, storyboard] = await Promise.all([
    downloadPrivateObject(context.mainCharacterObjectPath),
    downloadPrivateObject(context.storyboardObjectPath),
  ]);
  const requestedPrompt =
    typeof job.payload.requestedPrompt === 'string' ? job.payload.requestedPrompt.trim() : '';
  const videoPrompt =
    requestedPrompt ||
    (await provider.createVideoPrompt({
      scene: context.scene,
      mainCharacter: { bytes: character, mimeType: context.mainCharacterMimeType },
      storyboard: { bytes: storyboard, mimeType: context.storyboardMimeType },
    }));
  const media = await provider.generateVideo({
    prompt: videoPrompt,
    aspectRatio: context.aspectRatio,
    mainCharacter: { bytes: character, mimeType: context.mainCharacterMimeType },
    storyboard: { bytes: storyboard, mimeType: context.storyboardMimeType },
  });
  const prepared = await prepareGeneratedAsset({
    media,
    userId: context.userId,
    projectId: context.projectId,
    sceneId: context.sceneId,
    kind: 'raw_video',
    durationSeconds: env.MEDIA_TARGET_DURATION_SECONDS,
  });
  try {
    await saveRawVideoAsset({ asset: prepared.asset, videoPrompt });
  } catch (error) {
    await removePrivateObjects([prepared.objectPath]);
    throw error;
  }
  return { assetId: prepared.asset.id };
};

const processTts = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  const context = await getSceneContext(requireSceneId(job));
  const generated = await provider.synthesizeVoiceover({ text: context.scene.voiceoverText });
  const normalized = normalizeSpeechAudio(generated.bytes, generated.mimeType);
  const media: GeneratedMedia = {
    bytes: normalized.bytes,
    mimeType: 'audio/wav',
    ...(generated.providerReference ? { providerReference: generated.providerReference } : {}),
  };
  const prepared = await prepareGeneratedAsset({
    media,
    userId: context.userId,
    projectId: context.projectId,
    sceneId: context.sceneId,
    kind: 'voiceover_audio',
  });
  try {
    await saveTtsAsset(prepared.asset);
  } catch (error) {
    await removePrivateObjects([prepared.objectPath]);
    throw error;
  }
  return { assetId: prepared.asset.id };
};

const processFinalize = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  await checkMediaTools();
  const context = await getSceneContext(requireSceneId(job));
  if (!context.rawVideoObjectPath || !context.ttsObjectPath || !context.ttsMimeType) {
    throw new AppError(409, 'FINALIZE_INPUT_MISSING', 'Raw video and voiceover are required');
  }
  const [video, audio] = await Promise.all([
    downloadPrivateObject(context.rawVideoObjectPath),
    downloadPrivateObject(context.ttsObjectPath),
  ]);
  const final = await finalizeTenSecondClip({ video, audio, audioMimeType: context.ttsMimeType });
  const prepared = await prepareGeneratedAsset({
    media: { bytes: final.bytes, mimeType: 'video/mp4' },
    userId: context.userId,
    projectId: context.projectId,
    sceneId: context.sceneId,
    kind: 'final_video',
    durationSeconds: final.durationSeconds,
  });
  try {
    await saveFinalVideoAsset(prepared.asset);
  } catch (error) {
    await removePrivateObjects([prepared.objectPath]);
    throw error;
  }
  return { assetId: prepared.asset.id, durationSeconds: final.durationSeconds };
};

const modelForJob = (jobType: GenerationJob['jobType']): string => {
  switch (jobType) {
    case 'plan_project':
      return env.GEMINI_SCRIPT_MODEL;
    case 'generate_storyboard':
      return env.GEMINI_STORYBOARD_MODEL;
    case 'review_storyboard':
      return env.GEMINI_REVIEW_MODEL;
    case 'generate_video':
      return `${env.GEMINI_VIDEO_PROMPT_MODEL},${env.GEMINI_VIDEO_MODEL}`;
    case 'generate_tts':
      return env.GEMINI_TTS_MODEL;
    case 'finalize_video':
      return 'ffmpeg';
  }
};

const executeJob = async (job: GenerationJob): Promise<Record<string, unknown>> => {
  switch (job.jobType) {
    case 'plan_project':
      return processPlan(job);
    case 'generate_storyboard':
      return processStoryboard(job);
    case 'review_storyboard':
      return processReview(job);
    case 'generate_video':
      return processVideo(job);
    case 'generate_tts':
      return processTts(job);
    case 'finalize_video':
      return processFinalize(job);
  }
};

export const runClaimedJob = async (job: GenerationJob, workerId: string): Promise<void> => {
  let attemptId: string | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  try {
    attemptId = await startGenerationAttempt(job, provider.name, modelForJob(job.jobType));
    heartbeat = setInterval(
      () => {
        heartbeatJob(job.id, workerId).catch((error: unknown) => {
          logger.warn({ err: error, jobId: job.id }, 'Job heartbeat failed');
        });
      },
      Math.max(10_000, (env.JOB_LEASE_SECONDS * 1_000) / 3),
    );
    heartbeat.unref();
    const metadata = await executeJob(job);
    await finishGenerationAttempt(attemptId, 'completed', metadata);
    await completeJob(job.id, workerId);
    logger.info({ jobId: job.id, type: job.jobType }, 'Generation job completed');
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error('Unknown generation error');
    if (attemptId) {
      try {
        await finishGenerationAttempt(attemptId, 'failed', {
          code: normalized instanceof AppError ? normalized.code : 'UNEXPECTED_JOB_ERROR',
        });
      } catch (attemptError) {
        logger.warn(
          { err: attemptError, jobId: job.id, attemptId },
          'Could not persist failed generation attempt',
        );
      }
    }
    await failJob(job, workerId, normalized);
    logger.error({ err: normalized, jobId: job.id, type: job.jobType }, 'Generation job failed');
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
};

export const claimJob = claimNextJob;
export const recoverJobs = recoverStaleJobs;
