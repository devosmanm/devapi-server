import express, { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { JSON_LIMIT_AUTH } from '../../shared/limits.js';
import { getWorkspace, listWorkspaces, patchWorkspace } from './workspaces.handler.js';

export const workspacesRouter = Router();

// requireAuth is applied per route (not router-wide) so requests for nested resources such as
// /:workspaceId/collections pass through without a second session lookup.
workspacesRouter.get('/', requireAuth, listWorkspaces);
workspacesRouter.get('/:workspaceId', requireAuth, getWorkspace);
// The body is read only after the user is signed in, and only up to a small limit.
workspacesRouter.patch(
  '/:workspaceId',
  requireAuth,
  express.json({ limit: JSON_LIMIT_AUTH }),
  patchWorkspace,
);
