import type { AspectRatio, ScenePlan } from '../../providers/ai/provider.types.js';

export type JobType =
  | 'plan_project'
  | 'generate_storyboard'
  | 'review_storyboard'
  | 'generate_video'
  | 'generate_tts'
  | 'finalize_video';

export interface GenerationJob {
  id: string;
  userId: string;
  projectId: string;
  sceneId: string | null;
  jobType: JobType;
  status: 'queued' | 'running';
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

export interface ProjectContext {
  projectId: string;
  userId: string;
  lessonContent: string;
  aspectRatio: AspectRatio;
  mainCharacterAssetId: string;
  mainCharacterObjectPath: string;
  mainCharacterMimeType: string;
}

export interface SceneContext extends ProjectContext {
  sceneId: string;
  scene: ScenePlan;
  storyboardAssetId: string | null;
  storyboardObjectPath: string | null;
  storyboardMimeType: string | null;
  rawVideoAssetId: string | null;
  rawVideoObjectPath: string | null;
  rawVideoMimeType: string | null;
  ttsAssetId: string | null;
  ttsObjectPath: string | null;
  ttsMimeType: string | null;
}

export interface StoredAssetInput {
  id: string;
  userId: string;
  projectId: string;
  sceneId?: string;
  kind: 'main_character' | 'storyboard' | 'raw_video' | 'voiceover_audio' | 'final_video';
  originalName?: string;
  mimeType: string;
  byteSize: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  objectPath: string;
  providerReference?: string;
}
