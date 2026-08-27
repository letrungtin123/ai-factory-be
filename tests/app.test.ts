import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('HTTP application', () => {
  const app = createApp();

  it('reports liveness without external dependencies', async () => {
    const response = await request(app).get('/health/live');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toBeTypeOf('string');
  });

  it('protects asset metadata routes with an httpOnly session cookie', async () => {
    const response = await request(app).get('/api/v1/assets');

    expect(response.status).toBe(401);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.title).toBe('AUTHENTICATION_REQUIRED');
  });

  it('protects project listing routes with an httpOnly session cookie', async () => {
    const response = await request(app).get('/api/v1/content-projects');

    expect(response.status).toBe(401);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.title).toBe('AUTHENTICATION_REQUIRED');
  });

  it('returns RFC 9457 style details for unknown routes', async () => {
    const response = await request(app).get('/missing');

    expect(response.status).toBe(404);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.title).toBe('ROUTE_NOT_FOUND');
  });
});
