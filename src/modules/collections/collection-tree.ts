import type {
  CollectionNodeDto,
  FolderNodeDto,
  HttpMethodName,
  RequestSummaryDto,
} from './collections.types.js';

type CollectionRow = {
  id: string;
  name: string;
  description: string | null;
  sortOrder: number;
};
type FolderRow = {
  id: string;
  collectionId: string;
  parentFolderId: string | null;
  name: string;
  sortOrder: number;
};
type RequestRow = {
  id: string;
  collectionId: string;
  folderId: string | null;
  name: string;
  method: HttpMethodName;
  sortOrder: number;
};

const toSummary = (row: RequestRow): RequestSummaryDto => ({
  id: row.id,
  name: row.name,
  method: row.method,
  sortOrder: row.sortOrder,
});

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Turns flat database rows into the nested tree the sidebar shows. Input rows must already be
 * in display order; the order is preserved within each parent.
 */
export function buildCollectionTree(
  collections: readonly CollectionRow[],
  folders: readonly FolderRow[],
  requests: readonly RequestRow[],
): CollectionNodeDto[] {
  const foldersByParent = new Map<string, FolderRow[]>();
  const rootFoldersByCollection = new Map<string, FolderRow[]>();
  for (const folder of folders) {
    if (folder.parentFolderId) push(foldersByParent, folder.parentFolderId, folder);
    else push(rootFoldersByCollection, folder.collectionId, folder);
  }

  const requestsByFolder = new Map<string, RequestRow[]>();
  const rootRequestsByCollection = new Map<string, RequestRow[]>();
  for (const request of requests) {
    if (request.folderId) push(requestsByFolder, request.folderId, request);
    else push(rootRequestsByCollection, request.collectionId, request);
  }

  const buildFolder = (folder: FolderRow, depthGuard: number): FolderNodeDto => ({
    id: folder.id,
    name: folder.name,
    sortOrder: folder.sortOrder,
    // The guard stops runaway recursion if the data were ever corrupted into a loop.
    folders:
      depthGuard > 50
        ? []
        : (foldersByParent.get(folder.id) ?? []).map((child) => buildFolder(child, depthGuard + 1)),
    requests: (requestsByFolder.get(folder.id) ?? []).map(toSummary),
  });

  return collections.map((collection) => ({
    id: collection.id,
    name: collection.name,
    description: collection.description,
    sortOrder: collection.sortOrder,
    folders: (rootFoldersByCollection.get(collection.id) ?? []).map((f) => buildFolder(f, 1)),
    requests: (rootRequestsByCollection.get(collection.id) ?? []).map(toSummary),
  }));
}
