import type { Request, RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../shared/errors/app-error.js';

type LimiterOptions = {
  windowMs: number;
  limit: number;
  /** What to count by. Defaults to the client IP address. */
  key?: (req: Request) => string;
};

/**
 * In-memory limiter. Fine for a single server process.
 * If we ever run several instances, move the counters to a shared store.
 */
export function createRateLimiter({ windowMs, limit, key }: LimiterOptions): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(key ? { keyGenerator: (req: Request) => key(req) } : {}),
    handler: (_req, _res, next) => {
      next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.'));
    },
  });
}
