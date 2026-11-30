// The one definition of which header and query-parameter names carry credentials. Used when
// storing requests (encrypt these) and when redacting for logs, history and exports.

// Request headers whose values are credentials.
const SENSITIVE_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
]);

// Response headers that can carry credentials or session identifiers.
const SENSITIVE_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'authorization',
  'proxy-authenticate',
  'www-authenticate',
]);

const SENSITIVE_QUERY_PARAMETERS = new Set([
  'api_key',
  'apikey',
  'api-key',
  'access_token',
  'token',
  'auth',
  'secret',
  'password',
  'key',
]);

const norm = (name: string) => name.trim().toLowerCase();

/** True for a request header whose value is a credential and must be stored encrypted. */
export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_REQUEST_HEADERS.has(norm(name));
}

/** True for any header (request or response) whose value must never appear in logs or history. */
export function isRedactedHeaderName(name: string): boolean {
  const n = norm(name);
  return SENSITIVE_REQUEST_HEADERS.has(n) || SENSITIVE_RESPONSE_HEADERS.has(n);
}

export function isSensitiveQueryName(name: string): boolean {
  return SENSITIVE_QUERY_PARAMETERS.has(norm(name));
}
