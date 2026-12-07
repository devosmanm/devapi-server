import { lookupPath, parseJsonPath } from '../../shared/json-path.js';
import { MAX_VARIABLE_VALUE_LENGTH } from '../../shared/limits.js';
import type { ExtractRule } from '../requests/index.js';
import { describeBody } from './response-body.js';

/**
 * What happened to one "save a value from the response" row. Never carries the value itself:
 * the value may be a token, and only the environment (encrypted when marked secret) holds it.
 */
export type ExtractionStatus =
  'saved' | 'not_found' | 'not_simple' | 'too_long' | 'no_environment' | 'limit' | 'failed';

export type ExtractionDto = { variable: string; secret: boolean; status: ExtractionStatus };

export type PulledValue =
  | { rule: ExtractRule; ok: true; value: string }
  | { rule: ExtractRule; ok: false; status: ExtractionStatus };

export type ResponseForExtraction = {
  headers: readonly { name: string; value: string }[];
  body: Buffer;
  bodyTruncated: boolean;
  contentType: string | null;
};

/**
 * Reads the value each rule points at. Pure: no storage, no side effects. Only a string, number
 * or true/false can be saved (an object or null cannot become a variable), and a value longer
 * than a variable may hold is refused rather than cut.
 */
export function pullValues(
  rules: readonly ExtractRule[],
  response: ResponseForExtraction,
): PulledValue[] {
  let json: { ok: true; value: unknown } | { ok: false } | null = null;
  const readJson = (): { ok: true; value: unknown } | { ok: false } => {
    if (json) return json;
    const body = describeBody(response.body, response.contentType);
    if (body.text === null || response.bodyTruncated) return (json = { ok: false });
    try {
      json = { ok: true, value: JSON.parse(body.text) as unknown };
    } catch {
      json = { ok: false };
    }
    return json;
  };

  return rules.map((rule): PulledValue => {
    const fail = (status: ExtractionStatus): PulledValue => ({ rule, ok: false, status });
    let found: unknown;
    if (rule.from === 'header') {
      const wanted = rule.name.toLowerCase();
      const header = response.headers.find((h) => h.name.toLowerCase() === wanted);
      if (!header) return fail('not_found');
      found = header.value;
    } else {
      const parsed = parseJsonPath(rule.path);
      const body = readJson();
      if (!parsed.ok || !body.ok) return fail('not_found');
      const looked = lookupPath(body.value, parsed.segments);
      if (!looked.found) return fail('not_found');
      found = looked.value;
    }
    if (typeof found !== 'string' && typeof found !== 'number' && typeof found !== 'boolean') {
      return fail('not_simple');
    }
    const value = String(found);
    if (value.length > MAX_VARIABLE_VALUE_LENGTH) return fail('too_long');
    return { rule, ok: true, value };
  });
}
