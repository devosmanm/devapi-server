import type { RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { updateWorkspaceSchema, workspaceParamsSchema } from './workspaces.schema.js';
import {
  listWorkspacesForUser,
  renameWorkspace,
  requireWorkspaceMember,
} from './workspaces.service.js';

function currentUserId(req: Parameters<RequestHandler>[0]): string {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  return req.auth.userId;
}

export const listWorkspaces: RequestHandler = async (req, res) => {
  const workspaces = await listWorkspacesForUser(currentUserId(req));
  res.status(200).json({ data: workspaces });
};

export const getWorkspace: RequestHandler = async (req, res) => {
  const parsed = workspaceParamsSchema.safeParse(req.params);
  // A malformed ID gets the same answer as an unknown one.
  if (!parsed.success) throw new AppError(404, 'NOT_FOUND', 'Workspace not found.');

  const workspace = await requireWorkspaceMember(currentUserId(req), parsed.data.workspaceId);
  res.status(200).json({ data: workspace });
};

export const patchWorkspace: RequestHandler = async (req, res) => {
  const parsed = workspaceParamsSchema.safeParse(req.params);
  if (!parsed.success) throw new AppError(404, 'NOT_FOUND', 'Workspace not found.');
  const input = updateWorkspaceSchema.parse(req.body);
  const workspace = await renameWorkspace(currentUserId(req), parsed.data.workspaceId, input.name);
  res.status(200).json({ data: workspace });
};
