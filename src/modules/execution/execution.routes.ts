import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { createExecutionHandler } from './execution.handler.js';
import type { ExecutionService } from './execution.service.js';

const ONE_MINUTE_MS = 60 * 1000;

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export function createExecutionRouter(
  service: ExecutionService,
  options: { rateLimitPerMinute: number },
): Router {
  const router = Router({ mergeParams: true });

  // Per user, not per IP: the point is to stop one account from flooding other people's servers.
  const perUserLimiter = createRateLimiter({
    windowMs: ONE_MINUTE_MS,
    limit: options.rateLimitPerMinute,
    key: (req) => req.auth?.userId ?? 'anonymous',
  });

  router.post('/', perUserLimiter, createExecutionHandler(service));
  return router;
}
