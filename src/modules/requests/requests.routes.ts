import { Router } from 'express';
import {
  getRequestById,
  patchRequest,
  postDuplicate,
  postRequest,
  putRequestOrder,
  removeRequest,
} from './requests.handler.js';

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export const requestsRouter = Router({ mergeParams: true });
requestsRouter.post('/', postRequest);
requestsRouter.put('/order', putRequestOrder);
requestsRouter.get('/:requestId', getRequestById);
requestsRouter.patch('/:requestId', patchRequest);
requestsRouter.delete('/:requestId', removeRequest);
requestsRouter.post('/:requestId/duplicate', postDuplicate);
