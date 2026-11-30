import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { AppError } from '../../shared/errors/app-error.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import { replaceAssertionsSchema, runTestSchema } from './assertions.schema.js';
import type { AssertionsService } from './assertions.service.js';

type Req = Parameters<RequestHandler>[0];
const requestId = (req: Req) => requireUuidParam(req.params['requestId'], 'Request');

export function createAssertionsHandlers(service: AssertionsService) {
  const get: RequestHandler = async (req, res) => {
    res.status(200).json({ data: await service.list(currentWorkspaceId(req), requestId(req)) });
  };

  const put: RequestHandler = async (req, res) => {
    const input = replaceAssertionsSchema.parse(req.body);
    res
      .status(200)
      .json({ data: await service.replace(currentWorkspaceId(req), requestId(req), input) });
  };

  const test: RequestHandler = async (req, res) => {
    if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    const input = runTestSchema.parse(req.body ?? {});

    // If the browser goes away, stop the outbound request too.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const data = await service.runTest({
      workspaceId: currentWorkspaceId(req),
      userId: req.auth.userId,
      requestId: requestId(req),
      input,
      signal: controller.signal,
    });
    res.status(200).json({ data });
  };

  return { get, put, test };
}
