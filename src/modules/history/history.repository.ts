import type { HttpMethod, RunOutcome } from '../../generated/prisma/client.js';
import type { Db } from '../../infrastructure/database/prisma.js';
import type { Cursor } from './history.cursor.js';

const runFields = {
  id: true,
  savedRequestId: true,
  requestName: true,
  method: true,
  url: true,
  outcome: true,
  statusCode: true,
  durationMs: true,
  responseBytes: true,
  bodyTruncated: true,
  errorCode: true,
  redirectCount: true,
  createdAt: true,
} as const;

type Scope = { workspaceId: string; userId: string };

export type NewRunRow = {
  workspaceId: string;
  createdById: string;
  savedRequestId: string | null;
  requestName: string;
  method: HttpMethod;
  url: string;
  outcome: RunOutcome;
  statusCode: number | null;
  durationMs: number;
  responseBytes: number | null;
  bodyTruncated: boolean;
  errorCode: string | null;
  redirectCount: number;
};

export function createRunRow(db: Db, data: NewRunRow) {
  return db.requestRun.create({ data, select: { id: true } });
}

/** Newest first. Always scoped to one workspace AND one user. */
export function findRuns(db: Db, scope: Scope, take: number, after: Cursor | null) {
  return db.requestRun.findMany({
    where: {
      workspaceId: scope.workspaceId,
      createdById: scope.userId,
      ...(after
        ? {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
    select: runFields,
  });
}

export async function deleteRun(db: Db, scope: Scope, runId: string): Promise<number> {
  const result = await db.requestRun.deleteMany({
    where: { id: runId, workspaceId: scope.workspaceId, createdById: scope.userId },
  });
  return result.count;
}

export async function deleteAllRuns(db: Db, scope: Scope): Promise<number> {
  const result = await db.requestRun.deleteMany({
    where: { workspaceId: scope.workspaceId, createdById: scope.userId },
  });
  return result.count;
}

/** Deletes runs older than the cutoff, and anything beyond the newest `keep` runs. */
export async function pruneRuns(
  db: Db,
  scope: Scope,
  rules: { olderThan: Date; keep: number },
): Promise<void> {
  const owner = { workspaceId: scope.workspaceId, createdById: scope.userId };
  await db.requestRun.deleteMany({ where: { ...owner, createdAt: { lt: rules.olderThan } } });
  // The newest `keep` rows stay: find the first row after them and delete it and everything older.
  const firstExcess = await db.requestRun.findFirst({
    where: owner,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: rules.keep,
    select: { createdAt: true, id: true },
  });
  if (!firstExcess) return;
  await db.requestRun.deleteMany({
    where: {
      ...owner,
      OR: [
        { createdAt: { lt: firstExcess.createdAt } },
        { createdAt: firstExcess.createdAt, id: { lte: firstExcess.id } },
      ],
    },
  });
}
