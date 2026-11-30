import { Router } from 'express';
import {
  getCollectionById,
  listCollections,
  patchCollection,
  patchFolder,
  postCollection,
  postFolder,
  putFolderOrder,
  removeCollection,
  removeFolder,
} from './collections.handler.js';

// Mounted under /api/v1/workspaces/:workspaceId, after requireAuth and requireWorkspace.
export const collectionsRouter = Router({ mergeParams: true });
collectionsRouter.get('/', listCollections);
collectionsRouter.post('/', postCollection);
collectionsRouter.get('/:collectionId', getCollectionById);
collectionsRouter.patch('/:collectionId', patchCollection);
collectionsRouter.delete('/:collectionId', removeCollection);
collectionsRouter.post('/:collectionId/folders', postFolder);

export const foldersRouter = Router({ mergeParams: true });
foldersRouter.put('/order', putFolderOrder);
foldersRouter.patch('/:folderId', patchFolder);
foldersRouter.delete('/:folderId', removeFolder);
