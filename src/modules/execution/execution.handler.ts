import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { AppError } from '../../shared/errors/app-error.js';
import { executionRequestSchema } from './execution.schema.js';
import type { ExecutionService } from './execution.service.js';

export function createExecutionHandler(service: ExecutionService): RequestHandler {
  return async (req, res) => {
    if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    const input = executionRequestSchema.parse(req.body);

    // If the browser goes away (tab closed, request cancelled), stop the outbound request too.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const result = await service.execute({
      userId: req.auth.userId, // identity from the session, never from the request
      workspaceId: currentWorkspaceId(req),
      input,
      signal: controller.signal,
    });
    res.status(200).json({ data: result });
  };
}
