import { describe, expect, it } from 'vitest';
import { AppError } from '../../shared/errors/app-error.js';
import type { ResolvedVariables } from '../../shared/variables.js';
import type { RequestConfig } from '../requests/index.js';
import { prepareRequest } from './prepare-request.js';

const config = (partial: Partial<RequestConfig> = {}): RequestConfig => ({
  queryParams: [],
  headers: [],
  body: { type: 'none' },
  ...partial,
});
const row = (key: string, value: string, enabled = true) => ({ key, value, enabled });
const vars = (entries: Record<string, string>, secrets: string[] = []): ResolvedVariables =>
  new Map(Object.entries(entries).map(([k, v]) => [k, { value: v, secret: secrets.includes(k) }]));

function prepare(
  urlTemplate: string,
  cfg: RequestConfig,
  variables?: ResolvedVariables,
  method = 'GET',
) {
  return prepareRequest({
    method,
    urlTemplate,
    config: cfg,
    ...(variables ? { variables, environmentName: 'Local' } : {}),
  });
}

function problemsOf(fn: () => unknown): { field: string; message: string }[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error.details ?? [];
    throw error;
  }
  throw new Error('Expected a validation error');
}

describe('variables: where they are filled in', () => {
  const v = vars({ baseUrl: 'https://api.example.com', id: '42', token: 'T-1', name: 'a b' });

  it('fills the URL, query parameters, header values and every body type', () => {
    const request = prepare(
      '{{baseUrl}}/users/{{id}}',
      config({
        queryParams: [row('who', '{{name}}')],
        headers: [row('Authorization', 'Bearer {{ token }}')],
        body: { type: 'json', content: '{"id":"{{id}}"}' },
      }),
      v,
      'POST',
    );
    expect(request.url).toBe('https://api.example.com/users/42?who=a+b');
    expect(request.headers['Authorization']).toBe('Bearer T-1');
    expect(request.body?.toString()).toBe('{"id":"42"}');
  });

  it('fills text and form bodies, names and values', () => {
    const text = prepare(
      'https://a.test/',
      config({ body: { type: 'text', content: 'id={{id}}' } }),
      v,
      'POST',
    );
    expect(text.body?.toString()).toBe('id=42');

    const form = prepare(
      'https://a.test/',
      config({ body: { type: 'form', fields: [row('{{id}}', '{{token}}')] } }),
      v,
      'POST',
    );
    expect(form.body?.toString()).toBe('42=T-1');
  });

  it('does not fill rows that are switched off, so they cannot cause errors', () => {
    const request = prepare(
      'https://a.test/',
      config({ headers: [row('X-Off', '{{missing}}', false)] }),
      v,
    );
    expect(request.headers).toEqual({});
  });

  it('never fills header names', () => {
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ headers: [row('{{token}}', 'x')] }), v),
    );
    expect(problem?.field).toBe('config.headers.0.key');
  });
});

describe('variables: safety', () => {
  it('fills in one pass: a value that looks like a variable is not expanded again', () => {
    const v = vars({ a: '{{b}}', b: 'SECRET-B' }, ['b']);
    const request = prepare('https://a.test/', config({ headers: [row('X-A', '{{a}}')] }), v);
    expect(request.headers['X-A']).toBe('{{b}}');
  });

  it('still checks the result: a value cannot smuggle a line break into a header', () => {
    const v = vars({ evil: 'x\r\nX-Injected: 1' });
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ headers: [row('X-A', '{{evil}}')] }), v),
    );
    expect(problem?.field).toBe('config.headers.0.value');
    expect(problem?.message).not.toContain('Injected');
  });

  it('still checks the result: a value cannot add credentials to the URL', () => {
    const v = vars({ host: 'user:pw@evil.example' });
    const problems = problemsOf(() => prepare('https://{{host}}/', config(), v));
    expect(problems[0]?.message).toMatch(/Credentials in the URL/);
    expect(JSON.stringify(problems)).not.toContain('pw@');
  });

  it('does not accept names that merely look similar', () => {
    const v = vars({ baseUrl: 'https://a.test' });
    expect(() => prepare('{{baseurl}}/x', config(), v)).toThrow(AppError); // case matters
    expect(() => prepare('{{ baseUrl }}/x', config(), v)).not.toThrow(); // spaces do not
  });
});

describe('variables: unresolved', () => {
  it('names them and the environment, without inventing values', () => {
    const [problem] = problemsOf(() =>
      prepare(
        '{{baseUrl}}/users',
        config({ headers: [row('X', '{{token}}')] }),
        vars({ other: 'x' }),
      ),
    );
    expect(problem?.field).toBe('urlTemplate');
    expect(problem?.message).toContain('"Local"');
    expect(problem?.message).toContain('baseUrl');
    expect(problem?.message).toContain('token');
  });

  it('asks for an environment when none is selected', () => {
    const [problem] = problemsOf(() => prepare('{{baseUrl}}/users', config()));
    expect(problem?.message).toMatch(/need an environment/);
    expect(problem?.message).toContain('baseUrl');
  });

  it('does not put a variable VALUE in any message', () => {
    const v = vars({ known: 'SECRET-VALUE' }, ['known']);
    const problems = problemsOf(() => prepare('{{missing}}/{{known}}', config(), v));
    expect(JSON.stringify(problems)).not.toContain('SECRET-VALUE');
  });
});

describe('variables: what may be recorded', () => {
  it('keeps secret variables as their names in historyUrl and fills the others', () => {
    const v = vars({ baseUrl: 'https://api.example.com', token: 'SECRET-T' }, ['token']);
    const request = prepare('{{baseUrl}}/bot/{{token}}/send?k={{token}}', config(), v);
    expect(request.url).toContain('SECRET-T');
    expect(request.historyUrl).toBe('https://api.example.com/bot/{{token}}/send?k={{token}}');
    expect(request.historyUrl).not.toContain('SECRET-T');
    expect(request.secretInUrl).toBe(true);
  });

  it('says a secret is in the URL only when it is', () => {
    const v = vars({ a: 'x', s: 'y' }, ['s']);
    expect(prepare('https://{{a}}.test/', config(), v).secretInUrl).toBe(false);
    // A secret in a header is not in the URL.
    expect(
      prepare('https://{{a}}.test/', config({ headers: [row('X', '{{s}}')] }), v).secretInUrl,
    ).toBe(false);
  });
});
