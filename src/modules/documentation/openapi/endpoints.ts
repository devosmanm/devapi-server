import { operationsOf } from './checks.js';

export type EndpointDto = {
  method: string;
  path: string;
  summary: string | null;
  operationId: string | null;
  tags: string[];
  deprecated: boolean;
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const short = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : null;

export const MAX_ENDPOINTS_LISTED = 2000;

/** The operations of a stored document, for display. Text is untrusted and only ever shown as text. */
export function listEndpoints(document: unknown): { endpoints: EndpointDto[]; truncated: boolean } {
  const endpoints: EndpointDto[] = [];
  let truncated = false;
  const paths = isObject(document) && isObject(document['paths']) ? document['paths'] : {};
  for (const [path, item] of Object.entries(paths)) {
    for (const { method, operation } of operationsOf(item)) {
      if (endpoints.length >= MAX_ENDPOINTS_LISTED) {
        truncated = true;
        break;
      }
      endpoints.push({
        method: method.toUpperCase(),
        path: path.slice(0, 500),
        summary: short(operation['summary'], 200),
        operationId: short(operation['operationId'], 200),
        tags: Array.isArray(operation['tags'])
          ? operation['tags']
              .filter((tag): tag is string => typeof tag === 'string')
              .map((tag) => tag.slice(0, 100))
              .slice(0, 20)
          : [],
        deprecated: operation['deprecated'] === true,
      });
    }
    if (truncated) break;
  }
  return { endpoints, truncated };
}
