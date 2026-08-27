import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeSignedCursor, encodeSignedCursor } from '../src/shared/pagination/signed-cursor.js';

const cursorSchema = z.object({
  version: z.literal(1),
  resource: z.literal('test'),
  userId: z.string().uuid(),
  id: z.string().uuid(),
});

describe('signed cursors', () => {
  it('round-trips a valid cursor payload', () => {
    const payload = {
      version: 1 as const,
      resource: 'test' as const,
      userId: 'bceb70c6-551b-4e19-a0a6-c995ea9751bc',
      id: 'bceb70c6-551b-4e19-a0a6-c995ea9751bc',
    };
    const cursor = encodeSignedCursor(payload, 'test-cursor-secret-32-characters-long');

    expect(
      decodeSignedCursor(
        cursor,
        cursorSchema,
        'test-cursor-secret-32-characters-long',
        'INVALID_CURSOR',
      ),
    ).toEqual(payload);
  });

  it('rejects a tampered cursor', () => {
    const cursor = encodeSignedCursor(
      {
        version: 1 as const,
        resource: 'test' as const,
        userId: 'bceb70c6-551b-4e19-a0a6-c995ea9751bc',
        id: 'bceb70c6-551b-4e19-a0a6-c995ea9751bc',
      },
      'test-cursor-secret-32-characters-long',
    );
    const [payload, signature] = cursor.split('.');
    const tampered = `${payload}x.${signature}`;

    expect(() =>
      decodeSignedCursor(
        tampered,
        cursorSchema,
        'test-cursor-secret-32-characters-long',
        'INVALID_CURSOR',
      ),
    ).toThrow('cursor is invalid');
  });
});
