import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { SecretError, secretEnvelopeSchema } from '../../infrastructure/crypto/secrets.js';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import {
  lockWorkspaceRow,
  prisma,
  TRANSACTION_OPTIONS,
} from '../../infrastructure/database/prisma.js';
import { AppError, type FieldError } from '../../shared/errors/app-error.js';
import {
  MAX_ENVIRONMENTS_PER_WORKSPACE,
  MAX_VARIABLES_PER_ENVIRONMENT,
} from '../../shared/limits.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import type { ResolvedVariables } from '../../shared/variables.js';
import {
  countEnvironments,
  createEnvironmentRow,
  createVariableRows,
  deleteEnvironmentRow,
  deleteVariablesOf,
  findEnvironmentByName,
  findEnvironmentInWorkspace,
  findEnvironmentSummaries,
  lockEnvironmentRow,
  renameEnvironmentRow,
  touchEnvironmentRow,
  type NewVariableRow,
} from './environments.repository.js';
import type {
  CreateEnvironmentInput,
  UpdateEnvironmentInput,
  VariableInput,
} from './environments.schema.js';
import type { EnvironmentDto, EnvironmentSummaryDto, VariableDto } from './environments.types.js';

type EnvironmentRow = NonNullable<Awaited<ReturnType<typeof findEnvironmentInWorkspace>>>;
type VariableRow = EnvironmentRow['variables'][number];
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const notFound = () => new AppError(404, 'NOT_FOUND', 'Environment not found.');

