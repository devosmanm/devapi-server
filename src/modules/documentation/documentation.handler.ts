import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { AppError } from '../../shared/errors/app-error.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import {
  checkDocumentSchema,
  createProjectSchema,
  createRevisionSchema,
  exportQuerySchema,
  updateProjectSchema,
} from './documentation.schema.js';
import {
  addRevision,
  checkDocument,
  createProject,
  deleteProject,
  exportRevision,
  getProject,
  getRevisionDetail,
  listProjects,
  updateProject,
} from './documentation.service.js';

type Req = Parameters<RequestHandler>[0];
const projectId = (req: Req) => requireUuidParam(req.params['projectId'], 'Documentation project');
// A malformed version number is the same "not found" as an unknown one.
const versionParam = (req: Req) => {
  const value = Number(req.params['version']);
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new AppError(404, 'NOT_FOUND', 'Revision not found.');
  }
  return value;
};
// The user comes from the verified session, never from the request.
const userId = (req: Req) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  return req.auth.userId;
};

export const getProjects: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await listProjects(currentWorkspaceId(req)) });
};

export const postProject: RequestHandler = async (req, res) => {
  const input = createProjectSchema.parse(req.body);
  res.status(201).json({ data: await createProject(currentWorkspaceId(req), userId(req), input) });
};

export const getProjectById: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await getProject(currentWorkspaceId(req), projectId(req)) });
};

export const patchProject: RequestHandler = async (req, res) => {
  const input = updateProjectSchema.parse(req.body);
  res
    .status(200)
    .json({ data: await updateProject(currentWorkspaceId(req), projectId(req), input) });
};

export const removeProject: RequestHandler = async (req, res) => {
  await deleteProject(currentWorkspaceId(req), projectId(req));
  res.status(204).end();
};

export const postCheck: RequestHandler = async (req, res) => {
  // Needs a signed-in workspace member (the router enforces it) but saves nothing.
  const input = checkDocumentSchema.parse(req.body);
  res.status(200).json({ data: await checkDocument(input) });
};

export const postRevision: RequestHandler = async (req, res) => {
  const input = createRevisionSchema.parse(req.body);
  res
    .status(201)
    .json({ data: await addRevision(currentWorkspaceId(req), userId(req), projectId(req), input) });
};

export const getRevision: RequestHandler = async (req, res) => {
  res.status(200).json({
    data: await getRevisionDetail(currentWorkspaceId(req), projectId(req), versionParam(req)),
  });
};

export const getExport: RequestHandler = async (req, res) => {
  const query = exportQuerySchema.parse(req.query);
  const file = await exportRevision(currentWorkspaceId(req), projectId(req), query);
  res
    .status(200)
    .set({
      'Content-Type': file.contentType,
      // The filename is built from letters, digits and dashes only (see the service).
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Cache-Control': 'no-store',
    })
    .send(file.body);
};
