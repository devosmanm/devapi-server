import { isRedactedHeaderName } from '../../shared/sensitive-names.js';
import type { ExecutionResultDto } from '../execution/index.js';
import { lookupPath, parseJsonPath } from '../../shared/json-path.js';
import type {
  AssertionDto,
  AssertionResult,
  AssertionResultStatus,
  Scalar,
  TestSummary,
} from './assertions.types.js';

// The evaluator: a fixed set of comparisons over the response the execution pipeline returned.
// No eval, no Function, no scripts, no regular expressions from users. Messages are short and
// never echo large or sensitive response values (see `show`).

const SHOWN_CHARS = 60;

/** A value for a message: short, and for long strings only their length. */
function show(value: unknown): string {
  if (typeof value === 'string') {
    return value.length <= SHOWN_CHARS
      ? JSON.stringify(value)
      : `a string of ${value.length} characters`;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) return `an array of ${value.length} items`;
  return 'an object';
}

const typeName = (value: unknown) =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

type Response = NonNullable<ExecutionResultDto['response']>;
type Outcome = { status: AssertionResultStatus; message: string };
const pass = (message: string): Outcome => ({ status: 'passed', message });
const fail = (message: string): Outcome => ({ status: 'failed', message });
const cannot = (message: string): Outcome => ({ status: 'error', message });

/** The body as JSON, parsed at most once per test. */
function makeBodyReader(response: Response) {
  let parsed: { ok: true; value: unknown } | { ok: false; reason: string } | null = null;
  return (): { ok: true; value: unknown } | { ok: false; reason: string } => {
    if (parsed) return parsed;
    if (response.bodyIsBinary || response.bodyText === null) {
      parsed = { ok: false, reason: 'The response body is binary, not JSON.' };
    } else if (response.bodyTruncated) {
      parsed = {
        ok: false,
        reason: 'The response was cut at the size limit, so its JSON is incomplete.',
      };
    } else {
      try {
        parsed = { ok: true, value: JSON.parse(response.bodyText) as unknown };
      } catch {
        parsed = { ok: false, reason: 'The response body is not valid JSON.' };
      }
    }
    return parsed;
  };
}

function scalarEquals(actual: unknown, expected: Scalar): boolean {
  // Strict: the number 1 is not the text "1".
  return actual === expected;
}

