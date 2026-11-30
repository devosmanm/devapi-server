import type { RequestHandler } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../shared/errors/app-error.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence for cookie authentication, on top of SameSite=Lax cookies.
 * Browsers always send an Origin header on cross-site state-changing requests, so every
 * POST/PUT/PATCH/DELETE must come from our own front-end origin.
 */
export const requireTrustedOrigin: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }
  if (req.get('Origin') !== env.APP_ORIGIN) {
    next(new AppError(403, 'FORBIDDEN', 'Request origin is not allowed.'));
    return;
  }
  next();
};
