import { randomUUID } from 'node:crypto';
import { SecretError, type SecretsService } from '../../infrastructure/crypto/secrets.js';
import { AppError, type FieldError } from '../../shared/errors/app-error.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import type {
  ApiAuth,
  StoredAuth,
  StoredAuthField,
  StoredSecret,
} from './request-config.schema.js';
import { isLiteralSecretValue } from './sensitive-values.js';

// The authentication helper's credentials in saved requests. Same rules as header credentials:
//
//   write  protectAuth:  a typed credential -> an encrypted envelope (plaintext never stored)
//   read   exposeAuth:   an envelope -> the mask and its id (plaintext never returned)
//   send   resolve...:   an envelope -> plaintext, in memory, just before sending
//
// A credential that is just a {{variable}} reference is not a secret and is stored as written.
// A stored secret is found by its own id inside THIS request's stored auth, never by position.

const PURPOSE = 'request-auth';

// RFC 9110 "token" characters: what an HTTP header name may contain.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const problemsToError = (problems: FieldError[], message: string) =>
  new AppError(422, 'VALIDATION_ERROR', message, problems);

function storedSecrets(existing: StoredAuth | null | undefined): Map<string, StoredSecret> {
  const found = new Map<string, StoredSecret>();
  if (!existing) return found;
  const fields =
    existing.type === 'bearer'
      ? [existing.token]
      : existing.type === 'basic'
        ? [existing.password]
        : [existing.value];
  for (const field of fields) if (field.secret) found.set(field.secret.id, field.secret);
  return found;
}

// ---- Rules that need the whole configuration ---------------------------------------------------

/**
 * Problems between the auth setting and the rest of the configuration: the same header or
 * parameter set twice, a name that cannot be a header, a username Basic cannot carry. Used when
 * saving and again when sending (a request sent from the editor is not saved first).
 */
export function authConflicts(config: {
  headers: readonly { key: string; enabled: boolean }[];
  queryParams: readonly { key: string; enabled: boolean }[];
  auth?: ApiAuth | undefined;
}): FieldError[] {
  const { auth } = config;
  if (!auth || auth.type === 'none') return [];
  const problems: FieldError[] = [];
  const enabledHeaders = new Set(
    config.headers
      .filter((row) => row.enabled && row.key.trim() !== '')
      .map((row) => row.key.trim().toLowerCase()),
  );

  if (auth.type === 'bearer' || auth.type === 'basic') {
    if (enabledHeaders.has('authorization')) {
      problems.push({
        field: 'config.auth',
        message:
          'The Authorization header is set twice: remove it from Headers, or turn the auth setting off.',
      });
    }
    if (auth.type === 'basic' && auth.username.includes(':')) {
      problems.push({
        field: 'config.auth.username',
        message: 'A Basic username cannot contain a colon (:).',
      });
    }
  }

  if (auth.type === 'apiKey') {
    const name = auth.name.trim();
    if (auth.in === 'header') {
      if (!HEADER_NAME.test(name) || name === '__proto__') {
        problems.push({ field: 'config.auth.name', message: 'This is not a valid header name.' });
      } else if (enabledHeaders.has(name.toLowerCase())) {
        problems.push({
          field: 'config.auth',
          message: `The ${name} header is set twice: remove it from Headers, or turn the auth setting off.`,
        });
      }
    } else if (config.queryParams.some((row) => row.enabled && row.key === name)) {
      problems.push({
        field: 'config.auth',
        message: `The "${name}" parameter is set twice: remove it from Params, or turn the auth setting off.`,
      });
    }
  }
  return problems;
}

// ---- Saving ------------------------------------------------------------------------------------

/**
 * Turns the auth a client sent into what gets stored. `existing` is the request's current stored
 * auth: the only place a "keep this secret" reference may point to.
 */
