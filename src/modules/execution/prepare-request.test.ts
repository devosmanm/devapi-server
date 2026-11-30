import { describe, expect, it } from 'vitest';
import { AppError } from '../../shared/errors/app-error.js';
import type { RequestConfig } from '../requests/index.js';
import { prepareRequest } from './prepare-request.js';

const config = (partial: Partial<RequestConfig> = {}): RequestConfig => ({
  queryParams: [],
  headers: [],
  body: { type: 'none' },
  ...partial,
});
const row = (key: string, value: string, enabled = true) => ({ key, value, enabled });
const prepare = (urlTemplate: string, cfg: RequestConfig = config(), method = 'GET') =>
  prepareRequest({ method, urlTemplate, config: cfg });

function problemsOf(fn: () => unknown): { field: string; message: string }[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error.details ?? [];
    throw error;
  }
  throw new Error('Expected a validation error');
}

describe('prepareRequest: the happy path', () => {
  it('builds a simple GET', () => {
    const request = prepare('https://api.example.com/users');
    expect(request).toMatchObject({
      method: 'GET',
      url: 'https://api.example.com/users',
      body: null,
      timeoutMs: 30_000,
    });
  });

  it('appends enabled query parameters, encodes them, and skips disabled or unnamed rows', () => {
    const request = prepare(
      'https://api.example.com/search?existing=1',
      config({
        queryParams: [
          row('q', 'a b&c'),
          row('off', 'x', false),
          row('', 'no-name'),
          row('page', '2'),
        ],
      }),
    );
    expect(request.url).toBe('https://api.example.com/search?existing=1&q=a+b%26c&page=2');
  });

  it('sends only enabled headers and keeps the casing the user typed', () => {
    const request = prepare(
      'https://api.example.com/',
      config({
        headers: [row('X-Trace', 'abc'), row('X-Off', 'no', false), row(' Accept ', 'text/plain')],
      }),
    );
    expect(request.headers).toEqual({ 'X-Trace': 'abc', Accept: 'text/plain' });
  });

  it('combines repeated headers into one entry', () => {
    const request = prepare(
      'https://api.example.com/',
      config({ headers: [row('X-Tag', 'a'), row('x-tag', 'b'), row('X-TAG', 'c')] }),
    );
    expect(request.headers).toEqual({ 'X-Tag': ['a', 'b', 'c'] });
  });

  it('allows Authorization and Cookie headers typed by the user (they are sent, never stored)', () => {
    const request = prepare(
      'https://api.example.com/',
      config({ headers: [row('Authorization', 'Bearer abc'), row('Cookie', 'sid=1')] }),
    );
    expect(request.headers).toMatchObject({ Authorization: 'Bearer abc', Cookie: 'sid=1' });
  });

  it('caps the timeout at 60 seconds and defaults to 30', () => {
    expect(prepare('https://a.test/', config({ timeoutMs: 5_000 })).timeoutMs).toBe(5_000);
    expect(prepare('https://a.test/', config({ timeoutMs: 60_000 })).timeoutMs).toBe(60_000);
    expect(prepare('https://a.test/').timeoutMs).toBe(30_000);
  });
});

describe('prepareRequest: bodies', () => {
  it('sends a JSON body with a default content type', () => {
    const request = prepare(
      'https://a.test/',
      config({ body: { type: 'json', content: '{"a":1}' } }),
      'POST',
    );
    expect(request.body?.toString()).toBe('{"a":1}');
    expect(request.headers['Content-Type']).toBe('application/json');
  });

  it('sends a text body and a form body', () => {
    const text = prepare(
      'https://a.test/',
      config({ body: { type: 'text', content: 'hi' } }),
      'PUT',
    );
    expect(text.headers['Content-Type']).toBe('text/plain; charset=utf-8');

    const form = prepare(
      'https://a.test/',
      config({
        body: { type: 'form', fields: [row('a', '1 2'), row('b', 'x&y'), row('off', 'z', false)] },
      }),
      'POST',
    );
    expect(form.body?.toString()).toBe('a=1+2&b=x%26y');
    expect(form.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
  });

  it('does not override a Content-Type the user set', () => {
    const request = prepare(
      'https://a.test/',
      config({
        headers: [row('content-type', 'application/vnd.api+json')],
        body: { type: 'json', content: '{}' },
      }),
      'POST',
    );
    expect(request.headers).toEqual({ 'content-type': 'application/vnd.api+json' });
  });

  it('treats an empty body as no body', () => {
    const request = prepare(
      'https://a.test/',
      config({ body: { type: 'json', content: '' } }),
      'POST',
    );
    expect(request.body).toBeNull();
    expect(request.headers['Content-Type']).toBeUndefined();
  });

  it('counts the body in bytes, not characters', () => {
    // 3 million three-byte characters is 9 MB, over the 5 MB limit, although only 3M characters.
    const content = '€'.repeat(3_000_000);
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ body: { type: 'text', content } }), 'POST'),
    );
    expect(problem?.field).toBe('config.body');
  });

  it.each(['GET', 'HEAD'])('refuses a body on %s instead of silently dropping it', (method) => {
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ body: { type: 'json', content: '{}' } }), method),
    );
    expect(problem?.field).toBe('config.body');
    expect(problem?.message).toContain(method);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('allows a body on %s', (method) => {
    expect(() =>
      prepare('https://a.test/', config({ body: { type: 'text', content: 'x' } }), method),
    ).not.toThrow();
  });
});

