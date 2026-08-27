import { describe, expect, it } from 'vitest';
import { projectPlanSchema } from '../src/providers/ai/provider.types.js';

describe('project plan contract', () => {
  it('requires exactly six ten-second scenes', () => {
    const scene = (sceneNumber: number) => ({
      sceneNumber,
      title: `Scene ${sceneNumber}`,
      summary: 'A valid educational scene summary.',
      voiceoverText: 'Day la mot doan voiceover tieng Viet du dai cho canh nay.',
      estimatedVoiceoverSeconds: 8,
      timeline: [
        { startSecond: 0, endSecond: 5, action: 'The character introduces the lesson topic.' },
        { startSecond: 5, endSecond: 10, action: 'The character demonstrates the key concept.' },
      ],
      storyboardPrompt:
        'Create one exact three by three storyboard contact sheet with nine clear panels.',
    });
    const plan = {
      title: 'Lesson title',
      summary: 'A complete summary for this generated lesson.',
      learningObjective: 'Learners understand the demonstrated concept.',
      scenes: Array.from({ length: 6 }, (_, index) => scene(index + 1)),
    };

    expect(projectPlanSchema.safeParse(plan).success).toBe(true);
    expect(projectPlanSchema.safeParse({ ...plan, scenes: plan.scenes.slice(0, 5) }).success).toBe(
      false,
    );
  });
});
