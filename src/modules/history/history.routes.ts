import { Router } from 'express';
import { getHistory, removeAllHistory, removeHistoryEntry } from './history.handler.js';

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export const historyRouter = Router({ mergeParams: true });
historyRouter.get('/', getHistory);
historyRouter.delete('/', removeAllHistory);
historyRouter.delete('/:runId', removeHistoryEntry);
