import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createRateLimiter } from './rate-limit.js';
import { errorHandler } from './error-handler.js';
import { requestId } from './request-id.js';

describe('createRateLimiter', () => {
  it('blocks requests over the limit with the standard 429 envelope', async () => {
    const app = express();
    app.use(requestId);
    app.post('/try', createRateLimiter({ windowMs: 60_000, limit: 2 }), (_req, res) => {
      res.status(200).json({ data: 'ok' });
    });
    app.use(errorHandler);

    expect((await request(app).post('/try')).status).toBe(200);
    expect((await request(app).post('/try')).status).toBe(200);
    const blocked = await request(app).post('/try');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });

  it('can count by a custom key, so each user has their own allowance', async () => {
    const app = express();
    app.use(requestId);
    app.post(
      '/try',
      createRateLimiter({
        windowMs: 60_000,
        limit: 2,
        key: (req) => String(req.headers['x-test-user']),
      }),
      (_req, res) => {
        res.status(200).json({ data: 'ok' });
      },
    );
    app.use(errorHandler);
    const as = (user: string) => request(app).post('/try').set('X-Test-User', user);

    expect((await as('alice')).status).toBe(200);
    expect((await as('alice')).status).toBe(200);
    expect((await as('alice')).status).toBe(429);
    // Bob comes from the same address but has his own allowance.
    expect((await as('bob')).status).toBe(200);
  });
});
