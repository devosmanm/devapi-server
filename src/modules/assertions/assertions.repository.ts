import type { AssertionOperator, AssertionType, Prisma } from '../../generated/prisma/client.js';
import type { Db } from '../../infrastructure/database/prisma.js';

/** Scoped through the request's collection, so another workspace's request has no assertions here. */
export function findAssertions(db: Db, workspaceId: string, requestId: string) {
  return db.testAssertion.findMany({
    where: { savedRequestId: requestId, savedRequest: { collection: { workspaceId } } },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    take: 200,
    select: {
      id: true,
      type: true,
      operator: true,
      target: true,
      expectedValue: true,
      enabled: true,
      sortOrder: true,
    },
  });
}

export function requestExistsInWorkspace(db: Db, workspaceId: string, requestId: string) {
  return db.savedRequest.findFirst({
    where: { id: requestId, collection: { workspaceId } },
    select: { id: true },
  });
}

export async function lockRequestRow(db: Db, requestId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "SavedRequest" WHERE id = ${requestId}::uuid FOR UPDATE`;
}

export type NewAssertionRow = {
  savedRequestId: string;
  sortOrder: number;
  type: AssertionType;
  operator: AssertionOperator;
  target: string;
  expectedValue: Prisma.InputJsonValue | typeof Prisma.JsonNull | typeof Prisma.DbNull;
  enabled: boolean;
};

export function deleteAssertionsOf(db: Db, requestId: string) {
  return db.testAssertion.deleteMany({ where: { savedRequestId: requestId } });
}

export function createAssertionRows(db: Db, rows: NewAssertionRow[]) {
  return db.testAssertion.createMany({ data: rows });
}
