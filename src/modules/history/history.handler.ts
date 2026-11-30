import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { AppError } from '../../shared/errors/app-error.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import { listHistoryQuerySchema } from './history.schema.js';
import { clearHistory, deleteHistoryEntry, listHistory } from './history.service.js';

// The user comes from the verified session, the workspace from requireWorkspace: never the browser.
function scopeOf(req: Parameters<RequestHandler>[0]) {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  return { workspaceId: currentWorkspaceId(req), userId: req.auth.userId };
}

export const getHistory: RequestHandler = async (req, res) => {
  const query = listHistoryQuerySchema.parse(req.query);
  res.status(200).json({ data: await listHistory(scopeOf(req), query) });
};

export const removeHistoryEntry: RequestHandler = async (req, res) => {
  await deleteHistoryEntry(scopeOf(req), requireUuidParam(req.params['runId'], 'History entry'));
  res.status(204).end();
};

export const removeAllHistory: RequestHandler = async (req, res) => {
  await clearHistory(scopeOf(req));
  res.status(204).end();
};
