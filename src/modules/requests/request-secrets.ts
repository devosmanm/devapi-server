import { randomUUID } from 'node:crypto';
import { SecretError, type SecretsService } from '../../infrastructure/crypto/secrets.js';
import { AppError, type FieldError } from '../../shared/errors/app-error.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import { authConflicts, exposeAuth, protectAuth } from './request-auth.js';
import type { RequestConfig, StoredConfig, StoredHeaderRow } from './request-config.schema.js';
import { isLiteralSecretValue, isSensitiveHeaderName } from './sensitive-values.js';

// Credentials in saved requests.
//
//   write  protectConfig:   typed credential  ->  encrypted envelope (plaintext never stored)
//   read   exposeConfig:    stored envelope   ->  mask + id (plaintext never returned)
//   send   resolveHeaders:  stored envelope   ->  plaintext, in memory, just before sending
//
// A secret is matched by its own id, never by its position in the list, so deleting or reordering
// rows can never attach one row's secret to another.

export { SECRET_MASK };

type ApiHeaderRow = RequestConfig['headers'][number];

/** True for a typed credential in a sensitive header (a {{variable}} reference is not a secret). */
export function isSecretHeaderValue(name: string, value: string): boolean {
  return isSensitiveHeaderName(name) && isLiteralSecretValue(value);
}

function problemsToError(problems: FieldError[], message: string): AppError {
  return new AppError(422, 'VALIDATION_ERROR', message, problems);
}

function storedSecretsById(existing: readonly StoredHeaderRow[] | null) {
  return new Map(
    (existing ?? []).flatMap((row) => (row.secret ? [[row.secret.id, row.secret] as const] : [])),
  );
}

/**
 * Turns the headers a client sent into what gets stored. `existing` is the request's current
 * stored headers (null when creating): it is the only place a "keep this secret" reference may
 * point to, so a client cannot reach a secret that belongs to another request.
 */
export function protectHeaders(
  incoming: readonly ApiHeaderRow[],
  existing: readonly StoredHeaderRow[] | null,
  secrets: SecretsService,
): StoredHeaderRow[] {
  const known = storedSecretsById(existing);
  const problems: FieldError[] = [];

  const stored = incoming.map((row, index): StoredHeaderRow => {
    const field = `config.headers.${index}.value`;
    const plain = { key: row.key, value: '', enabled: row.enabled };

    // "Keep what is stored": the unchanged mask, together with the id it came with.
    if (row.value === SECRET_MASK && row.secretId !== undefined) {
      const secret = known.get(row.secretId);
      if (!secret) {
        problems.push({
          field,
          message: 'This saved value is no longer available. Enter it again.',
        });
        return plain;
      }
      return { ...plain, secret };
    }
    // The mask with no id cannot be traced to anything: refuse rather than store the mask.
    if (row.value === SECRET_MASK) {
      problems.push({
        field,
        message: 'This value is hidden and cannot be saved as it is. Enter it again.',
      });
      return plain;
    }
    if (isSecretHeaderValue(row.key, row.value)) {
      return {
        ...plain,
        secret: { id: randomUUID(), envelope: secrets.encrypt(row.value, 'request-header') },
      };
    }
    return { key: row.key, value: row.value, enabled: row.enabled };
  });

  if (problems.length > 0) throw problemsToError(problems, 'Some saved values could not be kept.');
  return stored;
}

/** Headers as the API returns them. Plaintext credentials never leave the server. */
export function exposeHeaders(stored: readonly StoredHeaderRow[]): ApiHeaderRow[] {
  return stored.map((row): ApiHeaderRow => {
    if (row.secret) {
      return { key: row.key, value: SECRET_MASK, enabled: row.enabled, secretId: row.secret.id };
    }
    // A credential still stored as plain text from before encryption existed: hide it too, and
    // give it no id (it cannot be "kept" until the migration has encrypted it).
    if (isSecretHeaderValue(row.key, row.value)) {
      return { key: row.key, value: SECRET_MASK, enabled: row.enabled };
    }
    return { key: row.key, value: row.value, enabled: row.enabled };
  });
}

