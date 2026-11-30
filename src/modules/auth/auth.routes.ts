import { Router } from 'express';
import { env } from '../../config/env.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { login, logout, me, putPassword, register } from './auth.handler.js';

export const authRouter = Router();

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const credentialLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: env.AUTH_RATE_LIMIT_MAX,
});

authRouter.post('/register', credentialLimiter, register);
authRouter.post('/login', credentialLimiter, login);
authRouter.post('/logout', logout);
authRouter.get('/me', requireAuth, me);
// Guessing the current password is rate limited like signing in.
authRouter.put('/password', requireAuth, credentialLimiter, putPassword);
