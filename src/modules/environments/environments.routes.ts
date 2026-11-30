import { Router } from 'express';
import {
  getEnvironmentById,
  getEnvironments,
  patchEnvironment,
  postEnvironment,
  removeEnvironment,
} from './environments.handler.js';

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export const environmentsRouter = Router({ mergeParams: true });
environmentsRouter.get('/', getEnvironments);
environmentsRouter.post('/', postEnvironment);
environmentsRouter.get('/:environmentId', getEnvironmentById);
environmentsRouter.patch('/:environmentId', patchEnvironment);
environmentsRouter.delete('/:environmentId', removeEnvironment);
