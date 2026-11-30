import type { Prisma, SourceFormat } from '../../generated/prisma/client.js';
import type { Db } from '../../infrastructure/database/prisma.js';

// The document itself (a large JSON value) is selected only where it is needed.
const revisionSummaryFields = {
  id: true,
  version: true,
  openapiVersion: true,
  title: true,
  sourceFormat: true,
  sizeBytes: true,
  createdAt: true,
} as const;

/** Newest first, with the newest revision of each. Bounded: a workspace has few projects. */
export function findProjectSummaries(db: Db, workspaceId: string) {
  return db.documentationProject.findMany({
    where: { workspaceId },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    take: 100,
    select: {
      id: true,
      name: true,
      description: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { revisions: true } },
      revisions: { orderBy: { version: 'desc' }, take: 1, select: revisionSummaryFields },
    },
  });
}

/** Scoped by workspace, so a project of another workspace is simply not found. */
export function findProjectInWorkspace(db: Db, workspaceId: string, projectId: string) {
  return db.documentationProject.findFirst({
    where: { id: projectId, workspaceId },
    select: {
      id: true,
      name: true,
      description: true,
      createdAt: true,
      updatedAt: true,
      revisions: { orderBy: { version: 'desc' }, take: 100, select: revisionSummaryFields },
    },
  });
}

export function countProjects(db: Db, workspaceId: string) {
  return db.documentationProject.count({ where: { workspaceId } });
}

export function createProjectRow(
  db: Db,
  data: { workspaceId: string; name: string; description: string | null },
) {
  return db.documentationProject.create({ data, select: { id: true } });
}

export function updateProjectRow(
  db: Db,
  projectId: string,
  data: { name?: string; description?: string | null },
) {
  return db.documentationProject.update({ where: { id: projectId }, data, select: { id: true } });
}

export function touchProjectRow(db: Db, projectId: string) {
  return db.documentationProject.update({
    where: { id: projectId },
    data: { updatedAt: new Date() },
    select: { id: true },
  });
}

export function deleteProjectRow(db: Db, projectId: string) {
  return db.documentationProject.delete({ where: { id: projectId }, select: { id: true } });
}

export async function lockProjectRow(db: Db, projectId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "DocumentationProject" WHERE id = ${projectId}::uuid FOR UPDATE`;
}

export function countRevisions(db: Db, projectId: string) {
  return db.specRevision.count({ where: { projectId } });
}

export async function latestVersion(db: Db, projectId: string): Promise<number> {
  const result = await db.specRevision.aggregate({
    where: { projectId },
    _max: { version: true },
  });
  return result._max.version ?? 0;
}

export type NewRevisionRow = {
  projectId: string;
  version: number;
  openapiVersion: string;
  title: string;
  sourceFormat: SourceFormat;
  sizeBytes: number;
  documentJson: Prisma.InputJsonValue;
  createdById: string;
};

export function createRevisionRow(db: Db, data: NewRevisionRow) {
  return db.specRevision.create({ data, select: revisionSummaryFields });
}

/** One revision with its document. `version` undefined means the newest. Scoped by workspace. */
export function findRevision(db: Db, workspaceId: string, projectId: string, version?: number) {
  return db.specRevision.findFirst({
    where: { projectId, project: { workspaceId }, ...(version !== undefined ? { version } : {}) },
    orderBy: { version: 'desc' },
    select: { ...revisionSummaryFields, documentJson: true, project: { select: { name: true } } },
  });
}
