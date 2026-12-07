import type { Prisma } from '../../generated/prisma/client.js';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import {
  lockCollectionRow,
  prisma,
  TRANSACTION_OPTIONS,
  type Db,
} from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { NAME_MAX_LENGTH } from '../../shared/validation/fields.js';
import { sameIdSet } from '../../shared/validation/ids.js';
import {
  assertCollectionInWorkspace,
  assertFolderInCollection,
  MAX_REQUESTS_PER_COLLECTION,
  type HttpMethodName,
} from '../collections/index.js';
import { resolveIncomingAuth, resolveStoredAuth } from './request-auth.js';
import {
  DEFAULT_REQUEST_CONFIG,
  storedConfigSchema,
  type ApiAuth,
  type RequestConfig,
  type StoredConfig,
} from './request-config.schema.js';
import {
  exposeConfig,
  protectConfig,
  resolveIncomingHeaders,
  resolveStoredHeaders,
} from './request-secrets.js';
import {
  countRequestsInCollection,
  createRequestRow,
  createRequestRows,
  deleteRequestRow,
  findRequestInWorkspace,
  listSiblingRequestIds,
  nextRequestSortOrder,
  updateRequestRow,
  writeRequestOrder,
  type RequestChanges,
} from './requests.repository.js';
import type {
  CreateRequestInput,
  RequestContent,
  SetRequestOrderInput,
  UpdateRequestInput,
} from './requests.schema.js';
import type { RequestDto } from './requests.types.js';

type RequestRow = NonNullable<Awaited<ReturnType<typeof findRequestInWorkspace>>>;

const requestNotFound = () => new AppError(404, 'NOT_FOUND', 'Request not found.');

const EMPTY_STORED_CONFIG: StoredConfig = { queryParams: [], headers: [], body: { type: 'none' } };

/** Reads what is stored. A shape that is not recognised becomes an empty configuration. */
function parseStoredConfig(json: unknown): StoredConfig {
  const parsed = storedConfigSchema.safeParse(json);
  return parsed.success ? parsed.data : EMPTY_STORED_CONFIG;
}

/** Drops undefined values so the object is valid JSON for the database column. */
function toJsonValue(config: StoredConfig): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(config)) as Prisma.InputJsonValue;
}

