import { describe, expect, it } from 'vitest';
import type { ExecutionResultDto } from '../execution/index.js';
import type { AssertionDto } from './assertions.types.js';
import { evaluateAssertions, summarize } from './evaluate.js';

type ResponseOver = Partial<NonNullable<ExecutionResultDto['response']>>;

const responseOf = (over: ResponseOver = {}, durationMs = 120): ExecutionResultDto => ({
  outcome: 'response',
  durationMs,
  redirects: [],
  response: {
    statusCode: 200,
    statusText: 'OK',
    headers: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Trace', value: 'abc-123' },
      { name: 'Set-Cookie', value: 'sid=SECRET-COOKIE' },
      { name: 'Set-Cookie', value: 'theme=dark' },
    ],
    contentType: 'application/json',
    bodyText: JSON.stringify({
      user: { name: 'Ada', id: 7, admin: false, nothing: null },
      items: [1, 2],
      token: 'x'.repeat(100),
    }),
    bodyIsBinary: false,
    bodyTruncated: false,
    sizeBytes: 100,
    finalUrl: 'https://a.test/',
    ...over,
  },
});
const transportError: ExecutionResultDto = {
  outcome: 'transport_error',
  durationMs: 5,
  redirects: [],
  transportError: { code: 'TIMEOUT', message: 'too slow' },
};

let counter = 0;
// Omit that keeps each member of the union apart (a plain Omit would merge them).
type WithoutIdAndEnabled<T> = T extends unknown
  ? Omit<T, 'id' | 'enabled'> & { enabled?: boolean }
  : never;
const A = (spec: WithoutIdAndEnabled<AssertionDto>): AssertionDto =>
  ({ enabled: true, ...spec, id: `a${++counter}` }) as AssertionDto;
const run = (spec: Parameters<typeof A>[0], execution = responseOf()) =>
  evaluateAssertions([A(spec)], execution)[0]!;

describe('status', () => {
  it('equals and notEquals', () => {
    expect(run({ type: 'status', operator: 'equals', expected: 200 })).toMatchObject({
      status: 'passed',
    });
    const miss = run({ type: 'status', operator: 'equals', expected: 201 });
    expect(miss).toMatchObject({ status: 'failed', message: 'Expected status 201 but got 200.' });
    expect(run({ type: 'status', operator: 'notEquals', expected: 404 }).status).toBe('passed');
    expect(run({ type: 'status', operator: 'notEquals', expected: 200 }).status).toBe('failed');
  });

  it('judges an HTTP error status by its number like any other', () => {
    const notFound = responseOf({ statusCode: 404, statusText: 'Not Found' });
    expect(run({ type: 'status', operator: 'equals', expected: 404 }, notFound).status).toBe(
      'passed',
    );
    expect(run({ type: 'status', operator: 'equals', expected: 200 }, notFound).status).toBe(
      'failed',
    );
  });
});

describe('duration', () => {
  it('passes only strictly under the limit', () => {
    expect(run({ type: 'duration', operator: 'lessThan', expected: 500 }).status).toBe('passed');
    expect(run({ type: 'duration', operator: 'lessThan', expected: 120 }).status).toBe('failed');
    expect(run({ type: 'duration', operator: 'lessThan', expected: 100 })).toMatchObject({
      status: 'failed',
      message: 'The response took 120 ms, which is not under 100 ms.',
    });
  });
});

describe('body contains', () => {
  it('searches text, case-sensitively', () => {
    expect(run({ type: 'bodyContains', operator: 'contains', expected: 'Ada' }).status).toBe(
      'passed',
    );
    expect(run({ type: 'bodyContains', operator: 'contains', expected: 'ada' }).status).toBe(
      'failed',
    );
    expect(run({ type: 'bodyContains', operator: 'notContains', expected: 'Grace' }).status).toBe(
      'passed',
    );
    expect(run({ type: 'bodyContains', operator: 'notContains', expected: 'Ada' }).status).toBe(
      'failed',
    );
  });

  it('does not treat the text as a pattern', () => {
    const body = responseOf({ bodyText: 'a.b (c) [d] *' });
    expect(run({ type: 'bodyContains', operator: 'contains', expected: '.*' }, body).status).toBe(
      'failed',
    );
    expect(
      run({ type: 'bodyContains', operator: 'contains', expected: '(c) [d]' }, body).status,
    ).toBe('passed');
  });

  it('cannot judge a binary body, or a cut one that lacks the text', () => {
    const binary = responseOf({ bodyText: null, bodyIsBinary: true });
    expect(run({ type: 'bodyContains', operator: 'contains', expected: 'x' }, binary).status).toBe(
      'error',
    );

    const cut = responseOf({ bodyText: 'start', bodyTruncated: true });
    expect(run({ type: 'bodyContains', operator: 'contains', expected: 'start' }, cut).status).toBe(
      'passed',
    );
    expect(run({ type: 'bodyContains', operator: 'contains', expected: 'end' }, cut).status).toBe(
      'error',
    );
    expect(
      run({ type: 'bodyContains', operator: 'notContains', expected: 'end' }, cut).status,
    ).toBe('error');
    expect(
      run({ type: 'bodyContains', operator: 'notContains', expected: 'start' }, cut).status,
    ).toBe('failed');
  });
});

