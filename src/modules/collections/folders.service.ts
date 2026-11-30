import {
  lockCollectionRow,
  prisma,
  TRANSACTION_OPTIONS,
} from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { sameIdSet } from '../../shared/validation/ids.js';
import { MAX_FOLDER_DEPTH, MAX_FOLDERS_PER_COLLECTION } from './collections.constants.js';
import { assertCollectionInWorkspace } from './collections.service.js';
import type {
  CreateFolderInput,
  SetFolderOrderInput,
  UpdateFolderInput,
} from './collections.schema.js';
import type { FolderDto } from './collections.types.js';
import { folderDepth, isSelfOrDescendant, subtreeHeight } from './folder-tree.js';
import {
  createFolderRow,
  deleteFolderRow,
  findFolderInCollection,
  findFolderInWorkspace,
  listFolderRefs,
  listSiblingFolderIds,
  nextFolderSortOrder,
  updateFolderRow,
  writeFolderOrder,
} from './folders.repository.js';

type FolderRow = NonNullable<Awaited<ReturnType<typeof findFolderInWorkspace>>>;

function toFolderDto(row: FolderRow): FolderDto {
  return {
    id: row.id,
    collectionId: row.collectionId,
    parentFolderId: row.parentFolderId,
    name: row.name,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const folderNotFound = () => new AppError(404, 'NOT_FOUND', 'Folder not found.');
const tooDeep = () =>
  new AppError(
    422,
    'LIMIT_EXCEEDED',
    `Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep.`,
  );

export async function createFolder(
  workspaceId: string,
  collectionId: string,
  input: CreateFolderInput,
): Promise<FolderDto> {
  return prisma.$transaction(async (tx) => {
    await assertCollectionInWorkspace(tx, workspaceId, collectionId);
    await lockCollectionRow(tx, collectionId);

    const refs = await listFolderRefs(tx, collectionId);
    if (refs.length >= MAX_FOLDERS_PER_COLLECTION) {
      throw new AppError(
        422,
        'LIMIT_EXCEEDED',
        `A collection can have at most ${MAX_FOLDERS_PER_COLLECTION} folders.`,
      );
    }

    const parentFolderId = input.parentFolderId ?? null;
    if (parentFolderId) {
      // refs only holds this collection's folders, so a folder from elsewhere is "not found".
      if (!refs.some((ref) => ref.id === parentFolderId)) throw folderNotFound();
      if (folderDepth(refs, parentFolderId) + 1 > MAX_FOLDER_DEPTH) throw tooDeep();
    }

    const row = await createFolderRow(tx, {
      collectionId,
      parentFolderId,
      name: input.name,
      sortOrder: await nextFolderSortOrder(tx, collectionId, parentFolderId),
    });
    return toFolderDto(row);
  }, TRANSACTION_OPTIONS);
}

export async function updateFolder(
  workspaceId: string,
  folderId: string,
  input: UpdateFolderInput,
): Promise<FolderDto> {
  return prisma.$transaction(async (tx) => {
    const folder = await findFolderInWorkspace(tx, workspaceId, folderId);
    if (!folder) throw folderNotFound();
    await lockCollectionRow(tx, folder.collectionId);

    const data: { name?: string; parentFolderId?: string | null; sortOrder?: number } = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;

    const wantsMove =
      input.parentFolderId !== undefined && input.parentFolderId !== folder.parentFolderId;
    if (wantsMove) {
      const newParentId = input.parentFolderId ?? null;
      const refs = await listFolderRefs(tx, folder.collectionId);

      if (newParentId !== null) {
        if (!refs.some((ref) => ref.id === newParentId)) throw folderNotFound();
        if (isSelfOrDescendant(refs, folder.id, newParentId)) {
          throw new AppError(
            422,
            'VALIDATION_ERROR',
            'A folder cannot be moved into itself or one of its own subfolders.',
          );
        }
      }
      const parentDepth = newParentId === null ? 0 : folderDepth(refs, newParentId);
      if (parentDepth + subtreeHeight(refs, folder.id) > MAX_FOLDER_DEPTH) throw tooDeep();

      data.parentFolderId = newParentId;
      // Unless the caller picked a position, the moved folder goes to the end of its new parent.
      if (data.sortOrder === undefined) {
        data.sortOrder = await nextFolderSortOrder(tx, folder.collectionId, newParentId);
      }
    }

    return toFolderDto(await updateFolderRow(tx, folder.id, data));
  }, TRANSACTION_OPTIONS);
}

/** Deletes the folder and, by database cascade, its subfolders and every request inside. */
export async function deleteFolder(workspaceId: string, folderId: string): Promise<void> {
  if ((await deleteFolderRow(prisma, workspaceId, folderId)) === 0) throw folderNotFound();
}

/**
 * Sets the order of all the folders in one place at once. The list must be exactly the folders
 * that are there now: if one was added, removed or moved meanwhile, nothing is changed and the
 * caller is told to reload. So a failure never leaves the order half-changed.
 */
export async function setFolderOrder(
  workspaceId: string,
  input: SetFolderOrderInput,
): Promise<{ ids: string[] }> {
  return prisma.$transaction(async (tx) => {
    await assertCollectionInWorkspace(tx, workspaceId, input.collectionId);
    await lockCollectionRow(tx, input.collectionId);
    if (
      input.parentFolderId &&
      !(await findFolderInCollection(tx, input.collectionId, input.parentFolderId))
    ) {
      throw folderNotFound();
    }
    const current = await listSiblingFolderIds(tx, input.collectionId, input.parentFolderId);
    if (!sameIdSet(current, input.ids)) {
      throw new AppError(
        409,
        'CONFLICT',
        'These folders changed since the list was loaded. Reload and try again.',
      );
    }
    await writeFolderOrder(tx, input.ids);
    return { ids: input.ids };
  }, TRANSACTION_OPTIONS);
}