export function protectAuth(
  incoming: ApiAuth | undefined,
  existing: StoredAuth | null | undefined,
  secrets: SecretsService,
): StoredAuth | undefined {
  if (!incoming || incoming.type === 'none') return undefined;
  const known = storedSecrets(existing);
  const problems: FieldError[] = [];

  const protect = (
    name: string,
    field: { value: string; secretId?: string | undefined },
  ): StoredAuthField => {
    const path = `config.auth.${name}.value`;
    // "Keep what is stored": the unchanged mask together with the id it came with.
    if (field.value === SECRET_MASK && field.secretId !== undefined) {
      const secret = known.get(field.secretId);
      if (!secret) {
        problems.push({
          field: path,
          message: 'This saved value is no longer available. Enter it again.',
        });
        return { value: '' };
      }
      return { value: '', secret };
    }
    if (field.value === SECRET_MASK) {
      problems.push({
        field: path,
        message: 'This value is hidden and cannot be saved as it is. Enter it again.',
      });
      return { value: '' };
    }
    if (isLiteralSecretValue(field.value)) {
      return {
        value: '',
        secret: { id: randomUUID(), envelope: secrets.encrypt(field.value, PURPOSE) },
      };
    }
    return { value: field.value }; // empty, or a {{variable}} reference
  };

  let stored: StoredAuth;
  switch (incoming.type) {
    case 'bearer':
      stored = { type: 'bearer', token: protect('token', incoming.token) };
      break;
    case 'basic':
      stored = {
        type: 'basic',
        username: incoming.username,
        password: protect('password', incoming.password),
      };
      break;
    case 'apiKey':
      stored = {
        type: 'apiKey',
        in: incoming.in,
        name: incoming.name.trim(),
        value: protect('value', incoming.value),
      };
      break;
  }
  if (problems.length > 0) throw problemsToError(problems, 'Some saved values could not be kept.');
  return stored;
}

// ---- Reading -----------------------------------------------------------------------------------

/** The auth as the API returns it. Plaintext credentials never leave the server. */
export function exposeAuth(stored: StoredAuth | undefined): ApiAuth | undefined {
  if (!stored) return undefined;
  const show = (field: StoredAuthField) =>
    field.secret ? { value: SECRET_MASK, secretId: field.secret.id } : { value: field.value };
  switch (stored.type) {
    case 'bearer':
      return { type: 'bearer', token: show(stored.token) };
    case 'basic':
      return { type: 'basic', username: stored.username, password: show(stored.password) };
    case 'apiKey':
      return { type: 'apiKey', in: stored.in, name: stored.name, value: show(stored.value) };
  }
}

// ---- Sending -----------------------------------------------------------------------------------

function decryptOrThrow(secrets: SecretsService, secret: StoredSecret, field: string): string {
  try {
    return secrets.decrypt(secret.envelope, PURPOSE);
  } catch (error) {
    if (error instanceof SecretError) {
      // Say what to do, never what went wrong inside.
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

/**
 * The auth of a SAVED request with credentials decrypted, in the API shape (the plain text is in
 * `value`, with no `secretId`). In memory only: never log, store or return it.
 */
export function resolveStoredAuth(
  stored: StoredAuth | undefined,
  secrets: SecretsService,
): ApiAuth | undefined {
  if (!stored) return undefined;
  const plain = (name: string, field: StoredAuthField) => ({
    value: field.secret
      ? decryptOrThrow(secrets, field.secret, `config.auth.${name}.value`)
      : field.value,
  });
  switch (stored.type) {
    case 'bearer':
      return { type: 'bearer', token: plain('token', stored.token) };
    case 'basic':
      return {
        type: 'basic',
        username: stored.username,
        password: plain('password', stored.password),
      };
    case 'apiKey':
      return {
        type: 'apiKey',
        in: stored.in,
        name: stored.name,
        value: plain('value', stored.value),
      };
  }
}

/**
 * The auth from the editor, for sending. Typed values are used as typed; a masked value is
 * replaced by the stored secret it refers to (found by id in the saved request's own auth).
 */
export function resolveIncomingAuth(
  incoming: ApiAuth | undefined,
  existing: StoredAuth | null | undefined,
  secrets: SecretsService,
): ApiAuth | undefined {
  if (!incoming || incoming.type === 'none') return undefined;
  const known = storedSecrets(existing);
  const problems: FieldError[] = [];

  const plain = (name: string, field: { value: string; secretId?: string | undefined }) => {
    if (field.value !== SECRET_MASK) return { value: field.value };
    const path = `config.auth.${name}.value`;
    const secret = field.secretId === undefined ? undefined : known.get(field.secretId);
    if (!secret) {
      problems.push({
        field: path,
        message: 'This value is hidden and cannot be sent as it is. Enter it again.',
      });
      return { value: '' };
    }
    return { value: decryptOrThrow(secrets, secret, path) };
  };

  let resolved: ApiAuth;
  switch (incoming.type) {
    case 'bearer':
      resolved = { type: 'bearer', token: plain('token', incoming.token) };
      break;
    case 'basic':
      resolved = {
        type: 'basic',
        username: incoming.username,
        password: plain('password', incoming.password),
      };
      break;
    case 'apiKey':
      resolved = {
        type: 'apiKey',
        in: incoming.in,
        name: incoming.name,
        value: plain('value', incoming.value),
      };
      break;
  }
  if (problems.length > 0) throw problemsToError(problems, 'Some hidden values cannot be sent.');
  return resolved;
}
