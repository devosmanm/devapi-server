import type { RequestHandler } from 'express';
import { AppError } from '../shared/errors/app-error.js';
import { requireUuidParam } from '../shared/validation/ids.js';
import { requireWorkspaceMember } from '../modules/workspaces/index.js';

/**
 * Must run after requireAuth. The workspace ID in the URL is only a selector: it is accepted
 * only if the signed-in user is a member. Everything downstream reads `req.workspace`.
 */
export const requireWorkspace: RequestHandler = async (req, _res, next) => {
  if (!req.auth) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
    return;
  }
  const workspaceId = requireUuidParam(req.params['workspaceId'], 'Workspace');
  await requireWorkspaceMember(req.auth.userId, workspaceId);
  req.workspace = { id: workspaceId };
  next();
};

/** For handlers: the workspace the request has been authorized for. */
export function currentWorkspaceId(req: Parameters<RequestHandler>[0]): string {
  if (!req.workspace) throw new AppError(500, 'INTERNAL_ERROR', 'Something went wrong.');
  return req.workspace.id;
}
