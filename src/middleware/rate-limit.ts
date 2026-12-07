import type { Request, RequestHandler, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../shared/errors/app-error.js';

type LimiterOptions = {
  windowMs: number;
  limit: number;
  /** What to count by. Defaults to the client IP address. */
  key?: (req: Request) => string;
  /** Requests this limiter leaves alone. */
  skip?: (req: Request) => boolean;
  /** Count only the requests that were answered with this status, for example 401. */
  countOnlyStatus?: number;
};

/**
 * In-memory limiter. Fine for a single server process.
 * If we ever run several instances, move the counters to a shared store.
 */
export function createRateLimiter({
  windowMs,
  limit,
  key,
  skip,
  countOnlyStatus,
}: LimiterOptions): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(key ? { keyGenerator: (req: Request) => key(req) } : {}),
    ...(skip ? { skip: (req: Request) => skip(req) } : {}),
    // A request is counted when it arrives (so parallel guesses cannot slip past) and given back
    // afterwards unless it ended with that status.
    ...(countOnlyStatus
      ? {
          skipSuccessfulRequests: true,
          requestWasSuccessful: (_req: Request, res: Response) =>
            res.statusCode !== countOnlyStatus,
        }
      : {}),
    handler: (_req, _res, next) => {
      next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.'));
    },
  });
}
