// Rules about credentials in saved requests.
//
// HEADERS: a credential typed into a sensitive header (Authorization, Cookie, an API-key header)
// is encrypted before it is stored (see request-secrets.ts). A value that is just a
// {{variable}} reference is not a secret and is stored as written.
//
// QUERY STRINGS AND URLS: credentials typed into a URL or a sensitive query parameter are still
// refused, because URLs are shown and logged in many places. Use a header, or a {{variable}}.
//
// This is a guardrail for obvious mistakes, not a secret scanner: it checks header names,
// query-parameter names and URL credentials. It cannot find secrets inside a request body.

import { isSensitiveHeaderName, isSensitiveQueryName } from '../../shared/sensitive-names.js';

export { isSensitiveHeaderName, isSensitiveQueryName };

// Allows "{{apiToken}}", "Bearer {{apiToken}}" and "Basic {{basicCredentials}}" and nothing else.
const VARIABLE_REFERENCE = /^\s*(?:(?:bearer|basic|token)\s+)?\{\{\s*[A-Za-z_][\w.-]*\s*\}\}\s*$/i;

const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

export function isVariableReference(value: string): boolean {
  return VARIABLE_REFERENCE.test(value);
}

/** True for a non-empty value that is a literal, not a {{variable}} reference. */
export function isLiteralSecretValue(value: string): boolean {
  return value.trim() !== '' && !isVariableReference(value);
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

export type UrlProblem = { kind: 'credentials' } | { kind: 'query'; key: string };

/** Finds credentials typed directly into a URL template, or null when the URL is acceptable. */
export function findPlainSecretInUrl(urlTemplate: string): UrlProblem | null {
  if (URL_WITH_CREDENTIALS.test(urlTemplate.trim())) return { kind: 'credentials' };

  // The fragment (after #) is never sent to a server, so a "?" inside it is not a query string.
  const withoutFragment = urlTemplate.split('#')[0] ?? '';
  const queryStart = withoutFragment.indexOf('?');
  if (queryStart === -1) return null;
  const query = withoutFragment.slice(queryStart + 1);

  for (const pair of query.split('&')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    const key = safeDecode(pair.slice(0, separator));
    const value = safeDecode(pair.slice(separator + 1));
    if (isSensitiveQueryName(key) && isLiteralSecretValue(value)) return { kind: 'query', key };
  }
  return null;
}
