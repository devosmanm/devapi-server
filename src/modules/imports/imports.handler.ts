import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { postmanImportSchema } from './imports.schema.js';
import { importPostmanCollection } from './imports.service.js';

export const postPostmanImport: RequestHandler = async (req, res) => {
  const input = postmanImportSchema.parse(req.body);
  res
    .status(201)
    .json({ data: await importPostmanCollection(currentWorkspaceId(req), input.collection) });
};
