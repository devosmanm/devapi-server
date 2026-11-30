import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import {
  createRequestSchema,
  setRequestOrderSchema,
  updateRequestSchema,
} from './requests.schema.js';
import {
  createRequest,
  deleteRequest,
  duplicateRequest,
  getRequest,
  setRequestOrder,
  updateRequest,
} from './requests.service.js';

const requestId = (req: Parameters<RequestHandler>[0]) =>
  requireUuidParam(req.params['requestId'], 'Request');

export const postRequest: RequestHandler = async (req, res) => {
  const input = createRequestSchema.parse(req.body);
  res.status(201).json({ data: await createRequest(currentWorkspaceId(req), input) });
};

export const putRequestOrder: RequestHandler = async (req, res) => {
  const input = setRequestOrderSchema.parse(req.body);
  res.status(200).json({ data: await setRequestOrder(currentWorkspaceId(req), input) });
};

export const getRequestById: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await getRequest(currentWorkspaceId(req), requestId(req)) });
};

export const patchRequest: RequestHandler = async (req, res) => {
  const input = updateRequestSchema.parse(req.body);
  res
    .status(200)
    .json({ data: await updateRequest(currentWorkspaceId(req), requestId(req), input) });
};

export const removeRequest: RequestHandler = async (req, res) => {
  await deleteRequest(currentWorkspaceId(req), requestId(req));
  res.status(204).end();
};

export const postDuplicate: RequestHandler = async (req, res) => {
  res.status(201).json({ data: await duplicateRequest(currentWorkspaceId(req), requestId(req)) });
};
