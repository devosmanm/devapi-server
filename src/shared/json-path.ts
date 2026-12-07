// A deliberately small JSON path: enough to point at a value, nothing that can compute.
//
//   $                the whole body
//   $.a.b            object keys
//   $['a b']         a key written in quotes (no escapes)
//   $.items[0].id    array positions, from 0
//
// No wildcards, filters, slices, unions, scripts or "..": a path always names exactly one place,
// so evaluating one cannot loop, grow or run user code. Lookups only follow a document's OWN
// properties, so a path can never reach into a prototype ("__proto__", "constructor").

export type Segment = { kind: 'key'; key: string } | { kind: 'index'; index: number };

export const MAX_PATH_LENGTH = 200;
export const MAX_PATH_SEGMENTS = 20;
const MAX_INDEX = 1_000_000;

// A bare key may not contain anything that would make the path mean more than one place.
const BARE_KEY = /^[^\s.[\]'"()*?,:@$\\]+$/;

export type ParsedPath = { ok: true; segments: Segment[] } | { ok: false; message: string };

export function parseJsonPath(path: string): ParsedPath {
  const bad = (message: string): ParsedPath => ({ ok: false, message });
  if (path.length === 0) return bad('Enter a path such as $.data.id');
  if (path.length > MAX_PATH_LENGTH)
    return bad(`The path is longer than ${MAX_PATH_LENGTH} characters.`);
  if (path[0] !== '$') return bad('A path starts with $, for example $.data.id');

  const segments: Segment[] = [];
  let position = 1;
  while (position < path.length) {
    if (segments.length >= MAX_PATH_SEGMENTS) {
      return bad(`A path can have at most ${MAX_PATH_SEGMENTS} parts.`);
    }
    const char = path[position];
    if (char === '.') {
      if (path[position + 1] === '.') return bad('".." (search everywhere) is not supported.');
      let end = position + 1;
      while (end < path.length && path[end] !== '.' && path[end] !== '[') end++;
      const key = path.slice(position + 1, end);
      if (key === '') return bad('A name is missing after a ".".');
      if (!BARE_KEY.test(key)) {
        return bad(
          `"${key.slice(0, 40)}" cannot be used after a "." (wildcards and filters are not supported). Use ['name'] for unusual names.`,
        );
      }
      segments.push({ kind: 'key', key });
      position = end;
    } else if (char === '[') {
      const quote = path[position + 1];
      if (quote === "'" || quote === '"') {
        const close = path.indexOf(quote, position + 2);
        if (close === -1 || path[close + 1] !== ']')
          return bad('A quoted name must end with a quote and "]".');
        const key = path.slice(position + 2, close);
        if (key.includes('\\')) return bad('Backslashes are not supported in quoted names.');
        segments.push({ kind: 'key', key });
        position = close + 2;
      } else {
        const close = path.indexOf(']', position);
        if (close === -1) return bad('A "[" is not closed.');
        const digits = path.slice(position + 1, close);
        if (!/^\d{1,7}$/.test(digits) || Number(digits) > MAX_INDEX) {
          return bad("Inside [ ] use a position such as [0], or a quoted name such as ['id'].");
        }
        segments.push({ kind: 'index', index: Number(digits) });
        position = close + 1;
      }
    } else {
      return bad(`Unexpected "${String(char)}". Use ".name", "['name']" or "[0]".`);
    }
  }
  return { ok: true, segments };
}

export type Lookup = { found: true; value: unknown } | { found: false };

/** Follows a parsed path through a parsed JSON value. Never throws. */
export function lookupPath(root: unknown, segments: readonly Segment[]): Lookup {
  let current: unknown = root;
  for (const segment of segments) {
    if (segment.kind === 'index') {
      if (!Array.isArray(current) || segment.index >= current.length) return { found: false };
      current = current[segment.index];
    } else {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) {
        return { found: false };
      }
      if (!Object.prototype.hasOwnProperty.call(current, segment.key)) return { found: false };
      current = (current as Record<string, unknown>)[segment.key];
    }
  }
  return { found: true, value: current };
}
