import { createRequire } from 'node:module';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import { REPORT_MAX_ISSUES } from '../../../shared/limits.js';
import type { Issue } from './types.js';

// The official OpenAPI 3.1 JSON Schema (from @apidevtools/openapi-schemas), checked with Ajv's
// JSON Schema 2020-12 support. CommonJS packages, loaded the CommonJS way.
const require = createRequire(import.meta.url);
const Ajv2020 = (require('ajv/dist/2020') as { default: typeof import('ajv/dist/2020.js').default })
  .default;
const { openapiV31 } = require('@apidevtools/openapi-schemas') as { openapiV31: object };

/**
 * The official schema reaches Schema Objects through a dynamic reference ("$dynamicRef": "#meta")
 * that Ajv resolves to the wrong place, rejecting every "$ref" inside a schema. We point those
 * references at the schema's own Schema Object definition instead. The official definition only
 * requires a Schema Object to be an object or a boolean, so that is all that is checked: the
 * contents of Schema Objects are NOT validated deeply (a known limit, shown in the docs).
 */
function withStaticSchemaRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withStaticSchemaRefs);
  if (node !== null && typeof node === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) copy[key] = withStaticSchemaRefs(value);
    if (copy['$dynamicRef'] === '#meta') {
      delete copy['$dynamicRef'];
      copy['$ref'] = '#/$defs/schema';
    }
    return copy;
  }
  return node;
}

let compiled: ValidateFunction | null = null;
function validator(): ValidateFunction {
  // strict: false because the OpenAPI schema uses annotations Ajv does not know. Formats (such as
  // "uri") are not checked: a value with a wrong format is accepted, which is a known limit.
  compiled ??= new Ajv2020({ strict: false, allErrors: true, validateFormats: false }).compile(
    withStaticSchemaRefs(openapiV31) as object,
  );
  return compiled;
}

// Errors that only say "none of the alternatives matched" are noise when a specific error exists.
const GENERIC_KEYWORDS = new Set(['oneOf', 'anyOf', 'if', 'not', 'allOf']);

function describe(error: ErrorObject): string {
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required':
      return `Missing required field "${String(params['missingProperty'])}".`;
    case 'type':
      return `Must be ${Array.isArray(params['type']) ? (params['type'] as string[]).join(' or ') : String(params['type'])}.`;
    case 'additionalProperties':
      return `Unknown field "${String(params['additionalProperty'])}".`;
    case 'enum':
      return `Must be one of: ${((params['allowedValues'] as unknown[]) ?? []).map(String).join(', ')}.`;
    case 'const':
      return `Must be ${JSON.stringify(params['allowedValue'])}.`;
    default:
      return `${error.message ?? 'Is not valid.'}`.replace(/^./, (c) => c.toUpperCase());
  }
}

/** Structural problems against the official OpenAPI 3.1 schema, as readable issues. */
export function schemaIssues(document: unknown): { issues: Issue[]; truncated: boolean } {
  const validate = validator();
  if (validate(document)) return { issues: [], truncated: false };

  const all = validate.errors ?? [];
  const specific = all.filter((error) => !GENERIC_KEYWORDS.has(error.keyword));
  const chosen = specific.length > 0 ? specific : all;

  const seen = new Set<string>();
  const issues: Issue[] = [];
  for (const error of chosen) {
    const message = describe(error).slice(0, 300);
    const key = `${error.instancePath}|${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ code: 'SCHEMA', message, path: error.instancePath });
  }
  return {
    issues: issues.slice(0, REPORT_MAX_ISSUES),
    truncated: issues.length > REPORT_MAX_ISSUES,
  };
}
