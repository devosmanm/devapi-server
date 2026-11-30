import { REDACTED } from '../../shared/redaction.js';
import { isRedactedHeaderName } from '../../shared/sensitive-names.js';

// What the browser may see of the headers an upstream server sent back.
//
// Some response headers carry credentials or session identifiers (Set-Cookie above all). They are
// replaced here, on the server, before an execution result leaves the execution service. Doing it
// at this one place means every route that returns a result (a plain send, a test run) is covered,
// and nothing in the browser, its network tools or its storage ever holds the real values.
//
// Names, order and repeated headers are kept, so the user can still see that a header was sent.

const COOKIE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

/**
 * A Set-Cookie value with only the cookie's own value replaced:
 * `session=abc; Path=/; HttpOnly` becomes `session=[REDACTED]; Path=/; HttpOnly`.
 * The name and the attributes (Path, Domain, Expires, Secure, HttpOnly, SameSite) are not secret
 * and stay useful. Anything that does not look like `name=value` is replaced entirely.
 */
export function redactSetCookie(value: string): string {
  const semicolon = value.indexOf(';');
  const pair = semicolon === -1 ? value : value.slice(0, semicolon);
  const attributes = semicolon === -1 ? '' : value.slice(semicolon);
  const equals = pair.indexOf('=');
  if (equals <= 0) return REDACTED;
  const name = pair.slice(0, equals).trim();
  if (name === '') return REDACTED;
  return `${name}=${REDACTED}${attributes}`;
}

/** A copy of a response's headers that is safe to return to the browser. The input is not changed. */
export function redactResponseHeaders<T extends { name: string; value: string }>(
  headers: readonly T[],
): T[] {
  return headers.map((header) => {
    const name = header.name.trim().toLowerCase();
    if (COOKIE_HEADERS.has(name)) return { ...header, value: redactSetCookie(header.value) };
    if (isRedactedHeaderName(name)) return { ...header, value: REDACTED };
    return { ...header };
  });
}
