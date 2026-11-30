import { describe, expect, it } from 'vitest';
import { AppError } from '../../shared/errors/app-error.js';
import type { ResolvedVariables } from '../../shared/variables.js';
import type { ApiAuth } from '../requests/index.js';
import type { RequestConfig } from '../requests/index.js';
import { prepareRequest } from './prepare-request.js';

const f = (value: string) => ({ value });
const config = (auth: ApiAuth | undefined, extra: Partial<RequestConfig> = {}): RequestConfig => ({
  queryParams: [],
  headers: [],
  body: { type: 'none' },
  ...(auth ? { auth } : {}),
  ...extra,
});
const prepare = (url: string, cfg: RequestConfig, variables?: ResolvedVariables) =>
  prepareRequest({
    method: 'GET',
    urlTemplate: url,
    config: cfg,
    ...(variables ? { variables, environmentName: 'Local' } : {}),
  });
const vars = (entries: Record<string, string>, secrets: string[] = []): ResolvedVariables =>
  new Map(Object.entries(entries).map(([k, v]) => [k, { value: v, secret: secrets.includes(k) }]));
function problemsOf(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error.details ?? [];
    throw error;
  }
  throw new Error('Expected a validation error');
}

describe('Bearer', () => {
  it('adds an Authorization header and says it carries a credential', () => {
    const request = prepare(
      'https://api.example.com/',
      config({ type: 'bearer', token: f('T-1') }),
    );
    expect(request.headers['Authorization']).toBe('Bearer T-1');
    expect(request.credentialHeaders).toEqual(['Authorization']);
  });

  it('can take its token from a variable, including a secret one', () => {
    const request = prepare(
      'https://api.example.com/',
      config({ type: 'bearer', token: f('{{apiToken}}') }),
      vars({ apiToken: 'SECRET-V' }, ['apiToken']),
    );
    expect(request.headers['Authorization']).toBe('Bearer SECRET-V');
  });

  it('names the variable when it is missing, without inventing a value', () => {
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ type: 'bearer', token: f('{{missing}}') }), vars({})),
    );
    expect(problem?.message).toContain('missing');
  });
});

describe('Basic', () => {
  it('encodes username:password in base64 (UTF-8)', () => {
    const request = prepare(
      'https://api.example.com/',
      config({ type: 'basic', username: 'ada', password: f('pässwörd') }),
    );
    const expected = Buffer.from('ada:pässwörd', 'utf8').toString('base64');
    expect(request.headers['Authorization']).toBe(`Basic ${expected}`);
  });

  it('refuses a colon in the username, which Basic cannot carry', () => {
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ type: 'basic', username: 'a:b', password: f('p') })),
    );
    expect(problem?.field).toBe('config.auth.username');
  });

  it('asks for a missing username or password', () => {
    expect(
      problemsOf(() =>
        prepare('https://a.test/', config({ type: 'basic', username: '', password: f('p') })),
      )[0]?.field,
    ).toBe('config.auth.username');
    expect(
      problemsOf(() =>
        prepare('https://a.test/', config({ type: 'basic', username: 'u', password: f('') })),
      )[0]?.field,
    ).toBe('config.auth.password.value');
  });
});

describe('API key', () => {
  it('goes in a header, which is named as a credential header', () => {
    const request = prepare(
      'https://a.test/',
      config({ type: 'apiKey', in: 'header', name: 'X-Partner-Key', value: f('K-1') }),
    );
    expect(request.headers['X-Partner-Key']).toBe('K-1');
    expect(request.credentialHeaders).toEqual(['X-Partner-Key']);
  });

  it('goes in a query parameter, encoded, and is not a header', () => {
    const request = prepare(
      'https://a.test/x?a=1',
      config({ type: 'apiKey', in: 'query', name: 'api_key', value: f('a b&c') }),
    );
    expect(request.url).toBe('https://a.test/x?a=1&api_key=a+b%26c');
    expect(request.credentialHeaders).toEqual([]);
    expect(Object.keys(request.headers)).toEqual([]);
  });

  it('keeps a query key out of the recorded URL', () => {
    const request = prepare(
      'https://a.test/x',
      config({ type: 'apiKey', in: 'query', name: 'api_key', value: f('SECRET-K') }),
    );
    expect(request.historyUrl).toBe('https://a.test/x');
    expect(request.historyUrl).not.toContain('SECRET-K');
  });

  it('asks for the key', () => {
    const [problem] = problemsOf(() =>
      prepare(
        'https://a.test/',
        config({ type: 'apiKey', in: 'header', name: 'X-K', value: f('') }),
      ),
    );
    expect(problem?.field).toBe('config.auth.value.value');
  });
});