function toDto(row: EnvironmentRow): EnvironmentDto {
  return {
    id: row.id,
    name: row.name,
    variables: row.variables.map((variable): VariableDto => ({
      id: variable.id,
      key: variable.key,
      // A secret's real value never leaves the server.
      value: variable.isSecret ? SECRET_MASK : variable.value,
      isSecret: variable.isSecret,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Turns the variables a client sent into rows to store.
 *
 * - A secret is encrypted; no readable copy is stored.
 * - The mask is only meaningful as "keep the secret I already have": it must come with the id of
 *   a variable of THIS environment that is stored as a secret. Anything else is refused, so the
 *   mask can never be stored as if it were a value, and a secret can never be revealed by
 *   switching it to a plain variable.
 * - A variable that is not in the list is deleted (the list replaces the old one).
 */
function buildRows(
  environmentId: string,
  incoming: readonly VariableInput[],
  existing: readonly VariableRow[],
): NewVariableRow[] {
  const known = new Map(existing.map((row) => [row.id, row]));
  const problems: FieldError[] = [];
  const usedKeys = new Set<string>();
  const usedIds = new Set<string>();

  const rows = incoming.map((variable, index): NewVariableRow => {
    const at = (part: 'key' | 'value') => `variables.${index}.${part}`;
    const before = variable.id !== undefined ? known.get(variable.id) : undefined;

    if (variable.id !== undefined && !before) {
      problems.push({
        field: at('key'),
        message: 'This variable is no longer available. Reload and try again.',
      });
    }
    if (variable.id !== undefined) {
      if (usedIds.has(variable.id)) problems.push({ field: at('key'), message: 'Listed twice.' });
      usedIds.add(variable.id);
    }
    if (usedKeys.has(variable.key)) {
      problems.push({
        field: at('key'),
        message: 'This name is already used in this environment.',
      });
    }
    usedKeys.add(variable.key);

    const id = before?.id ?? randomUUID();
    const base = {
      id,
      environmentId,
      key: variable.key,
      sortOrder: index,
      createdAt: before?.createdAt ?? new Date(),
    };

    if (variable.value === SECRET_MASK) {
      if (before?.isSecret && variable.isSecret && before.secretEnvelope !== null) {
        return {
          ...base,
          value: '',
          isSecret: true,
          secretEnvelope: before.secretEnvelope as Prisma.InputJsonValue,
        };
      }
      problems.push({
        field: at('value'),
        message: variable.isSecret
          ? 'Enter a value for this secret.'
          : 'Enter the value again: a hidden value cannot be shown.',
      });
      return { ...base, value: '', isSecret: false, secretEnvelope: Prisma.DbNull };
    }

    if (variable.isSecret) {
      const envelope = secrets.encrypt(variable.value, 'environment-variable');
      return { ...base, value: '', isSecret: true, secretEnvelope: envelope };
    }
    return { ...base, value: variable.value, isSecret: false, secretEnvelope: Prisma.DbNull };
  });

  if (problems.length > 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Some variables are not valid.', problems);
  }
  return rows;
}

async function replaceVariables(
  tx: Tx,
  environmentId: string,
  incoming: readonly VariableInput[],
  existing: readonly VariableRow[],
): Promise<void> {
  const rows = buildRows(environmentId, incoming, existing);
  // Delete and re-create with the same ids: renaming or swapping names in one save cannot trip
  // the unique rule, and a kept secret keeps its id.
  await deleteVariablesOf(tx, environmentId);
  if (rows.length > 0) await createVariableRows(tx, rows);
}

async function ensureNameFree(tx: Tx, workspaceId: string, name: string, exceptId?: string) {
  const clash = await findEnvironmentByName(tx, workspaceId, name);
  if (clash && clash.id !== exceptId) {
    throw new AppError(409, 'CONFLICT', 'An environment with this name already exists.', [
      { field: 'name', message: 'This name is already used.' },
    ]);
  }
}

export async function listEnvironments(workspaceId: string): Promise<EnvironmentSummaryDto[]> {
  const rows = await findEnvironmentSummaries(prisma, workspaceId);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    variableCount: row._count.variables,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function getEnvironment(
  workspaceId: string,
  environmentId: string,
): Promise<EnvironmentDto> {
  const row = await findEnvironmentInWorkspace(prisma, workspaceId, environmentId);
  if (!row) throw notFound();
  return toDto(row);
}

export async function createEnvironment(
  workspaceId: string,
  input: CreateEnvironmentInput,
): Promise<EnvironmentDto> {
  const id = await prisma.$transaction(async (tx) => {
    // Lock the workspace so two simultaneous creates cannot both slip under the limit.
    await lockWorkspaceRow(tx, workspaceId);
    if ((await countEnvironments(tx, workspaceId)) >= MAX_ENVIRONMENTS_PER_WORKSPACE) {
      throw new AppError(
        422,
        'LIMIT_EXCEEDED',
        `A workspace can have at most ${MAX_ENVIRONMENTS_PER_WORKSPACE} environments.`,
      );
    }
    await ensureNameFree(tx, workspaceId, input.name);
    const created = await createEnvironmentRow(tx, workspaceId, input.name);
    await replaceVariables(tx, created.id, input.variables, []);
    return created.id;
  }, TRANSACTION_OPTIONS);
  return getEnvironment(workspaceId, id);
}

export async function updateEnvironment(
  workspaceId: string,
  environmentId: string,
  input: UpdateEnvironmentInput,
): Promise<EnvironmentDto> {
  await prisma.$transaction(async (tx) => {
    const current = await findEnvironmentInWorkspace(tx, workspaceId, environmentId);
    if (!current) throw notFound();
    // One save at a time per environment, so two tabs cannot interleave their changes.
    await lockEnvironmentRow(tx, environmentId);
    const locked = await findEnvironmentInWorkspace(tx, workspaceId, environmentId);
    if (!locked) throw notFound();

    if (input.name !== undefined && input.name !== locked.name) {
      await lockWorkspaceRow(tx, workspaceId);
      await ensureNameFree(tx, workspaceId, input.name, environmentId);
      await renameEnvironmentRow(tx, environmentId, input.name);
    }
    if (input.variables !== undefined) {
      await replaceVariables(tx, environmentId, input.variables, locked.variables);
      await touchEnvironmentRow(tx, environmentId);
    }
  }, TRANSACTION_OPTIONS);
  return getEnvironment(workspaceId, environmentId);
}

export async function deleteEnvironment(workspaceId: string, environmentId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const current = await findEnvironmentInWorkspace(tx, workspaceId, environmentId);
    if (!current) throw notFound();
    await deleteEnvironmentRow(tx, environmentId);
  }, TRANSACTION_OPTIONS);
}

/**
 * Sets some variables of one environment to new values, keeping every other variable exactly as
 * it is (a secret nobody touched is kept without being decrypted). Used to save a value taken
 * from a response. A name that is not in the environment yet is added, unless the environment is
 * full. One save at a time per environment, so a concurrent edit cannot be lost.
 */
export async function setVariableValues(
  workspaceId: string,
  environmentId: string,
  entries: readonly { key: string; value: string; isSecret: boolean }[],
): Promise<Map<string, 'saved' | 'limit' | 'failed'>> {
  const outcome = new Map<string, 'saved' | 'limit' | 'failed'>();
  await prisma.$transaction(async (tx) => {
    if (!(await findEnvironmentInWorkspace(tx, workspaceId, environmentId))) throw notFound();
    await lockEnvironmentRow(tx, environmentId);
    const locked = await findEnvironmentInWorkspace(tx, workspaceId, environmentId);
    if (!locked) throw notFound();

    const wanted = new Map<string, { key: string; value: string; isSecret: boolean }>();
    for (const entry of entries) {
      // The mask text is reserved to mean "keep the stored secret", so it can never be a value.
      if (entry.value === SECRET_MASK) outcome.set(entry.key, 'failed');
      else wanted.set(entry.key, entry);
    }

    const incoming: VariableInput[] = locked.variables.map((row) => {
      const entry = wanted.get(row.key);
      if (entry) {
        outcome.set(row.key, 'saved');
        return { id: row.id, key: row.key, value: entry.value, isSecret: entry.isSecret };
      }
      return {
        id: row.id,
        key: row.key,
        value: row.isSecret ? SECRET_MASK : row.value,
        isSecret: row.isSecret,
      };
    });
    for (const entry of wanted.values()) {
      if (outcome.has(entry.key)) continue;
      if (incoming.length >= MAX_VARIABLES_PER_ENVIRONMENT) {
        outcome.set(entry.key, 'limit');
        continue;
      }
      incoming.push({ key: entry.key, value: entry.value, isSecret: entry.isSecret });
      outcome.set(entry.key, 'saved');
    }
    await replaceVariables(tx, environmentId, incoming, locked.variables);
    await touchEnvironmentRow(tx, environmentId);
  }, TRANSACTION_OPTIONS);
  return outcome;
}

/**
 * The variables of one environment, ready for substitution, with secrets decrypted. This is the
 * only place environment secrets are decrypted. The result must not be logged, stored or
 * returned to a client; callers take it only after an execution slot is held.
 */
export async function resolveEnvironmentVariables(
  workspaceId: string,
  environmentId: string,
): Promise<{ name: string; variables: ResolvedVariables }> {
  const row = await findEnvironmentInWorkspace(prisma, workspaceId, environmentId);
  if (!row) throw notFound();

  const variables = new Map<string, { value: string; secret: boolean }>();
  for (const variable of row.variables) {
    if (!variable.isSecret) {
      variables.set(variable.key, { value: variable.value, secret: false });
      continue;
    }
    try {
      const envelope = secretEnvelopeSchema.parse(variable.secretEnvelope);
      variables.set(variable.key, {
        value: secrets.decrypt(envelope, 'environment-variable'),
        secret: true,
      });
    } catch (error) {
      if (
        !(error instanceof SecretError) &&
        !(error instanceof Error && error.name === 'ZodError')
      ) {
        throw error;
      }
      // Say which variable to fix, never why or what it held.
      throw new AppError(422, 'VALIDATION_ERROR', 'A secret variable could not be read.', [
        {
          field: 'environmentId',
          message: `The secret "${variable.key}" cannot be read. Open the environment and enter it again.`,
        },
      ]);
    }
  }
  return { name: row.name, variables };
}
