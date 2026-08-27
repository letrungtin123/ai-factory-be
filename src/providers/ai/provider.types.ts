import { z } from 'zod';

export const timelineItemSchema = z.object({
  startSecond: z.number().min(0).max(9.9),
  endSecond: z.number().min(0.1).max(10),
  action: z.string().min(10).max(800),
});

export const scenePlanSchema = z.object({
  sceneNumber: z.number().int().min(1).max(6),
  title: z.string().min(2).max(120),
  summary: z.string().min(10).max(600),
  voiceoverText: z.string().min(20).max(1_000),
  estimatedVoiceoverSeconds: z.number().min(1).max(10),
  timeline: z.array(timelineItemSchema).min(2).max(8),
  storyboardPrompt: z.string().min(50).max(8_000),
});

export const projectPlanSchema = z.object({
  title: z.string().min(2).max(200),
  summary: z.string().min(20).max(2_000),
  learningObjective: z.string().min(10).max(2_000),
  scenes: z.array(scenePlanSchema).length(6),
});

export const storyboardReviewSchema = z.object({
  contentMatches: z.boolean(),
  characterMatches: z.boolean(),
  panelCount: z.number().int().min(0).max(30),
  passed: z.boolean(),
  issues: z.array(z.string().min(1).max(500)).max(20),
  regenerationGuidance: z.string().max(2_000).default(''),
});

export type ProjectPlan = z.infer<typeof projectPlanSchema>;
export type ScenePlan = z.infer<typeof scenePlanSchema>;
export type StoryboardReview = z.infer<typeof storyboardReviewSchema>;
export type AspectRatio = '16:9' | '9:16';

export interface MediaInput {
  bytes: Buffer;
  mimeType: string;
}

export interface GeneratedMedia extends MediaInput {
  providerReference?: string;
}

export interface AiProvider {
  readonly name: string;
  planProject(input: {
    lessonContent: string;
    aspectRatio: AspectRatio;
    mainCharacter: MediaInput;
  }): Promise<ProjectPlan>;
  generateStoryboard(input: {
    scene: ScenePlan;
    aspectRatio: AspectRatio;
    mainCharacter: MediaInput;
    regenerationGuidance?: string;
  }): Promise<GeneratedMedia>;
  reviewStoryboard(input: {
    scene: ScenePlan;
    mainCharacter: MediaInput;
    storyboard: MediaInput;
  }): Promise<StoryboardReview>;
  createVideoPrompt(input: {
    scene: ScenePlan;
    storyboard: MediaInput;
    mainCharacter: MediaInput;
  }): Promise<string>;
  generateVideo(input: {
    prompt: string;
    aspectRatio: AspectRatio;
    storyboard: MediaInput;
    mainCharacter: MediaInput;
  }): Promise<GeneratedMedia>;
  synthesizeVoiceover(input: { text: string }): Promise<GeneratedMedia>;
}