function evaluateOne(
  assertion: AssertionDto,
  execution: ExecutionResultDto,
  response: Response,
  readJson: ReturnType<typeof makeBodyReader>,
): Outcome {
  switch (assertion.type) {
    case 'status': {
      const equal = response.statusCode === assertion.expected;
      if (assertion.operator === 'equals') {
        return equal
          ? pass(`Status is ${response.statusCode}.`)
          : fail(`Expected status ${assertion.expected} but got ${response.statusCode}.`);
      }
      return equal
        ? fail(`Expected the status not to be ${assertion.expected}, but it is.`)
        : pass(`Status is ${response.statusCode}, not ${assertion.expected}.`);
    }

    case 'duration':
      return execution.durationMs < assertion.expected
        ? pass(
            `The response took ${Math.round(execution.durationMs)} ms (limit ${assertion.expected} ms).`,
          )
        : fail(
            `The response took ${Math.round(execution.durationMs)} ms, which is not under ${assertion.expected} ms.`,
          );

    case 'bodyContains': {
      if (response.bodyIsBinary || response.bodyText === null) {
        return cannot('The response body is binary, so it cannot be searched for text.');
      }
      const found = response.bodyText.includes(assertion.expected);
      if (assertion.operator === 'contains') {
        if (found) return pass('The body contains the text.');
        return response.bodyTruncated
          ? cannot(
              'The response was cut at the size limit, so it could not be searched completely.',
            )
          : fail('The body does not contain the text.');
      }
      if (found) return fail('The body contains the text, but it should not.');
      return response.bodyTruncated
        ? cannot('The response was cut at the size limit, so it could not be searched completely.')
        : pass('The body does not contain the text.');
    }

    case 'jsonPath': {
      const body = readJson();
      if (!body.ok) return cannot(body.reason);
      const parsed = parseJsonPath(assertion.path);
      if (!parsed.ok) return cannot(`The path is not valid: ${parsed.message}`);
      const found = lookupPath(body.value, parsed.segments);

      if (assertion.operator === 'exists') {
        return found.found
          ? pass(`${assertion.path} exists.`)
          : fail(`${assertion.path} does not exist.`);
      }
      if (assertion.operator === 'notExists') {
        return found.found
          ? fail(`${assertion.path} exists, but it should not.`)
          : pass(`${assertion.path} does not exist.`);
      }
      if (!found.found) return fail(`${assertion.path} does not exist.`);
      // Only the comparing operators carry a value; the type system cannot see that here.
      const expected = 'expected' in assertion ? assertion.expected : undefined;
      if (expected === undefined) return cannot('This assertion has no value to compare with.');
      const equal = scalarEquals(found.value, expected);
      if (assertion.operator === 'equals') {
        return equal
          ? pass(`${assertion.path} equals ${show(expected)}.`)
          : fail(
              `${assertion.path} is ${show(found.value)} (${typeName(found.value)}), expected ${show(expected)} (${typeName(expected)}).`,
            );
      }
      return equal
        ? fail(`${assertion.path} equals ${show(expected)}, but it should not.`)
        : pass(`${assertion.path} is not ${show(expected)}.`);
    }

    case 'header': {
      const wanted = assertion.name.toLowerCase();
      const values = response.headers
        .filter((h) => h.name.toLowerCase() === wanted)
        .map((h) => h.value);
      // A credential header's value is never repeated in a message.
      const secret = isRedactedHeaderName(assertion.name);
      const display = (value: string) => (secret ? '[REDACTED]' : show(value));

      if (assertion.operator === 'exists') {
        return values.length > 0
          ? pass(`The ${assertion.name} header is present.`)
          : fail(`The ${assertion.name} header is missing.`);
      }
      if (assertion.operator === 'notExists') {
        return values.length > 0
          ? fail(`The ${assertion.name} header is present, but it should not be.`)
          : pass(`The ${assertion.name} header is absent.`);
      }
      if (values.length === 0) return fail(`The ${assertion.name} header is missing.`);
      const expected = 'expected' in assertion ? assertion.expected : undefined;
      if (expected === undefined) return cannot('This assertion has no value to compare with.');
      const matches =
        assertion.operator === 'equals'
          ? values.some((value) => value === expected)
          : values.some((value) => value.includes(expected));
      const verb = assertion.operator === 'equals' ? 'equal' : 'contain';
      return matches
        ? pass(`The ${assertion.name} header does ${verb} the expected value.`)
        : fail(
            `The ${assertion.name} header is ${display(values[0] as string)}, which does not ${verb} ${secret ? 'the expected value' : show(expected)}.`,
          );
    }
  }
}

/** One result per assertion, in order. Switched-off assertions are `skipped`, never evaluated. */
export function evaluateAssertions(
  assertions: readonly AssertionDto[],
  execution: ExecutionResultDto,
): AssertionResult[] {
  const response = execution.outcome === 'response' ? execution.response : undefined;
  const readJson = response ? makeBodyReader(response) : null;

  return assertions.map((assertion): AssertionResult => {
    if (!assertion.enabled) {
      return { assertionId: assertion.id, status: 'skipped', message: 'Switched off.' };
    }
    if (!response || !readJson) {
      const code = execution.transportError?.code ?? 'UNKNOWN';
      return {
        assertionId: assertion.id,
        status: 'failed',
        message: `No response was received (${code}), so this could not pass.`,
      };
    }
    try {
      return {
        assertionId: assertion.id,
        ...evaluateOne(assertion, execution, response, readJson),
      };
    } catch {
      // An evaluator bug must never take the whole test down or leak what it was looking at.
      return {
        assertionId: assertion.id,
        status: 'error',
        message: 'This assertion could not be checked.',
      };
    }
  });
}

export function summarize(results: readonly AssertionResult[]): TestSummary {
  const count = (status: AssertionResultStatus) =>
    results.filter((r) => r.status === status).length;
  return {
    total: results.length,
    passed: count('passed'),
    failed: count('failed'),
    errors: count('error'),
    skipped: count('skipped'),
  };
}