export function protectConfig(
  incoming: RequestConfig,
  existing: StoredConfig | null,
  secrets: SecretsService,
): StoredConfig {
  // The auth setting and the headers or parameters must not set the same thing twice.
  const conflicts = authConflicts(incoming);
  if (conflicts.length > 0)
    throw problemsToError(conflicts, 'The authentication setting conflicts.');
  const auth = protectAuth(incoming.auth, existing?.auth, secrets);
  return {
    queryParams: incoming.queryParams,
    headers: protectHeaders(incoming.headers, existing?.headers ?? null, secrets),
    body: incoming.body,
    ...(auth ? { auth } : {}),
    ...(incoming.timeoutMs !== undefined ? { timeoutMs: incoming.timeoutMs } : {}),
    ...(incoming.extract !== undefined && incoming.extract.length > 0
      ? { extract: incoming.extract }
      : {}),
  };
}

export function exposeConfig(stored: StoredConfig): RequestConfig {
  const auth = exposeAuth(stored.auth);
  return {
    queryParams: stored.queryParams,
    headers: exposeHeaders(stored.headers),
    body: stored.body,
    ...(auth ? { auth } : {}),
    ...(stored.timeoutMs !== undefined ? { timeoutMs: stored.timeoutMs } : {}),
    ...(stored.extract !== undefined ? { extract: stored.extract } : {}),
  };
}

// ---- Sending ---------------------------------------------------------------------------------

type PlainHeaderRow = { key: string; value: string; enabled: boolean };

function decryptOrThrow(
  secrets: SecretsService,
  envelope: Parameters<SecretsService['decrypt']>[0],
  field: string,
) {
  try {
    return secrets.decrypt(envelope, 'request-header');
  } catch (error) {
    if (error instanceof SecretError) {
      // Say what to do, never what went wrong inside. The error code is for the operator's logs.
      throw new AppError(
        409,
        'CONFLICT',
        'A saved credential could not be read. Enter it again and save the request.',
        [{ field, message: 'This saved value could not be read. Enter it again.' }],
        { cause: error },
      );
    }
    throw error;
  }
}

/** Headers of a SAVED request, with credentials decrypted. In-memory only: never log or return. */
export function resolveStoredHeaders(
  stored: readonly StoredHeaderRow[],
  secrets: SecretsService,
): PlainHeaderRow[] {
  return stored.map((row, index) => ({
    key: row.key,
    // A legacy plaintext row is used as stored; an encrypted one is decrypted now.
    value: row.secret
      ? decryptOrThrow(secrets, row.secret.envelope, `config.headers.${index}.value`)
      : row.value,
    enabled: row.enabled,
  }));
}

/**
 * Headers from the editor, for sending. Typed values are used as typed. A masked row is replaced
 * by the stored secret it refers to (found by id in the saved request's own headers).
 */
export function resolveIncomingHeaders(
  incoming: readonly ApiHeaderRow[],
  existing: readonly StoredHeaderRow[] | null,
  secrets: SecretsService,
): PlainHeaderRow[] {
  const known = storedSecretsById(existing);
  const problems: FieldError[] = [];

  const rows = incoming.map((row, index): PlainHeaderRow => {
    const field = `config.headers.${index}.value`;
    if (row.value !== SECRET_MASK) return { key: row.key, value: row.value, enabled: row.enabled };
    // A switched-off row is never sent, so its hidden value is not decrypted at all.
    if (!row.enabled) return { key: row.key, value: '', enabled: false };

    const secret = row.secretId === undefined ? undefined : known.get(row.secretId);
    if (!secret) {
      problems.push({
        field,
        message: 'This value is hidden and cannot be sent as it is. Enter it again.',
      });
      return { key: row.key, value: '', enabled: row.enabled };
    }
    return {
      key: row.key,
      value: decryptOrThrow(secrets, secret.envelope, field),
      enabled: row.enabled,
    };
  });

  if (problems.length > 0) throw problemsToError(problems, 'Some hidden values cannot be sent.');
  return rows;
}
