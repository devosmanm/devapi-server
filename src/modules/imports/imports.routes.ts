import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { postPostmanImport } from './imports.handler.js';

const ONE_MINUTE_MS = 60 * 1000;

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export function createImportsRouter(options: { importsPerMinute: number }): Router {
  const router = Router({ mergeParams: true });

  // One import can create hundreds of rows, so it is limited per user.
  const perUser = createRateLimiter({
    windowMs: ONE_MINUTE_MS,
    limit: options.importsPerMinute,
    key: (req) => req.auth?.userId ?? 'anonymous',
  });

  router.post('/postman', perUser, postPostmanImport);
  return router;
}
