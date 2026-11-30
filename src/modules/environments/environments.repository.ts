import type { Prisma } from '../../generated/prisma/client.js';
import type { Db } from '../../infrastructure/database/prisma.js';

const variableFields = {
  id: true,
  key: true,
  value: true,
  isSecret: true,
  secretEnvelope: true,
  sortOrder: true,
  createdAt: true,
} as const;

/** Scoped by workspace, so an environment of another workspace is simply not found. */
export function findEnvironmentInWorkspace(db: Db, workspaceId: string, environmentId: string) {
  return db.environment.findFirst({
    where: { id: environmentId, workspaceId },
    select: {
      id: true,
      name: true,
      createdAt: true,
      updatedAt: true,
      variables: { select: variableFields, orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] },
    },
  });
}

export function findEnvironmentSummaries(db: Db, workspaceId: string) {
  return db.environment.findMany({
    where: { workspaceId },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true, updatedAt: true, _count: { select: { variables: true } } },
  });
}

export function countEnvironments(db: Db, workspaceId: string) {
  return db.environment.count({ where: { workspaceId } });
}

export function findEnvironmentByName(db: Db, workspaceId: string, name: string) {
  return db.environment.findFirst({
    where: { workspaceId, name: { equals: name, mode: 'insensitive' } },
    select: { id: true },
  });
}

export function createEnvironmentRow(db: Db, workspaceId: string, name: string) {
  return db.environment.create({ data: { workspaceId, name }, select: { id: true } });
}

export function renameEnvironmentRow(db: Db, environmentId: string, name: string) {
  return db.environment.update({
    where: { id: environmentId },
    data: { name },
    select: { id: true },
  });
}

/** Marks the environment as changed (its variables were replaced). */
export function touchEnvironmentRow(db: Db, environmentId: string) {
  return db.environment.update({
    where: { id: environmentId },
    data: { updatedAt: new Date() },
    select: { id: true },
  });
}

export function deleteEnvironmentRow(db: Db, environmentId: string) {
  return db.environment.delete({ where: { id: environmentId }, select: { id: true } });
}

export type NewVariableRow = {
  id: string;
  environmentId: string;
  key: string;
  value: string;
  isSecret: boolean;
  secretEnvelope: Prisma.InputJsonValue | typeof Prisma.DbNull;
  sortOrder: number;
  createdAt: Date;
};

export function deleteVariablesOf(db: Db, environmentId: string) {
  return db.environmentVariable.deleteMany({ where: { environmentId } });
}

export function createVariableRows(db: Db, rows: NewVariableRow[]) {
  return db.environmentVariable.createMany({ data: rows });
}

export async function lockEnvironmentRow(db: Db, environmentId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM "Environment" WHERE id = ${environmentId}::uuid FOR UPDATE`;
}
