import type { Db } from '../../infrastructure/database/prisma.js';
import {
  MAX_COLLECTIONS_PER_WORKSPACE,
  MAX_FOLDERS_PER_COLLECTION,
  MAX_REQUESTS_PER_COLLECTION,
} from './collections.constants.js';

const displayOrder = [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] as const;

const collectionFields = {
  id: true,
  name: true,
  description: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
} as const;

// ---- Tree (read-only projections for the sidebar). Every query is scoped to the workspace. ----

export function findCollectionsForTree(db: Db, workspaceId: string) {
  return db.collection.findMany({
    where: { workspaceId },
    orderBy: [...displayOrder],
    select: { id: true, name: true, description: true, sortOrder: true },
    take: MAX_COLLECTIONS_PER_WORKSPACE,
  });
}

export function findFoldersForTree(db: Db, workspaceId: string) {
  return db.folder.findMany({
    where: { collection: { workspaceId } },
    orderBy: [...displayOrder],
    select: { id: true, collectionId: true, parentFolderId: true, name: true, sortOrder: true },
    take: MAX_COLLECTIONS_PER_WORKSPACE * MAX_FOLDERS_PER_COLLECTION,
  });
}

/** Read-only summary of saved requests. The requests module owns writes to this table. */
export function findRequestSummariesForTree(db: Db, workspaceId: string) {
  return db.savedRequest.findMany({
    where: { collection: { workspaceId } },
    orderBy: [...displayOrder],
    select: {
      id: true,
      collectionId: true,
      folderId: true,
      name: true,
      method: true,
      sortOrder: true,
    },
    take: MAX_COLLECTIONS_PER_WORKSPACE * MAX_REQUESTS_PER_COLLECTION,
  });
}

// ---- Collections ----

export function countCollections(db: Db, workspaceId: string) {
  return db.collection.count({ where: { workspaceId } });
}

export async function nextCollectionSortOrder(db: Db, workspaceId: string): Promise<number> {
  const result = await db.collection.aggregate({
    where: { workspaceId },
    _max: { sortOrder: true },
  });
  return (result._max.sortOrder ?? -1) + 1;
}

export function createCollectionRow(
  db: Db,
  data: { workspaceId: string; name: string; description: string | null; sortOrder: number },
) {
  return db.collection.create({ data, select: collectionFields });
}

export function findCollectionInWorkspace(db: Db, workspaceId: string, collectionId: string) {
  return db.collection.findFirst({
    where: { id: collectionId, workspaceId },
    select: collectionFields,
  });
}

/** Returns how many rows matched (0 means not found in this workspace). */
export async function updateCollectionRow(
  db: Db,
  workspaceId: string,
  collectionId: string,
  data: { name?: string; description?: string | null; sortOrder?: number },
): Promise<number> {
  const result = await db.collection.updateMany({ where: { id: collectionId, workspaceId }, data });
  return result.count;
}

export async function deleteCollectionRow(
  db: Db,
  workspaceId: string,
  collectionId: string,
): Promise<number> {
  const result = await db.collection.deleteMany({ where: { id: collectionId, workspaceId } });
  return result.count;
}
