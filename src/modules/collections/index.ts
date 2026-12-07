// Public interface of the collections module (collections and folders).
export {
  assertCollectionInWorkspace,
  assertFolderInCollection,
  insertCollection,
  insertImportedFolders,
} from './collections.service.js';
export type { ImportedFolder } from './collections.service.js';
export {
  MAX_FOLDER_DEPTH,
  MAX_FOLDERS_PER_COLLECTION,
  MAX_REQUESTS_PER_COLLECTION,
} from './collections.constants.js';
export type { HttpMethodName } from './collections.types.js';
