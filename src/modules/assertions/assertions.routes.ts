import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { createAssertionsHandlers } from './assertions.handler.js';
import type { AssertionsService } from './assertions.service.js';

const ONE_MINUTE_MS = 60 * 1000;

// Mounted under /api/v1/workspaces/:workspaceId/requests, after requireAuth and requireWorkspace.
export function createAssertionsRouter(
  service: AssertionsService,
  options: { rateLimitPerMinute: number },
): Router {
  const router = Router({ mergeParams: true });
  const handlers = createAssertionsHandlers(service);

  // A test sends a real request, so it shares the execution rate limit's size (per user).
  const perUserLimiter = createRateLimiter({
    windowMs: ONE_MINUTE_MS,
    limit: options.rateLimitPerMinute,
    key: (req) => req.auth?.userId ?? 'anonymous',
  });

  router.get('/:requestId/assertions', handlers.get);
  router.put('/:requestId/assertions', handlers.put);
  router.post('/:requestId/test', perUserLimiter, handlers.test);
  return router;
}
