export const projectPlanJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'summary', 'learningObjective', 'scenes'],
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    learningObjective: { type: 'string' },
    scenes: {
      type: 'array',
      minItems: 6,
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'sceneNumber',
          'title',
          'summary',
          'voiceoverText',
          'estimatedVoiceoverSeconds',
          'timeline',
          'storyboardPrompt',
        ],
        properties: {
          sceneNumber: { type: 'integer' },
          title: { type: 'string' },
          summary: { type: 'string' },
          voiceoverText: { type: 'string' },
          estimatedVoiceoverSeconds: { type: 'number' },
          timeline: {
            type: 'array',
            minItems: 2,
            maxItems: 8,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['startSecond', 'endSecond', 'action'],
              properties: {
                startSecond: { type: 'number' },
                endSecond: { type: 'number' },
                action: { type: 'string' },
              },
            },
          },
          storyboardPrompt: { type: 'string' },
        },
      },
    },
  },
} as const;

export const storyboardReviewJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'contentMatches',
    'characterMatches',
    'panelCount',
    'passed',
    'issues',
    'regenerationGuidance',
  ],
  properties: {
    contentMatches: { type: 'boolean' },
    characterMatches: { type: 'boolean' },
    panelCount: { type: 'integer', minimum: 0, maximum: 30 },
    passed: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
    regenerationGuidance: { type: 'string' },
  },
} as const;
