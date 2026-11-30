import { HTTP_METHODS, type Issue } from './types.js';

// Checks that go beyond the JSON Schema: rules of the specification a schema cannot express, and
// constructs this app keeps but does not interpret. Everything here is defensive about shape,
// because it also runs on documents that failed the schema.

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const DEFAULT_DIALECT = 'https://spec.openapis.org/oas/3.1/dialect/base';

/** Escapes a name for use inside a JSON Pointer. */
const pointer = (...parts: string[]) =>
  parts.map((part) => `/${part.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

export type Findings = { errors: Issue[]; warnings: Issue[]; unsupported: Issue[] };

/** Looks a "#/a/b" reference up inside the same document. */
function resolvesInside(document: Json, ref: string): boolean {
  // Only JSON Pointer references are checked; an $anchor reference ("#name") is not.
  if (ref !== '#' && !ref.startsWith('#/')) return true;
  let current: unknown = document;
  const parts = ref.slice(1).split('/').slice(1);
  for (const raw of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return false;
    }
    const part = decoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return false;
      current = current[index];
    } else if (isObject(current) && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      return false;
    }
  }
  return true;
}

// Places where a value is example DATA, so a "$ref" inside is just text, not a reference.
const DATA_KEYS = new Set(['example', 'examples', 'default', 'enum', 'const']);

function checkReferences(document: Json, findings: Findings): void {
  const stack: { value: unknown; path: string }[] = [{ value: document, path: '' }];
  while (stack.length > 0) {
    const { value, path } = stack.pop() as { value: unknown; path: string };
    if (Array.isArray(value)) {
      value.forEach((item, index) => stack.push({ value: item, path: `${path}/${index}` }));
    } else if (isObject(value)) {
      const ref = value['$ref'];
      if (typeof ref === 'string') {
        if (!ref.startsWith('#')) {
          findings.unsupported.push({
            code: 'EXTERNAL_REF',
            message: `The reference "${ref.slice(0, 200)}" points outside this document. It is kept but never fetched or resolved.`,
            path: `${path}/$ref`,
          });
        } else if (!resolvesInside(document, ref)) {
          findings.warnings.push({
            code: 'UNRESOLVED_REF',
            message: `The reference "${ref.slice(0, 200)}" does not point to anything in this document.`,
            path: `${path}/$ref`,
          });
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (DATA_KEYS.has(key)) continue;
        stack.push({ value: child, path: `${path}${pointer(key)}` });
      }
    }
  }
}

function pathTemplateNames(path: string): string[] {
  return [...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1] as string);
}

function declaredPathParams(parameters: unknown): { names: Set<string>; hasRef: boolean } {
  const names = new Set<string>();
  let hasRef = false;
  if (Array.isArray(parameters)) {
    for (const parameter of parameters) {
      if (!isObject(parameter)) continue;
      if (typeof parameter['$ref'] === 'string') hasRef = true;
      else if (parameter['in'] === 'path' && typeof parameter['name'] === 'string') {
        names.add(parameter['name']);
      }
    }
  }
  return { names, hasRef };
}

export function operationsOf(pathItem: unknown): { method: string; operation: Json }[] {
  if (!isObject(pathItem)) return [];
  return HTTP_METHODS.flatMap((method) => {
    const operation = pathItem[method];
    return isObject(operation) ? [{ method, operation }] : [];
  });
}

export function runChecks(document: Json): Findings {
  const findings: Findings = { errors: [], warnings: [], unsupported: [] };
  const paths = isObject(document['paths']) ? document['paths'] : {};
  const components = isObject(document['components']) ? document['components'] : {};
  const schemes = isObject(components['securitySchemes']) ? components['securitySchemes'] : {};

  // ---- Operations ---------------------------------------------------------------------------
  const operationIds = new Map<string, string>();
  for (const [path, pathItem] of Object.entries(paths)) {
    if (!isObject(pathItem)) continue;
    const pathLevel = declaredPathParams(pathItem['parameters']);

    for (const { method, operation } of operationsOf(pathItem)) {
      const where = pointer('paths', path, method);

      // operationId must be unique across the whole document (the specification says MUST).
      const id = operation['operationId'];
      if (typeof id === 'string') {
        const first = operationIds.get(id);
        if (first !== undefined) {
          findings.errors.push({
            code: 'DUPLICATE_OPERATION_ID',
            message: `The operationId "${id.slice(0, 100)}" is also used at ${first}. Each must be unique.`,
            path: `${where}/operationId`,
          });
        } else operationIds.set(id, where);
      }

      // Path parameters: every {name} in the path should be declared, and vice versa.
      const operationLevel = declaredPathParams(operation['parameters']);
      if (!pathLevel.hasRef && !operationLevel.hasRef) {
        const declared = new Set([...pathLevel.names, ...operationLevel.names]);
        const used = pathTemplateNames(path);
        for (const name of used) {
          if (!declared.has(name)) {
            findings.warnings.push({
              code: 'PATH_PARAMETER_MISSING',
              message: `The path uses {${name}} but this operation does not declare a path parameter called "${name}".`,
              path: `${where}/parameters`,
            });
          }
        }
        for (const name of declared) {
          if (!used.includes(name)) {
            findings.warnings.push({
              code: 'PATH_PARAMETER_UNUSED',
              message: `The path parameter "${name}" does not appear in the path "${path.slice(0, 200)}".`,
              path: `${where}/parameters`,
            });
          }
        }
      }

      // Security requirements must name a scheme that exists.
      const requirements = operation['security'];
      if (Array.isArray(requirements)) {
        for (const requirement of requirements) {
          if (!isObject(requirement)) continue;
          for (const name of Object.keys(requirement)) {
            if (!Object.prototype.hasOwnProperty.call(schemes, name)) {
              findings.warnings.push({
                code: 'UNDEFINED_SECURITY_SCHEME',
                message: `The security requirement "${name.slice(0, 100)}" is not defined in components.securitySchemes.`,
                path: `${where}/security`,
              });
            }
          }
        }
      }

      // Kept, not interpreted.
      if (isObject(operation['callbacks']) && Object.keys(operation['callbacks']).length > 0) {
        findings.unsupported.push({
          code: 'CALLBACKS',
          message: 'Callbacks are kept in the document but are not interpreted by this app.',
          path: `${where}/callbacks`,
        });
      }
      const responses = isObject(operation['responses']) ? operation['responses'] : {};
      for (const [status, response] of Object.entries(responses)) {
        if (
          isObject(response) &&
          isObject(response['links']) &&
          Object.keys(response['links']).length > 0
        ) {
          findings.unsupported.push({
            code: 'LINKS',
            message: 'Response links are kept in the document but are not interpreted by this app.',
            path: `${where}/responses${pointer(status)}/links`,
          });
        }
      }
    }
  }

  // Top-level security requirements.
  if (Array.isArray(document['security'])) {
    for (const requirement of document['security']) {
      if (!isObject(requirement)) continue;
      for (const name of Object.keys(requirement)) {
        if (!Object.prototype.hasOwnProperty.call(schemes, name)) {
          findings.warnings.push({
            code: 'UNDEFINED_SECURITY_SCHEME',
            message: `The security requirement "${name.slice(0, 100)}" is not defined in components.securitySchemes.`,
            path: '/security',
          });
        }
      }
    }
  }

  // ---- Constructs that are kept but not interpreted ------------------------------------------
  if (isObject(document['webhooks']) && Object.keys(document['webhooks']).length > 0) {
    findings.unsupported.push({
      code: 'WEBHOOKS',
      message: 'Webhooks are kept in the document but are not interpreted by this app.',
      path: '/webhooks',
    });
  }
  if (isObject(components['pathItems']) && Object.keys(components['pathItems']).length > 0) {
    findings.unsupported.push({
      code: 'COMPONENT_PATH_ITEMS',
      message: 'Reusable path items are kept in the document but are not interpreted by this app.',
      path: '/components/pathItems',
    });
  }
  const dialect = document['jsonSchemaDialect'];
  if (typeof dialect === 'string' && dialect !== DEFAULT_DIALECT) {
    findings.unsupported.push({
      code: 'CUSTOM_DIALECT',
      message: `A custom JSON Schema dialect (${dialect.slice(0, 200)}) is kept but not interpreted.`,
      path: '/jsonSchemaDialect',
    });
  }

  checkReferences(document, findings);
  return findings;
}
