import { isRedactedHeaderName, isSensitiveQueryName } from './sensitive-names.js';

// Helpers for anything that records or exports requests and responses: request history, exports,
// diagnostics. Use them instead of writing values out directly. Secret values never leave the
// request that used them.

export const REDACTED = '[REDACTED]';

/** A copy of a header list with credential values hidden. Names, order and duplicates are kept. */
export function redactHeaders<T extends { name: string; value: string }>(
  headers: readonly T[],
): T[] {
  return headers.map((header) =>
    isRedactedHeaderName(header.name) ? { ...header, value: REDACTED } : { ...header },
  );
}

/** The same for a plain name-to-value object (repeated names joined or arrays are both handled). */
export function redactHeaderObject(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  const result: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = isRedactedHeaderName(name) ? REDACTED : value;
  }
  return result;
}

/**
 * A URL that is safe to store or show: credentials before the host are removed, the fragment is
 * dropped, and the value of every sensitive query parameter is hidden (the parameter name is kept
 * so the URL still reads sensibly). Unparseable input is replaced entirely.
 */
export function redactUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return REDACTED;
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of [...new Set(url.searchParams.keys())]) {
    if (isSensitiveQueryName(key)) url.searchParams.set(key, REDACTED);
  }
  // searchParams re-encodes "[REDACTED]" with percent signs: restore the readable form.
  return url.toString().replace(/%5BREDACTED%5D/g, REDACTED);
}

const HISTORY_URL_MAX_LENGTH = 2000;

/**
 * The only form of a URL that request history stores: scheme, host, port and path. The query
 * string, fragment and any credentials before the host are never kept, because they are where
 * API keys and tokens usually are. (A secret placed in the path itself cannot be detected; the
 * user can delete history entries or clear them all.) Unparseable input is replaced entirely.
 */
export function urlForHistory(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return REDACTED;
  }
  const value = url.origin === 'null' ? REDACTED : `${url.origin}${url.pathname}`;
  return value.length > HISTORY_URL_MAX_LENGTH ? value.slice(0, HISTORY_URL_MAX_LENGTH) : value;
}
