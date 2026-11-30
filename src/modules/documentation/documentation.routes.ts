import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import {
  getExport,
  getProjectById,
  getProjects,
  getRevision,
  patchProject,
  postCheck,
  postProject,
  postRevision,
  removeProject,
} from './documentation.handler.js';

const ONE_MINUTE_MS = 60 * 1000;

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export function createDocumentationRouter(options: { importsPerMinute: number }): Router {
  const router = Router({ mergeParams: true });

  // Reading and validating a large document costs CPU, so it is limited per user.
  const perUserImports = createRateLimiter({
    windowMs: ONE_MINUTE_MS,
    limit: options.importsPerMinute,
    key: (req) => req.auth?.userId ?? 'anonymous',
  });

  router.get('/', getProjects);
  router.post('/', perUserImports, postProject);
  // "check" is a fixed word, so it must come before "/:projectId".
  router.post('/check', perUserImports, postCheck);
  router.get('/:projectId', getProjectById);
  router.patch('/:projectId', patchProject);
  router.delete('/:projectId', removeProject);
  router.post('/:projectId/revisions', perUserImports, postRevision);
  router.get('/:projectId/revisions/:version', getRevision);
  router.get('/:projectId/export', getExport);
  return router;
}
