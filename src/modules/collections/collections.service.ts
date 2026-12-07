import {
  lockWorkspaceRow,
  prisma,
  TRANSACTION_OPTIONS,
  type Db,
} from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { buildCollectionTree } from './collection-tree.js';
import {
  MAX_COLLECTIONS_PER_WORKSPACE,
  MAX_FOLDERS_PER_COLLECTION,
} from './collections.constants.js';
import {
  countCollections,
  createCollectionRow,
  deleteCollectionRow,
  findCollectionInWorkspace,
  findCollectionsForTree,
  findFoldersForTree,
  findRequestSummariesForTree,
  nextCollectionSortOrder,
  updateCollectionRow,
} from './collections.repository.js';
import type { CreateCollectionInput, UpdateCollectionInput } from './collections.schema.js';
import type { CollectionDto, CollectionNodeDto } from './collections.types.js';
import { createFolderRows, findFolderInCollection } from './folders.repository.js';

type CollectionRow = NonNullable<Awaited<ReturnType<typeof findCollectionInWorkspace>>>;

export function toCollectionDto(row: CollectionRow): CollectionDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const collectionNotFound = () => new AppError(404, 'NOT_FOUND', 'Collection not found.');

/** Everything the sidebar needs in one call: collections with nested folders and requests. */
export async function listCollectionTree(workspaceId: string): Promise<CollectionNodeDto[]> {
  const [collections, folders, requests] = await Promise.all([
    findCollectionsForTree(prisma, workspaceId),
    findFoldersForTree(prisma, workspaceId),
    findRequestSummariesForTree(prisma, workspaceId),
  ]);
  return buildCollectionTree(collections, folders, requests);
}

/** Creates a collection inside the caller's transaction, enforcing the workspace limit. */
export async function insertCollection(
  tx: Db,
  workspaceId: string,
  input: CreateCollectionInput,
): Promise<CollectionDto> {
  // Lock the workspace so two simultaneous creates cannot both slip under the limit.
  await lockWorkspaceRow(tx, workspaceId);
  if ((await countCollections(tx, workspaceId)) >= MAX_COLLECTIONS_PER_WORKSPACE) {
    throw new AppError(
      422,
      'LIMIT_EXCEEDED',
      `A workspace can have at most ${MAX_COLLECTIONS_PER_WORKSPACE} collections.`,
    );
  }
  const row = await createCollectionRow(tx, {
    workspaceId,
    name: input.name,
    description: input.description ?? null,
    sortOrder: await nextCollectionSortOrder(tx, workspaceId),
  });
  return toCollectionDto(row);
}

export async function createCollection(
  workspaceId: string,
  input: CreateCollectionInput,
): Promise<CollectionDto> {
  return prisma.$transaction((tx) => insertCollection(tx, workspaceId, input), TRANSACTION_OPTIONS);
}

export type ImportedFolder = {
  id: string;
  parentFolderId: string | null;
  name: string;
  sortOrder: number;
};

/**
 * Saves a whole folder tree into a collection created in the SAME transaction (an import). Parents
 * come before their children in the list; the caller keeps the depth within the limit.
 */
export async function insertImportedFolders(
  tx: Db,
  collectionId: string,
  folders: readonly ImportedFolder[],
): Promise<void> {
  if (folders.length > MAX_FOLDERS_PER_COLLECTION) {
    throw new AppError(
      422,
      'LIMIT_EXCEEDED',
      `A collection can have at most ${MAX_FOLDERS_PER_COLLECTION} folders.`,
    );
  }
  if (folders.length === 0) return;
  await createFolderRows(
    tx,
    folders.map((folder) => ({ ...folder, collectionId })),
  );
}

export async function getCollection(
  workspaceId: string,
  collectionId: string,
): Promise<CollectionDto> {
  const row = await findCollectionInWorkspace(prisma, workspaceId, collectionId);
  if (!row) throw collectionNotFound();
  return toCollectionDto(row);
}

export async function updateCollection(
  workspaceId: string,
  collectionId: string,
  input: UpdateCollectionInput,
): Promise<CollectionDto> {
  const data = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
  };
  if ((await updateCollectionRow(prisma, workspaceId, collectionId, data)) === 0) {
    throw collectionNotFound();
  }
  return getCollection(workspaceId, collectionId);
}

/** Deletes the collection and, by database cascade, every folder and request inside it. */
export async function deleteCollection(workspaceId: string, collectionId: string): Promise<void> {
  if ((await deleteCollectionRow(prisma, workspaceId, collectionId)) === 0) {
    throw collectionNotFound();
  }
}

// ---- Public helpers for other modules (the requests module uses these) ----

/** Throws 404 unless the collection exists in this workspace. */
export async function assertCollectionInWorkspace(
  db: Db,
  workspaceId: string,
  collectionId: string,
): Promise<void> {
  if (!(await findCollectionInWorkspace(db, workspaceId, collectionId))) throw collectionNotFound();
}

/** Throws 404 unless the folder exists inside this collection. */
export async function assertFolderInCollection(
  db: Db,
  collectionId: string,
  folderId: string,
): Promise<void> {
  if (!(await findFolderInCollection(db, collectionId, folderId))) {
    throw new AppError(404, 'NOT_FOUND', 'Folder not found.');
  }
}
