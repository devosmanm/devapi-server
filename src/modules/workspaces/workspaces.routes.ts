import express, { Router, type RequestHandler } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { JSON_LIMIT_AUTH } from '../../shared/limits.js';
import { getWorkspace, listWorkspaces, patchWorkspace } from './workspaces.handler.js';

/** `requireVerified` keeps accounts with an unconfirmed address out. */
export function createWorkspacesRouter(requireVerified: RequestHandler): Router {
  const router = Router();

  // The checks are applied per route (not router-wide) so requests for nested resources such as
  // /:workspaceId/collections pass through without a second session lookup.
  router.get('/', requireAuth, requireVerified, listWorkspaces);
  router.get('/:workspaceId', requireAuth, requireVerified, getWorkspace);
  // The body is read only after the user is signed in, and only up to a small limit.
  router.patch(
    '/:workspaceId',
    requireAuth,
    requireVerified,
    express.json({ limit: JSON_LIMIT_AUTH }),
    patchWorkspace,
  );
  return router;
}
