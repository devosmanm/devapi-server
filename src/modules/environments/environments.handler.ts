import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import { createEnvironmentSchema, updateEnvironmentSchema } from './environments.schema.js';
import {
  createEnvironment,
  deleteEnvironment,
  getEnvironment,
  listEnvironments,
  updateEnvironment,
} from './environments.service.js';

const environmentId = (req: Parameters<RequestHandler>[0]) =>
  requireUuidParam(req.params['environmentId'], 'Environment');

export const getEnvironments: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await listEnvironments(currentWorkspaceId(req)) });
};

export const postEnvironment: RequestHandler = async (req, res) => {
  const input = createEnvironmentSchema.parse(req.body);
  res.status(201).json({ data: await createEnvironment(currentWorkspaceId(req), input) });
};

export const getEnvironmentById: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await getEnvironment(currentWorkspaceId(req), environmentId(req)) });
};

export const patchEnvironment: RequestHandler = async (req, res) => {
  const input = updateEnvironmentSchema.parse(req.body);
  res
    .status(200)
    .json({ data: await updateEnvironment(currentWorkspaceId(req), environmentId(req), input) });
};

export const removeEnvironment: RequestHandler = async (req, res) => {
  await deleteEnvironment(currentWorkspaceId(req), environmentId(req));
  res.status(204).end();
};
