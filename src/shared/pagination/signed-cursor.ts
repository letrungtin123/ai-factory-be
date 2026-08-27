import { createHmac, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';
import { AppError } from '../errors.js';

const invalidCursor = (code: string): AppError =>
  new AppError(422, code, 'The pagination cursor is invalid for this query');

export const encodeSignedCursor = <Payload extends Record<string, unknown>>(
  payload: Payload,
  secret: string,
): string => {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
};

export const decodeSignedCursor = <Payload>(
  cursor: string,
  schema: z.ZodType<Payload>,
  secret: string,
  errorCode: string,
): Payload => {
  const [encodedPayload, encodedSignature] = cursor.split('.');
  if (!encodedPayload || !encodedSignature) throw invalidCursor(errorCode);

  const expectedSignature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  const received = Buffer.from(encodedSignature, 'base64url');
  const expected = Buffer.from(expectedSignature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw invalidCursor(errorCode);
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    ) as unknown;
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw invalidCursor(errorCode);
    return parsed.data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidCursor(errorCode);
  }
};
