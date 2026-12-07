import { prisma, TRANSACTION_OPTIONS } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { insertCollection, insertImportedFolders } from '../collections/index.js';
import { insertImportedRequests } from '../requests/index.js';
import { convertPostman } from './postman-converter.js';

export type ImportResultDto = {
  collection: { id: string; name: string };
  folderCount: number;
  requestCount: number;
  variables: string[];
  warnings: string[];
};

/**
 * Imports a Postman collection as a new collection of this workspace. All of it is saved or none
 * of it: a failure part-way never leaves a half-imported collection behind.
 */
export async function importPostmanCollection(
  workspaceId: string,
  file: unknown,
): Promise<ImportResultDto> {
  const converted = convertPostman(file);
  if (!converted.ok) throw new AppError(422, converted.code, converted.message);
  const { plan } = converted;

  const collection = await prisma.$transaction(async (tx) => {
    const created = await insertCollection(tx, workspaceId, {
      name: plan.name,
      description: plan.description,
    });
    await insertImportedFolders(tx, created.id, plan.folders);
    await insertImportedRequests(tx, created.id, plan.requests);
    return created;
  }, TRANSACTION_OPTIONS);

  return {
    collection: { id: collection.id, name: collection.name },
    folderCount: plan.folders.length,
    requestCount: plan.requests.length,
    variables: plan.variables,
    warnings: plan.warnings,
  };
}