describe('json path', () => {
  const eq = (path: string, expected: string | number | boolean | null) =>
    run({ type: 'jsonPath', path, operator: 'equals', expected });

  it('compares values strictly, by type', () => {
    expect(eq('$.user.name', 'Ada').status).toBe('passed');
    expect(eq('$.user.id', 7).status).toBe('passed');
    expect(eq('$.user.admin', false).status).toBe('passed');
    expect(eq('$.user.nothing', null).status).toBe('passed');
    expect(eq('$.items[1]', 2).status).toBe('passed');

    const wrongType = eq('$.user.id', '7');
    expect(wrongType.status).toBe('failed');
    expect(wrongType.message).toBe('$.user.id is 7 (number), expected "7" (string).');
    expect(eq('$.user.name', 'Grace').status).toBe('failed');
  });

  it('exists, notExists and notEquals', () => {
    expect(run({ type: 'jsonPath', path: '$.user.nothing', operator: 'exists' }).status).toBe(
      'passed',
    ); // null exists
    expect(run({ type: 'jsonPath', path: '$.user.missing', operator: 'exists' }).status).toBe(
      'failed',
    );
    expect(run({ type: 'jsonPath', path: '$.user.missing', operator: 'notExists' }).status).toBe(
      'passed',
    );
    expect(run({ type: 'jsonPath', path: '$.user.name', operator: 'notExists' }).status).toBe(
      'failed',
    );
    expect(
      run({ type: 'jsonPath', path: '$.user.name', operator: 'notEquals', expected: 'Grace' })
        .status,
    ).toBe('passed');
    expect(
      run({ type: 'jsonPath', path: '$.user.name', operator: 'notEquals', expected: 'Ada' }).status,
    ).toBe('failed');
    expect(eq('$.nope', 'x')).toMatchObject({
      status: 'failed',
      message: '$.nope does not exist.',
    });
  });

  it('does not copy long or structured response values into its messages', () => {
    const long = eq('$.token', 'other');
    expect(long.message).toContain('a string of 100 characters');
    expect(long.message).not.toContain('xxxx');
    expect(eq('$.user', 'x').message).toContain('an object');
    expect(eq('$.items', 'x').message).toContain('an array of 2 items');
  });

  it('cannot read a body that is not JSON, is binary, or was cut', () => {
    expect(eq('$.a', 'x')).toBeDefined();
    const text = responseOf({ bodyText: 'plain words', contentType: 'text/plain' });
    expect(run({ type: 'jsonPath', path: '$.a', operator: 'exists' }, text)).toMatchObject({
      status: 'error',
      message: 'The response body is not valid JSON.',
    });
    const binary = responseOf({ bodyText: null, bodyIsBinary: true });
    expect(run({ type: 'jsonPath', path: '$.a', operator: 'exists' }, binary).status).toBe('error');
    const cut = responseOf({ bodyText: '{"a": 1', bodyTruncated: true });
    expect(run({ type: 'jsonPath', path: '$.a', operator: 'exists' }, cut).message).toMatch(
      /cut at the size limit/,
    );
    const empty = responseOf({ bodyText: '' });
    expect(run({ type: 'jsonPath', path: '$', operator: 'exists' }, empty).status).toBe('error');
  });

  it('reads JSON even when the server labelled it as text', () => {
    const mislabelled = responseOf({ contentType: 'text/plain', bodyText: '{"ok":true}' });
    expect(
      run({ type: 'jsonPath', path: '$.ok', operator: 'equals', expected: true }, mislabelled)
        .status,
    ).toBe('passed');
  });

  it('reports an invalid stored path instead of throwing', () => {
    const result = run({ type: 'jsonPath', path: '$..a', operator: 'exists' });
    expect(result.status).toBe('error');
    expect(result.message).toMatch(/path is not valid/);
  });

  it('survives a document that tries to look like a prototype', () => {
    const hostile = responseOf({ bodyText: '{"__proto__":{"admin":true},"constructor":"x"}' });
    expect(run({ type: 'jsonPath', path: '$.admin', operator: 'exists' }, hostile).status).toBe(
      'failed',
    );
    expect(
      run({ type: 'jsonPath', path: '$.constructor', operator: 'equals', expected: 'x' }, hostile)
        .status,
    ).toBe('passed');
  });
});

