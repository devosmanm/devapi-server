// Comma separated lists in the server settings: the sites a trial account may reach, and the
// accounts that are not limited by the trial. Problem texts never repeat what was typed.

/** The sites a trial account may send requests to when the operator does not name others. */
export const DEFAULT_TRIAL_HOSTS: readonly string[] = [
  'jsonplaceholder.typicode.com',
  'httpbin.org',
  'postman-echo.com',
];

export type ListResult = { ok: true; values: string[] } | { ok: false; problems: string[] };

const MAX_ENTRIES = 50;
// A DNS name with at least one dot and a letters-only ending. An address such as 127.0.0.1 or a
// name with a scheme, port or path does not match.
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

function entriesOf(text: string): string[] {
  return text
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
}

function parseList(
  name: string,
  text: string,
  valid: (entry: string) => boolean,
  kind: string,
  allowEmpty: boolean,
): ListResult {
  const entries = entriesOf(text);
  const problems: string[] = [];
  if (entries.length === 0 && !allowEmpty) problems.push(`${name} must list at least one ${kind}.`);
  if (entries.length > MAX_ENTRIES) problems.push(`${name} may list at most ${MAX_ENTRIES}.`);
  if (entries.some((entry) => entry.length > 254 || !valid(entry))) {
    problems.push(`${name} must contain only ${kind}s separated by commas.`);
  }
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, values: [...new Set(entries)] };
}

/** "httpbin.org, example.com" into lowercase host names. At least one is required. */
export function parseHostList(name: string, text: string): ListResult {
  return parseList(name, text, (entry) => HOST.test(entry), 'host name', false);
}

/** "me@example.com, you@example.com" into lowercase addresses. An empty list is allowed. */
export function parseEmailList(name: string, text: string): ListResult {
  return parseList(name, text, (entry) => EMAIL.test(entry), 'email address', true);
}
