import type { RequestHandler } from 'express';
import { currentWorkspaceId } from '../../middleware/require-workspace.js';
import { requireUuidParam } from '../../shared/validation/ids.js';
import {
  createCollectionSchema,
  createFolderSchema,
  setFolderOrderSchema,
  updateCollectionSchema,
  updateFolderSchema,
} from './collections.schema.js';
import {
  createCollection,
  deleteCollection,
  getCollection,
  listCollectionTree,
  updateCollection,
} from './collections.service.js';
import { createFolder, deleteFolder, setFolderOrder, updateFolder } from './folders.service.js';

const collectionId = (req: Parameters<RequestHandler>[0]) =>
  requireUuidParam(req.params['collectionId'], 'Collection');
const folderId = (req: Parameters<RequestHandler>[0]) =>
  requireUuidParam(req.params['folderId'], 'Folder');

export const listCollections: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await listCollectionTree(currentWorkspaceId(req)) });
};

export const postCollection: RequestHandler = async (req, res) => {
  const input = createCollectionSchema.parse(req.body);
  res.status(201).json({ data: await createCollection(currentWorkspaceId(req), input) });
};

export const getCollectionById: RequestHandler = async (req, res) => {
  res.status(200).json({ data: await getCollection(currentWorkspaceId(req), collectionId(req)) });
};

export const patchCollection: RequestHandler = async (req, res) => {
  const input = updateCollectionSchema.parse(req.body);
  res
    .status(200)
    .json({ data: await updateCollection(currentWorkspaceId(req), collectionId(req), input) });
};

export const removeCollection: RequestHandler = async (req, res) => {
  await deleteCollection(currentWorkspaceId(req), collectionId(req));
  res.status(204).end();
};

export const postFolder: RequestHandler = async (req, res) => {
  const input = createFolderSchema.parse(req.body);
  res
    .status(201)
    .json({ data: await createFolder(currentWorkspaceId(req), collectionId(req), input) });
};

export const patchFolder: RequestHandler = async (req, res) => {
  const input = updateFolderSchema.parse(req.body);
  res.status(200).json({ data: await updateFolder(currentWorkspaceId(req), folderId(req), input) });
};

export const putFolderOrder: RequestHandler = async (req, res) => {
  const input = setFolderOrderSchema.parse(req.body);
  res.status(200).json({ data: await setFolderOrder(currentWorkspaceId(req), input) });
};

export const removeFolder: RequestHandler = async (req, res) => {
  await deleteFolder(currentWorkspaceId(req), folderId(req));
  res.status(204).end();
};