describe('header', () => {
  it('finds headers by name, ignoring case', () => {
    expect(run({ type: 'header', name: 'content-type', operator: 'exists' }).status).toBe('passed');
    expect(run({ type: 'header', name: 'X-Missing', operator: 'exists' }).status).toBe('failed');
    expect(run({ type: 'header', name: 'X-Missing', operator: 'notExists' }).status).toBe('passed');
    expect(run({ type: 'header', name: 'x-trace', operator: 'notExists' }).status).toBe('failed');
    expect(
      run({ type: 'header', name: 'X-TRACE', operator: 'equals', expected: 'abc-123' }).status,
    ).toBe('passed');
    expect(
      run({ type: 'header', name: 'X-Trace', operator: 'equals', expected: 'ABC-123' }).status,
    ).toBe('failed'); // value: case matters
    expect(
      run({ type: 'header', name: 'X-Trace', operator: 'contains', expected: 'c-1' }).status,
    ).toBe('passed');
  });

  it('accepts a match in any of several headers with the same name', () => {
    expect(
      run({ type: 'header', name: 'Set-Cookie', operator: 'contains', expected: 'theme=dark' })
        .status,
    ).toBe('passed');
  });

  it('never repeats a credential header’s value in a message', () => {
    const result = run({
      type: 'header',
      name: 'Set-Cookie',
      operator: 'equals',
      expected: 'sid=OTHER-SECRET',
    });
    expect(result.status).toBe('failed');
    expect(result.message).not.toContain('SECRET');
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).toContain('the expected value');
  });
});

describe('the whole run', () => {
  it('fails every enabled assertion when no response came back, and still skips switched-off ones', () => {
    const results = evaluateAssertions(
      [
        A({ type: 'status', operator: 'equals', expected: 200 }),
        A({ type: 'duration', operator: 'lessThan', expected: 1000 }),
        A({ type: 'status', operator: 'equals', expected: 200, enabled: false }),
      ],
      transportError,
    );
    expect(results.map((r) => r.status)).toEqual(['failed', 'failed', 'skipped']);
    expect(results[0]!.message).toContain('TIMEOUT');
  });

  it('returns one result per assertion, in order, with its id', () => {
    const list = [
      A({ type: 'status', operator: 'equals', expected: 200 }),
      A({ type: 'status', operator: 'equals', expected: 500 }),
      A({ type: 'header', name: 'X-Trace', operator: 'exists', enabled: false }),
      A({ type: 'bodyContains', operator: 'contains', expected: 'x' }),
    ];
    const results = evaluateAssertions(
      list,
      responseOf({ bodyText: 'a', contentType: 'text/plain' }),
    );
    expect(results.map((r) => r.assertionId)).toEqual(list.map((a) => a.id));
    expect(summarize(results)).toEqual({ total: 4, passed: 1, failed: 2, errors: 0, skipped: 1 });
  });

  it('is deterministic: the same response gives the same results', () => {
    const list = [
      A({ type: 'jsonPath', path: '$.user.name', operator: 'equals', expected: 'Ada' }),
      A({ type: 'status', operator: 'equals', expected: 200 }),
    ];
    const execution = responseOf();
    expect(evaluateAssertions(list, execution)).toEqual(evaluateAssertions(list, execution));
  });

  it('does not run an empty list', () => {
    expect(evaluateAssertions([], responseOf())).toEqual([]);
    expect(summarize([])).toEqual({ total: 0, passed: 0, failed: 0, errors: 0, skipped: 0 });
  });
});
