// Pure functions for the folder hierarchy rules. They work on a flat list of folders, so they can
// be tested without a database. The services call them inside a transaction that holds a lock
// on the collection, so the list cannot change underneath them.

export type FolderRef = { id: string; parentFolderId: string | null };

function indexById(folders: readonly FolderRef[]): Map<string, FolderRef> {
  return new Map(folders.map((folder) => [folder.id, folder]));
}

/** A folder directly inside the collection has depth 1. Returns 0 for an unknown folder. */
export function folderDepth(folders: readonly FolderRef[], folderId: string): number {
  const byId = indexById(folders);
  let depth = 0;
  let current = byId.get(folderId);
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) return Number.POSITIVE_INFINITY; // existing cycle: treat as too deep
    seen.add(current.id);
    depth += 1;
    current = current.parentFolderId ? byId.get(current.parentFolderId) : undefined;
  }
  return depth;
}

/** Number of levels in the subtree rooted at folderId, counting the folder itself (a leaf is 1). */
export function subtreeHeight(folders: readonly FolderRef[], folderId: string): number {
  const childrenOf = new Map<string, string[]>();
  for (const folder of folders) {
    if (folder.parentFolderId) {
      const list = childrenOf.get(folder.parentFolderId) ?? [];
      list.push(folder.id);
      childrenOf.set(folder.parentFolderId, list);
    }
  }

  let height = 0;
  let level = [folderId];
  const seen = new Set<string>();
  while (level.length > 0) {
    height += 1;
    const next: string[] = [];
    for (const id of level) {
      if (seen.has(id)) continue;
      seen.add(id);
      next.push(...(childrenOf.get(id) ?? []));
    }
    level = next;
  }
  return height;
}

/** True if candidateId is folderId itself or anywhere below it. Used to block moves that make a loop. */
export function isSelfOrDescendant(
  folders: readonly FolderRef[],
  folderId: string,
  candidateId: string,
): boolean {
  const byId = indexById(folders);
  const seen = new Set<string>();
  let current = byId.get(candidateId);
  while (current && !seen.has(current.id)) {
    if (current.id === folderId) return true;
    seen.add(current.id);
    current = current.parentFolderId ? byId.get(current.parentFolderId) : undefined;
  }
  return false;
}
