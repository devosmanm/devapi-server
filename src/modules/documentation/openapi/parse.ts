import { parseDocument } from 'yaml';
import {
  MAX_OPENAPI_BYTES,
  OPENAPI_MAX_DEPTH,
  OPENAPI_MAX_NODES,
  YAML_MAX_ALIASES,
} from '../../../shared/limits.js';
import type { Issue, SourceFormatName } from './types.js';

export type ParseResult =
  | { ok: true; document: Record<string, unknown>; format: SourceFormatName; sizeBytes: number }
  | { ok: false; issue: Issue; format: SourceFormatName | null; sizeBytes: number };

const fail = (
  code: string,
  message: string,
  format: SourceFormatName | null,
  sizeBytes: number,
): ParseResult => ({
  ok: false,
  issue: { code, message: message.slice(0, 300), path: '' },
  format,
  sizeBytes,
});

/** JSON if the text starts like an object, otherwise YAML (YAML is a superset, but JSON gives better messages). */
function detectFormat(text: string, hint: SourceFormatName | undefined): SourceFormatName {
  if (hint) return hint;
  return text.trimStart().startsWith('{') ? 'json' : 'yaml';
}

/**
 * Walks the parsed value without recursion (so a deeply nested file cannot overflow the stack) and
 * checks what the stored JSON must be: depth and size within limits, numbers that survive JSON.
 */
function checkShape(root: unknown): string | null {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    if (++nodes > OPENAPI_MAX_NODES)
      return `The document has more than ${OPENAPI_MAX_NODES} values.`;
    if (depth > OPENAPI_MAX_DEPTH)
      return `The document is nested more than ${OPENAPI_MAX_DEPTH} levels deep.`;
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return 'The document contains a number that is not valid in JSON (NaN or infinity).';
    }
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      return 'The document contains a value that is not valid in JSON.';
    }
    if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
    } else if (value !== null && typeof value === 'object') {
      if (!isPlainObject(value)) {
        return 'The document uses a YAML type that JSON cannot hold (such as !!binary, !!set or !!omap).';
      }
      // A key named __proto__ behaves differently in different libraries (it can set the
      // object's prototype instead of being stored as a field), so it is not accepted.
      if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
        return 'A field named "__proto__" is not allowed.';
      }
      for (const item of Object.values(value)) stack.push({ value: item, depth: depth + 1 });
    }
  }
  return null;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Reads OpenAPI text (JSON or YAML) into a plain object. Nothing in the text is executed or
 * fetched: no YAML tags beyond the core types, no remote references, no includes.
 */
export function parseOpenApiText(text: string, hint?: SourceFormatName): ParseResult {
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes > MAX_OPENAPI_BYTES) {
    return fail(
      'TOO_LARGE',
      `The document is larger than the ${MAX_OPENAPI_BYTES / (1024 * 1024)} MB limit.`,
      null,
      sizeBytes,
    );
  }
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // a leading byte-order mark
  if (clean.trim() === '') return fail('EMPTY', 'The document is empty.', null, sizeBytes);

  const format = detectFormat(clean, hint);
  let parsed: unknown;
  try {
    if (format === 'json') {
      parsed = JSON.parse(clean);
    } else {
      const doc = parseDocument(clean, {
        schema: 'core', // plain YAML 1.2 types only: no timestamps, binary or custom tags
        uniqueKeys: true, // a repeated key is an error, not "last one wins"
        merge: false,
      });
      const first = doc.errors[0];
      if (first) {
        const line = first.linePos?.[0]?.line;
        return fail(
          'PARSE_ERROR',
          `${first.message.split('\n')[0] ?? 'Invalid YAML.'}${line ? ` (line ${line})` : ''}`,
          'yaml',
          sizeBytes,
        );
      }
      parsed = doc.toJS({ maxAliasCount: YAML_MAX_ALIASES });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The document could not be read.';
    return fail(
      'PARSE_ERROR',
      format === 'json' ? `Invalid JSON: ${message}` : `Invalid YAML: ${message}`,
      format,
      sizeBytes,
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail(
      'NOT_AN_OBJECT',
      'An OpenAPI document must be a JSON or YAML object.',
      format,
      sizeBytes,
    );
  }
  const shapeProblem = checkShape(parsed);
  if (shapeProblem) return fail('UNSUPPORTED_VALUE', shapeProblem, format, sizeBytes);

  // A copy through JSON: whatever the parser produced, what is stored is plain JSON data.
  return {
    ok: true,
    document: JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>,
    format,
    sizeBytes,
  };
}
