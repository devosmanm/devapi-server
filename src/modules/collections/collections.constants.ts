// Limits that keep lists, trees and queries bounded. PROPOSED defaults: see docs/tasks.md.
export const MAX_COLLECTIONS_PER_WORKSPACE = 50;
export const MAX_FOLDERS_PER_COLLECTION = 200;
export const MAX_REQUESTS_PER_COLLECTION = 500;
/** A folder directly inside a collection has depth 1. */
export const MAX_FOLDER_DEPTH = 5;