describe('none', () => {
  it('adds nothing', () => {
    for (const auth of [undefined, { type: 'none' } as ApiAuth]) {
      const request = prepare('https://a.test/', config(auth));
      expect(request.headers).toEqual({});
      expect(request.credentialHeaders).toEqual([]);
    }
  });
});

describe('credentials travel only over https to remote servers', () => {
  const bearer = config({ type: 'bearer', token: f('T') });

  it('refuses http:// to a remote host, and sends nothing', () => {
    const [problem] = problemsOf(() => prepare('http://api.example.com/', bearer));
    expect(problem?.field).toBe('config.auth');
    expect(problem?.message).toMatch(/only sent over https/);
  });

  it('refuses it for every kind of auth', () => {
    for (const auth of [
      { type: 'bearer', token: f('T') },
      { type: 'basic', username: 'u', password: f('p') },
      { type: 'apiKey', in: 'query', name: 'k', value: f('v') },
    ] as ApiAuth[]) {
      expect(problemsOf(() => prepare('http://api.example.com/', config(auth)))[0]?.field).toBe(
        'config.auth',
      );
    }
  });

  it('allows https://, and http:// to this machine', () => {
    expect(() => prepare('https://api.example.com/', bearer)).not.toThrow();
    for (const url of [
      'http://localhost:3000/',
      'http://127.0.0.1:8080/x',
      'http://127.1.2.3/',
      'http://[::1]:8080/',
    ]) {
      expect(() => prepare(url, bearer), url).not.toThrow();
    }
  });

  it('is not fooled by a host name that only starts like a loopback address', () => {
    for (const url of ['http://127.0.0.1.evil.example/', 'http://localhost.evil.example/']) {
      expect(problemsOf(() => prepare(url, bearer))[0]?.field, url).toBe('config.auth');
    }
  });

  it('checks the URL after variables are filled in', () => {
    const request = config({ type: 'bearer', token: f('T') });
    expect(
      problemsOf(() => prepare('{{base}}/x', request, vars({ base: 'http://api.example.com' })))[0]
        ?.field,
    ).toBe('config.auth');
    expect(() =>
      prepare('{{base}}/x', request, vars({ base: 'https://api.example.com' })),
    ).not.toThrow();
  });

  it('does not touch requests that use no auth setting (a header typed by hand is not covered)', () => {
    expect(() =>
      prepare(
        'http://api.example.com/',
        config(undefined, {
          headers: [{ key: 'Authorization', value: 'Bearer x', enabled: true }],
        }),
      ),
    ).not.toThrow();
  });
});

describe('conflicts and unsafe values', () => {
  it('refuses a second Authorization header, a repeated API key header, a repeated parameter', () => {
    const headers = [{ key: 'Authorization', value: 'Bearer typed', enabled: true }];
    expect(
      problemsOf(() =>
        prepare('https://a.test/', config({ type: 'bearer', token: f('T') }, { headers })),
      )[0]?.field,
    ).toBe('config.auth');
    expect(
      problemsOf(() =>
        prepare(
          'https://a.test/',
          config(
            { type: 'apiKey', in: 'query', name: 'k', value: f('v') },
            { queryParams: [{ key: 'k', value: '1', enabled: true }] },
          ),
        ),
      )[0]?.field,
    ).toBe('config.auth');
  });

  it('does not count a switched-off row as a conflict', () => {
    const headers = [{ key: 'Authorization', value: 'x', enabled: false }];
    expect(() =>
      prepare('https://a.test/', config({ type: 'bearer', token: f('T') }, { headers })),
    ).not.toThrow();
  });

  it('refuses a credential with a line break, even one that arrives through a variable', () => {
    const evil = vars({ t: 'abc\r\nX-Injected: 1' }, ['t']);
    const [problem] = problemsOf(() =>
      prepare('https://a.test/', config({ type: 'bearer', token: f('{{t}}') }), evil),
    );
    expect(problem?.field).toBe('config.auth');
    expect(problem?.message).not.toContain('Injected');
  });

  it('never repeats a credential in an error message', () => {
    const problems = problemsOf(() =>
      prepare(
        'http://api.example.com/',
        config({ type: 'basic', username: 'a:b', password: f('SECRET-PW') }),
      ),
    );
    expect(JSON.stringify(problems)).not.toContain('SECRET-PW');
  });

  it('reports every problem at once', () => {
    const problems = problemsOf(() =>
      prepare(
        'http://api.example.com/',
        config({ type: 'basic', username: 'a:b', password: f('') }),
      ),
    );
    expect(problems.map((p) => p.field).sort()).toEqual([
      'config.auth',
      'config.auth.password.value',
      'config.auth.username',
    ]);
  });
});