function toRequestDto(row: RequestRow): RequestDto {
  // Stored data is re-checked on the way out, so an older shape can never crash the client, and
  // every credential is replaced by a mask before it leaves the server.
  const stored = storedConfigSchema.safeParse(row.configJson);
  return {
    id: row.id,
    collectionId: row.collectionId,
    folderId: row.folderId,
    name: row.name,
    method: row.method,
    urlTemplate: row.urlTemplate,
    description: row.description,
    config: stored.success ? exposeConfig(stored.data) : DEFAULT_REQUEST_CONFIG,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const tooManyRequests = () =>
  new AppError(
    422,
    'LIMIT_EXCEEDED',
    `A collection can have at most ${MAX_REQUESTS_PER_COLLECTION} requests.`,
  );

async function assertRoomForAnotherRequest(db: Db, collectionId: string): Promise<void> {
  if ((await countRequestsInCollection(db, collectionId)) >= MAX_REQUESTS_PER_COLLECTION) {
    throw tooManyRequests();
  }
}

export async function createRequest(
  workspaceId: string,
  input: CreateRequestInput,
): Promise<RequestDto> {
  return prisma.$transaction(async (tx) => {
    await assertCollectionInWorkspace(tx, workspaceId, input.collectionId);
    await lockCollectionRow(tx, input.collectionId);

    const folderId = input.folderId ?? null;
    if (folderId) await assertFolderInCollection(tx, input.collectionId, folderId);
    await assertRoomForAnotherRequest(tx, input.collectionId);

    const row = await createRequestRow(tx, {
      collectionId: input.collectionId,
      folderId,
      name: input.name,
      method: input.method,
      urlTemplate: input.urlTemplate,
      description: input.description ?? null,
      // A new request has no stored secrets, so a "keep this one" reference is refused.
      configJson: toJsonValue(protectConfig(input.config, null, secrets)),
      sortOrder: await nextRequestSortOrder(tx, input.collectionId, folderId),
    });
    return toRequestDto(row);
  }, TRANSACTION_OPTIONS);
}

export type ImportedRequest = {
  folderId: string | null;
  sortOrder: number;
  content: RequestContent;
};

/**
 * Saves many requests into a collection that was created in the SAME transaction (an import), so
 * nobody else can see it yet. The caller names only folders of that collection. Credentials are
 * encrypted exactly as for a single new request.
 */
export async function insertImportedRequests(
  tx: Db,
  collectionId: string,
  items: readonly ImportedRequest[],
): Promise<void> {
  if (items.length > MAX_REQUESTS_PER_COLLECTION) throw tooManyRequests();
  if (items.length === 0) return;
  await createRequestRows(
    tx,
    items.map(({ folderId, sortOrder, content }) => ({
      collectionId,
      folderId,
      sortOrder,
      name: content.name,
      method: content.method,
      urlTemplate: content.urlTemplate,
      description: content.description ?? null,
      configJson: toJsonValue(protectConfig(content.config, null, secrets)),
    })),
  );
}

export async function getRequest(workspaceId: string, requestId: string): Promise<RequestDto> {
  const row = await findRequestInWorkspace(prisma, workspaceId, requestId);
  if (!row) throw requestNotFound();
  return toRequestDto(row);
}

export async function updateRequest(
  workspaceId: string,
  requestId: string,
  input: UpdateRequestInput,
): Promise<RequestDto> {
  return prisma.$transaction(async (tx) => {
    const existing = await findRequestInWorkspace(tx, workspaceId, requestId);
    if (!existing) throw requestNotFound();

    const targetCollectionId = input.collectionId ?? existing.collectionId;
    const collectionChanges = targetCollectionId !== existing.collectionId;
    if (collectionChanges) await assertCollectionInWorkspace(tx, workspaceId, targetCollectionId);

    // Lock every collection involved, in a fixed order, so two moves cannot deadlock.
    const toLock = [...new Set([existing.collectionId, targetCollectionId])].sort();
    for (const id of toLock) await lockCollectionRow(tx, id);

    // Folder rules: an explicit folderId wins. Moving to another collection without naming a
    // folder puts the request at the top level of that collection.
    const targetFolderId =
      input.folderId !== undefined ? input.folderId : collectionChanges ? null : existing.folderId;
    if (targetFolderId) await assertFolderInCollection(tx, targetCollectionId, targetFolderId);

    const moves = collectionChanges || targetFolderId !== existing.folderId;
    if (collectionChanges) await assertRoomForAnotherRequest(tx, targetCollectionId);

    const changes: RequestChanges = {};
    if (input.name !== undefined) changes.name = input.name;
    if (input.method !== undefined) changes.method = input.method;
    if (input.urlTemplate !== undefined) changes.urlTemplate = input.urlTemplate;
    if (input.description !== undefined) changes.description = input.description;
    if (input.config !== undefined) {
      // Secrets the user left masked are kept by id from THIS request's current stored headers.
      const current = parseStoredConfig(existing.configJson);
      changes.configJson = toJsonValue(protectConfig(input.config, current, secrets));
    }
    if (input.sortOrder !== undefined) changes.sortOrder = input.sortOrder;
    if (moves) {
      changes.collectionId = targetCollectionId;
      changes.folderId = targetFolderId;
      if (input.sortOrder === undefined) {
        changes.sortOrder = await nextRequestSortOrder(tx, targetCollectionId, targetFolderId);
      }
    }

    return toRequestDto(await updateRequestRow(tx, existing.id, changes));
  }, TRANSACTION_OPTIONS);
}

export async function deleteRequest(workspaceId: string, requestId: string): Promise<void> {
  if ((await deleteRequestRow(prisma, workspaceId, requestId)) === 0) throw requestNotFound();
}

export async function duplicateRequest(
  workspaceId: string,
  requestId: string,
): Promise<RequestDto> {
  return prisma.$transaction(async (tx) => {
    const existing = await findRequestInWorkspace(tx, workspaceId, requestId);
    if (!existing) throw requestNotFound();

    await lockCollectionRow(tx, existing.collectionId);
    await assertRoomForAnotherRequest(tx, existing.collectionId);

    const suffix = ' (copy)';
    const copyName = existing.name.slice(0, NAME_MAX_LENGTH - suffix.length) + suffix;
    const row = await createRequestRow(tx, {
      collectionId: existing.collectionId,
      folderId: existing.folderId,
      name: copyName,
      method: existing.method,
      urlTemplate: existing.urlTemplate,
      description: existing.description,
      // Copied as stored: encrypted values stay encrypted and are never decrypted for a copy.
      configJson: existing.configJson as Prisma.InputJsonValue,
      sortOrder: await nextRequestSortOrder(tx, existing.collectionId, existing.folderId),
    });
    return toRequestDto(row);
  }, TRANSACTION_OPTIONS);
}

// ---- Sending ---------------------------------------------------------------------------------

/** A request ready to be prepared for sending. Header values here are PLAINTEXT: in-memory only. */
/** Spreads an auth setting into a config only when there is one (no explicit undefined). */
const optionalAuth = (auth: ApiAuth | undefined) => (auth ? { auth } : {});

export type ExecutionSource = {
  method: HttpMethodName;
  urlTemplate: string;
  config: RequestConfig;
  /** The saved request this came from, if any (used to label history). Never holds credentials. */
  savedRequest: { id: string; name: string } | null;
};

type Snapshot = { method: HttpMethodName; urlTemplate: string; config: RequestConfig };

/**
 * Finds what to send and decrypts its credentials. This is the only place stored secrets are
 * decrypted for sending, and the result must not be logged, stored or returned to a client.
 *
 * - a saved request: its stored configuration is used, credentials decrypted;
 * - a snapshot of the editor: typed values are used as typed, and a masked row is replaced by the
 *   stored secret it refers to, looked up by id inside the named saved request of this workspace.
 */
export async function resolveExecutionSource(
  workspaceId: string,
  input: { requestId: string } | { request: Snapshot; requestId?: string | undefined },
): Promise<ExecutionSource> {
  if ('request' in input) {
    const { request } = input;
    let existing: StoredConfig | null = null;
    let savedRequest: ExecutionSource['savedRequest'] = null;
    if (input.requestId !== undefined) {
      const row = await findRequestInWorkspace(prisma, workspaceId, input.requestId);
      if (!row) throw requestNotFound();
      existing = parseStoredConfig(row.configJson);
      savedRequest = { id: row.id, name: row.name };
    }
    return {
      method: request.method,
      urlTemplate: request.urlTemplate,
      config: {
        ...request.config,
        headers: resolveIncomingHeaders(request.config.headers, existing?.headers ?? null, secrets),
        // Plain text from here on (in memory, for this one send): see resolveIncomingAuth.
        ...optionalAuth(resolveIncomingAuth(request.config.auth, existing?.auth, secrets)),
      },
      savedRequest,
    };
  }

  const row = await findRequestInWorkspace(prisma, workspaceId, input.requestId);
  if (!row) throw requestNotFound();
  const stored = parseStoredConfig(row.configJson);
  return {
    method: row.method,
    urlTemplate: row.urlTemplate,
    config: {
      queryParams: stored.queryParams,
      headers: resolveStoredHeaders(stored.headers, secrets),
      body: stored.body,
      ...optionalAuth(resolveStoredAuth(stored.auth, secrets)),
      ...(stored.timeoutMs !== undefined ? { timeoutMs: stored.timeoutMs } : {}),
      ...(stored.extract !== undefined ? { extract: stored.extract } : {}),
    },
    savedRequest: { id: row.id, name: row.name },
  };
}

/**
 * Sets the order of all the requests in one place at once. The list must be exactly the requests
 * that are there now: if one was added, removed or moved meanwhile, nothing is changed and the
 * caller is told to reload. So a failure never leaves the order half-changed.
 */
export async function setRequestOrder(
  workspaceId: string,
  input: SetRequestOrderInput,
): Promise<{ ids: string[] }> {
  return prisma.$transaction(async (tx) => {
    await assertCollectionInWorkspace(tx, workspaceId, input.collectionId);
    await lockCollectionRow(tx, input.collectionId);
    if (input.folderId) await assertFolderInCollection(tx, input.collectionId, input.folderId);
    const current = await listSiblingRequestIds(tx, input.collectionId, input.folderId);
    if (!sameIdSet(current, input.ids)) {
      throw new AppError(
        409,
        'CONFLICT',
        'These requests changed since the list was loaded. Reload and try again.',
      );
    }
    await writeRequestOrder(tx, input.ids);
    return { ids: input.ids };
  }, TRANSACTION_OPTIONS);
}