describe('prepareRequest: things that must be refused', () => {
  it('refuses headers the engine controls itself', () => {
    for (const name of [
      'Host',
      'Content-Length',
      'Connection',
      'Transfer-Encoding',
      'Expect',
      'Accept-Encoding',
      'TE',
      'Upgrade',
    ]) {
      const [problem] = problemsOf(() =>
        prepare('https://a.test/', config({ headers: [row(name, 'x')] })),
      );
      expect(problem?.field, name).toBe('config.headers.0.key');
    }
  });

  it('ignores a forbidden header that is switched off', () => {
    expect(() =>
      prepare('https://a.test/', config({ headers: [row('Host', 'x', false)] })),
    ).not.toThrow();
  });

  it('refuses header names with spaces or separators', () => {
    for (const name of ['Bad Name', 'Bad:Name', 'Bad\tName', 'Ünicode']) {
      const [problem] = problemsOf(() =>
        prepare('https://a.test/', config({ headers: [row(name, 'x')] })),
      );
      expect(problem?.field, name).toBe('config.headers.0.key');
    }
  });

  it('refuses a header named __proto__, which would act on the headers object instead of being sent', () => {
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ headers: [row('__proto__', 'x')] })),
    );
    expect(problem?.field).toBe('config.headers.0.key');
  });

  it('treats other object-property names as ordinary headers', () => {
    const request = prepare(
      'https://a.test/',
      config({
        headers: [row('constructor', 'a'), row('toString', 'b'), row('hasOwnProperty', 'c')],
      }),
    );
    expect(request.headers).toEqual({ constructor: 'a', toString: 'b', hasOwnProperty: 'c' });
    expect(Object.getPrototypeOf(request.headers)).toBe(Object.prototype); // nothing was polluted
  });

  it('applies the configured timeouts', () => {
    const timeouts = { defaultMs: 5_000, maxMs: 10_000 };
    const run = (timeoutMs?: number) =>
      prepareRequest({
        method: 'GET',
        urlTemplate: 'https://a.test/',
        config: config(timeoutMs === undefined ? {} : { timeoutMs }),
        timeouts,
      }).timeoutMs;
    expect(run()).toBe(5_000);
    expect(run(8_000)).toBe(8_000);
    expect(run(60_000)).toBe(10_000);
  });

  it('refuses header values that could inject another header', () => {
    for (const value of ['a\r\nInjected: 1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u007fb']) {
      const [problem] = problemsOf(() =>
        prepare('https://a.test/', config({ headers: [row('X-Test', value)] })),
      );
      expect(problem?.field, JSON.stringify(value)).toBe('config.headers.0.value');
    }
  });

  it('allows a tab inside a header value', () => {
    expect(() =>
      prepare('https://a.test/', config({ headers: [row('X-Test', 'a\tb')] })),
    ).not.toThrow();
  });

  it('refuses an empty, relative or credential-bearing URL', () => {
    for (const url of [
      '',
      '   ',
      '/relative',
      'example.com/x',
      'https://user:pass@a.test/',
      'https://u@a.test/',
    ]) {
      const [problem] = problemsOf(() => prepare(url));
      expect(problem?.field, url).toBe('urlTemplate');
    }
  });

  it('refuses a URL over 8 KB', () => {
    const [problem] = problemsOf(() => prepare(`https://a.test/${'a'.repeat(9000)}`));
    expect(problem?.message).toMatch(/too long/);
  });

  it('says which variables are unresolved, never inventing values', () => {
    const [problem] = problemsOf(() =>
      prepare(
        '{{baseUrl}}/users',
        config({
          headers: [row('Authorization', 'Bearer {{ apiToken }}')],
          queryParams: [row('k', '{{key}}'), row('off', '{{ignored}}', false)],
        }),
      ),
    );
    expect(problem?.field).toBe('urlTemplate');
    expect(problem?.message).toContain('baseUrl');
    expect(problem?.message).toContain('apiToken');
    expect(problem?.message).toContain('key');
    expect(problem?.message).not.toContain('ignored'); // a disabled row is not sent
  });

  it('reports every problem at once', () => {
    const problems = problemsOf(() =>
      prepare('', config({ headers: [row('Bad Name', 'x'), row('X', 'a\nb')] })),
    );
    expect(problems.map((p) => p.field).sort()).toEqual([
      'config.headers.0.key',
      'config.headers.1.value',
      'urlTemplate',
    ]);
  });

  it('returns a 422 validation error', () => {
    try {
      prepare('');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).code).toBe('VALIDATION_ERROR');
    }
  });
});
