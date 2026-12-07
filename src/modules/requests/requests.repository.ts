import type { Db } from '../../infrastructure/database/prisma.js';
import type { HttpMethod, Prisma } from '../../generated/prisma/client.js';

const requestFields = {
  id: true,
  collectionId: true,
  folderId: true,
  name: true,
  method: true,
  urlTemplate: true,
  description: true,
  configJson: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Scoped through the collection, so a request in another workspace is simply not found. */
export function findRequestInWorkspace(db: Db, workspaceId: string, requestId: string) {
  return db.savedRequest.findFirst({
    where: { id: requestId, collection: { workspaceId } },
    select: requestFields,
  });
}

export function countRequestsInCollection(db: Db, collectionId: string) {
  return db.savedRequest.count({ where: { collectionId } });
}

/** The IDs of the requests that sit directly in one place (a folder, or the top of a collection). */
export async function listSiblingRequestIds(
  db: Db,
  collectionId: string,
  folderId: string | null,
): Promise<string[]> {
  const rows = await db.savedRequest.findMany({
    where: { collectionId, folderId },
    select: { id: true },
    take: 1001,
  });
  return rows.map((row) => row.id);
}

/** Gives each request its position in the list (0, 1, 2 ...) with one statement. IDs are bound values. */
export async function writeRequestOrder(db: Db, ids: string[]): Promise<void> {
  const positions = ids.map((_, index) => index);
  await db.$executeRaw`
    UPDATE "SavedRequest" AS r
    SET "sortOrder" = v."position"
    FROM unnest(${ids}::uuid[], ${positions}::int[]) AS v("id", "position")
    WHERE r."id" = v."id"
  `;
}

export async function nextRequestSortOrder(
  db: Db,
  collectionId: string,
  folderId: string | null,
): Promise<number> {
  const result = await db.savedRequest.aggregate({
    where: { collectionId, folderId },
    _max: { sortOrder: true },
  });
  return (result._max.sortOrder ?? -1) + 1;
}

export type NewRequestRow = {
  collectionId: string;
  folderId: string | null;
  name: string;
  method: HttpMethod;
  urlTemplate: string;
  description: string | null;
  configJson: Prisma.InputJsonValue;
  sortOrder: number;
};

export function createRequestRow(db: Db, data: NewRequestRow) {
  return db.savedRequest.create({ data, select: requestFields });
}

export function createRequestRows(db: Db, data: NewRequestRow[]) {
  return db.savedRequest.createMany({ data });
}

export type RequestChanges = Partial<NewRequestRow>;

export function updateRequestRow(db: Db, requestId: string, data: RequestChanges) {
  return db.savedRequest.update({ where: { id: requestId }, data, select: requestFields });
}

export async function deleteRequestRow(db: Db, workspaceId: string, requestId: string) {
  const result = await db.savedRequest.deleteMany({
    where: { id: requestId, collection: { workspaceId } },
  });
  return result.count;
}
