import { describe, expect, it } from 'vitest';
import { MAX_OPENAPI_BYTES, REPORT_MAX_ISSUES } from '../../../shared/limits.js';
import { analyzeOpenApi } from './analyze.js';
import { listEndpoints } from './endpoints.js';

const base = (extra: Record<string, unknown> = {}) => ({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': { get: { operationId: 'listPets', responses: { '200': { description: 'ok' } } } },
  },
  ...extra,
});
const analyze = (doc: unknown) => analyzeOpenApi(JSON.stringify(doc));
const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe('reading documents', () => {
  it('accepts a minimal OpenAPI 3.1 document and describes it', () => {
    const { report, document } = analyze(
      base({
        servers: [{ url: 'https://api.example.com' }],
        tags: [{ name: 'pets' }],
        components: {
          schemas: { Pet: { type: 'object' } },
          securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } },
        },
      }),
    );
    expect(report).toMatchObject({
      valid: true,
      format: 'json',
      openapiVersion: '3.1.0',
      title: 'Pets',
      apiVersion: '1.0.0',
      errors: [],
      accepted: { paths: 1, operations: 1, schemas: 1, securitySchemes: 1, tags: 1, servers: 1 },
    });
    expect(document).not.toBeNull();
  });

  it('reads YAML, and detects the format by itself', () => {
    const yaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Pets',
      '  version: "1"',
      'paths:',
      '  /pets:',
      '    get:',
      '      responses:',
      '        "200":',
      '          description: ok',
    ].join('\n');
    const { report } = analyzeOpenApi(yaml);
    expect(report.valid).toBe(true);
    expect(report.format).toBe('yaml');
    // The caller can force a format; JSON text read as YAML still works (JSON is YAML).
    expect(analyzeOpenApi(JSON.stringify(base()), 'yaml').report.valid).toBe(true);
    expect(analyzeOpenApi(yaml, 'json').report.errors[0]?.code).toBe('PARSE_ERROR');
  });

  it('ignores a leading byte-order mark', () => {
    expect(analyzeOpenApi('\uFEFF' + JSON.stringify(base())).report.valid).toBe(true);
  });

  it('refuses YAML types JSON cannot hold, such as binary data', () => {
    const yaml = [
      'openapi: 3.1.0',
      'info: { title: T, version: "1" }',
      'paths: {}',
      'x-bin: !!binary aGVsbG8=',
    ].join('\n');
    const { report } = analyzeOpenApi(yaml);
    expect(report.errors[0]?.message).toMatch(/YAML type that JSON cannot hold/);
  });

  it('keeps YAML dates and unknown tags as plain text, never as code or special objects', () => {
    const yaml = [
      'openapi: 3.1.0',
      'info: { title: T, version: "1" }',
      'paths: {}',
      'x-date: 2020-01-01',
      "x-tag: !!js/function 'function(){ globalThis.__pwned = 1 }'",
    ].join('\n');
    const { document } = analyzeOpenApi(yaml);
    expect(document?.['x-date']).toBe('2020-01-01');
    expect(typeof document?.['x-tag']).toBe('string');
    expect((globalThis as Record<string, unknown>)['__pwned']).toBeUndefined();
  });
});

describe('what is refused before validation', () => {
  it.each([
    ['empty text', ''],
    ['only spaces', '   \n  '],
    ['a JSON array', '[]'],
    ['a scalar', '42'],
    ['a YAML scalar', 'just words'],
    ['broken JSON', '{"openapi": '],
  ])('%s', (_label, text) => {
    const { report, document } = analyzeOpenApi(text);
    expect(report.valid).toBe(false);
    expect(report.errors).toHaveLength(1);
    expect(document).toBeNull();
  });

  it('says where broken YAML went wrong', () => {
    const { report } = analyzeOpenApi('openapi: 3.1.0\ninfo:\n  title: [unclosed\n');
    expect(report.errors[0]?.code).toBe('PARSE_ERROR');
    expect(report.errors[0]?.message).toMatch(/line \d+/);
  });

  it('refuses a repeated key instead of silently keeping the last one', () => {
    const { report } = analyzeOpenApi(
      'openapi: 3.1.0\nopenapi: 3.1.1\ninfo: {title: T, version: "1"}\npaths: {}',
    );
    expect(report.valid).toBe(false);
  });

  it('refuses documents over the size limit, and accepts one just under it', () => {
    const big = JSON.stringify(
      base({ info: { title: 'T', version: '1', description: 'x'.repeat(MAX_OPENAPI_BYTES) } }),
    );
    expect(analyzeOpenApi(big).report.errors[0]?.code).toBe('TOO_LARGE');

    const filler = 'x'.repeat(MAX_OPENAPI_BYTES - 2000);
    const ok = JSON.stringify(base({ info: { title: 'T', version: '1', description: filler } }));
    expect(Buffer.byteLength(ok)).toBeLessThanOrEqual(MAX_OPENAPI_BYTES);
    expect(analyzeOpenApi(ok).report.valid).toBe(true);
  });

  it('refuses documents nested too deeply, without crashing', () => {
    const deep = (n: number) => '['.repeat(n) + ']'.repeat(n);
    const nested = `{"openapi":"3.1.0","info":{"title":"T","version":"1"},"paths":{},"x":${deep(150)}}`;
    expect(analyzeOpenApi(nested).report.errors[0]?.code).toBe('UNSUPPORTED_VALUE');
    // Far deeper than any parser's stack allows: still a clean error.
    const absurd = `{"x":${deep(200_000)}}`;
    expect(analyzeOpenApi(absurd).report.valid).toBe(false);
    expect(analyzeOpenApi('x: ' + '['.repeat(100_000)).report.valid).toBe(false);
  });

  it('refuses documents with too many values', () => {
    const many = `{"openapi":"3.1.0","info":{"title":"T","version":"1"},"paths":{},"x-big":[${'0,'.repeat(310_000)}0]}`;
    expect(Buffer.byteLength(many)).toBeLessThan(MAX_OPENAPI_BYTES);
    expect(analyzeOpenApi(many).report.errors[0]?.message).toMatch(/more than/);
  });

  it('refuses numbers JSON cannot hold', () => {
    const { report } = analyzeOpenApi(
      'openapi: 3.1.0\ninfo: {title: T, version: "1"}\npaths: {}\nx-n: .nan',
    );
    expect(report.errors[0]?.code).toBe('UNSUPPORTED_VALUE');
  });

  it('stops a YAML alias expansion bomb quickly', () => {
    // Each level refers to the previous one many times: tiny text, enormous expansion.
    const levels = ['a: &a [x, x, x, x, x, x, x, x, x]'];
    let previous = 'a';
    for (const name of 'bcdefghij') {
      levels.push(
        `${name}: &${name} [${Array(9)
          .fill('*' + previous)
          .join(', ')}]`,
      );
      previous = name;
    }
    const bomb = `openapi: 3.1.0\ninfo: {title: T, version: "1"}\npaths: {}\nx-bomb:\n  ${levels.join('\n  ')}`;
    const started = Date.now();
    const { report } = analyzeOpenApi(bomb);
    expect(report.valid).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('refuses a "__proto__" key, in JSON and YAML, and never touches Object.prototype', () => {
    const json =
      '{"openapi":"3.1.0","info":{"title":"T","version":"1"},"paths":{},"x-a":{"__proto__":{"polluted":true}}}';
    const yaml =
      'openapi: 3.1.0\ninfo: {title: T, version: "1"}\npaths: {}\nx-a:\n  __proto__:\n    polluted: true';
    for (const text of [json, yaml]) {
      const { report, document } = analyzeOpenApi(text);
      expect(report.valid).toBe(false);
      expect(report.errors[0]?.message).toMatch(/__proto__/);
      expect(document).toBeNull();
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    }
  });
});

describe('versions', () => {
  it('explains OpenAPI 3.0, Swagger 2 and a missing version in plain words', () => {
    const v30 = analyze({ openapi: '3.0.3', info: { title: 'T', version: '1' }, paths: {} });
    expect(v30.report.errors).toHaveLength(1);
    expect(v30.report.errors[0]?.message).toMatch(/Only OpenAPI 3\.1 is supported/);

    const v2 = analyze({ swagger: '2.0', info: { title: 'T', version: '1' }, paths: {} });
    expect(v2.report.errors[0]?.message).toMatch(/Swagger/);

    const none = analyze({ info: { title: 'T', version: '1' }, paths: {} });
    expect(none.report.errors[0]?.message).toMatch(/"openapi" field is missing/);

    expect(analyze(base({ openapi: '3.1.1' })).report.valid).toBe(true);
    expect(analyze(base({ openapi: '3.2.0' })).report.valid).toBe(false);
  });
});

describe('structural errors', () => {
  it('points at the exact place and says what is wrong', () => {
    const { report } = analyze({
      openapi: '3.1.0',
      info: { version: '1' },
      servers: [{}],
      paths: { '/a': { get: { responses: 'nope', parameters: [{ name: 'x' }] } } },
    });
    expect(report.valid).toBe(false);
    const byPath = Object.fromEntries(report.errors.map((e) => [e.path + '|' + e.message, true]));
    expect(byPath['/info|Missing required field "title".']).toBe(true);
    expect(byPath['/servers/0|Missing required field "url".']).toBe(true);
    expect(byPath['/paths/~1a/get/responses|Must be object.']).toBe(true);
  });

  it('hides the "none of the alternatives matched" noise when something specific is known', () => {
    const { report } = analyze(
      base({ paths: { '/a': { get: { parameters: [{ name: 'x' }], responses: {} } } } }),
    );
    expect(
      report.errors.some(
        (e) => /oneOf|alternatives|match/i.test(e.message) && report.errors.length > 1,
      ),
    ).toBe(false);
  });

  it('requires paths, components or webhooks', () => {
    expect(analyze({ openapi: '3.1.0', info: { title: 'T', version: '1' } }).report.valid).toBe(
      false,
    );
  });

  it('never returns more than the limit per list, and says so', () => {
    const paths = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`/p${i}`, { get: { responses: 'bad' } }]),
    );
    const { report } = analyze(base({ paths }));
    expect(report.errors).toHaveLength(REPORT_MAX_ISSUES);
    expect(report.truncated).toBe(true);
  });

  it('gives no document back when there are errors', () => {
    expect(analyze({ openapi: '3.1.0' }).document).toBeNull();
  });
});

describe('checks beyond the schema', () => {
  it('rejects a repeated operationId', () => {
    const { report } = analyze(
      base({
        paths: {
          '/a': { get: { operationId: 'same', responses: {} } },
          '/b': { post: { operationId: 'same', responses: {} } },
        },
      }),
    );
    expect(codes(report.errors)).toEqual(['DUPLICATE_OPERATION_ID']);
    expect(report.errors[0]?.path).toBe('/paths/~1b/post/operationId');
  });

  it('warns about path parameters that do not match the path, but still imports', () => {
    const { report } = analyze(
      base({
        paths: {
          '/users/{id}': { get: { responses: {} } },
          '/things': {
            get: {
              parameters: [{ name: 'ghost', in: 'path', required: true, schema: {} }],
              responses: {},
            },
          },
        },
      }),
    );
    expect(report.valid).toBe(true);
    expect(codes(report.warnings).sort()).toEqual([
      'PATH_PARAMETER_MISSING',
      'PATH_PARAMETER_UNUSED',
    ]);
  });

  it('does not warn when a path parameter is declared at path level or is a $ref', () => {
    const { report } = analyze(
      base({
        paths: {
          '/a/{id}': {
            parameters: [{ name: 'id', in: 'path', required: true, schema: {} }],
            get: { responses: {} },
          },
          '/b/{id}': {
            get: { parameters: [{ $ref: '#/components/parameters/Id' }], responses: {} },
          },
        },
        components: { parameters: { Id: { name: 'id', in: 'path', required: true, schema: {} } } },
      }),
    );
    expect(report.warnings).toEqual([]);
  });

  it('warns about references that go nowhere, and accepts ones that resolve', () => {
    const { report } = analyze(
      base({
        paths: {
          '/a': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': { schema: { $ref: '#/components/schemas/Missing' } },
                  },
                },
              },
            },
          },
          '/b': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
                },
              },
            },
          },
        },
        components: { schemas: { Pet: { type: 'object' } } },
      }),
    );
    expect(report.valid).toBe(true);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toMatchObject({
      code: 'UNRESOLVED_REF',
      path: expect.stringContaining('/paths/~1a/'),
    });
  });

  it('handles escaped names in references, and anchors', () => {
    const { report } = analyze(
      base({
        paths: {
          '/a': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': { schema: { $ref: '#/components/schemas/a~1b%20c' } },
                  },
                },
              },
            },
          },
        },
        components: { schemas: { 'a/b c': { type: 'object', $anchor: 'thing' } } },
        'x-anchor-user': { $ref: '#thing' },
      }),
    );
    expect(report.warnings).toEqual([]);
  });

  it('never fetches external references: it reports them and keeps them as written', () => {
    const { report, document } = analyze(
      base({
        components: {
          schemas: {
            Remote: { $ref: 'https://169.254.169.254/latest/meta-data' },
            Local: { $ref: './other.yaml#/Thing' },
          },
        },
      }),
    );
    expect(report.valid).toBe(true);
    expect(codes(report.unsupported)).toEqual(['EXTERNAL_REF', 'EXTERNAL_REF']);
    expect(JSON.stringify(document)).toContain('169.254.169.254'); // kept, untouched, never contacted
  });

  it('does not mistake example data for a reference', () => {
    const { report } = analyze(
      base({
        components: {
          schemas: {
            Pet: {
              type: 'object',
              example: { $ref: 'https://example.com/x' },
              default: { $ref: '#/nope' },
            },
          },
        },
      }),
    );
    expect(report.unsupported).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('warns about security requirements without a scheme', () => {
    const { report } = analyze(
      base({
        security: [{ missing: [] }],
        paths: { '/a': { get: { security: [{ alsoMissing: [] }, {}], responses: {} } } },
        components: { securitySchemes: { present: { type: 'http', scheme: 'bearer' } } },
      }),
    );
    expect(codes(report.warnings)).toEqual([
      'UNDEFINED_SECURITY_SCHEME',
      'UNDEFINED_SECURITY_SCHEME',
    ]);
  });

  it('reports constructs it keeps but does not interpret', () => {
    const { report } = analyze({
      openapi: '3.1.0',
      jsonSchemaDialect: 'https://example.com/my-dialect',
      info: { title: 'T', version: '1' },
      webhooks: { newPet: { post: { responses: {} } } },
      paths: {
        '/a': {
          post: {
            callbacks: { onEvent: { '{$request.body#/url}': { post: { responses: {} } } } },
            responses: { '200': { description: 'ok', links: { next: { operationId: 'x' } } } },
          },
        },
      },
      components: { pathItems: { Shared: { get: { responses: {} } } } },
    });
    expect(report.valid).toBe(true);
    expect(codes(report.unsupported).sort()).toEqual(
      ['CALLBACKS', 'COMPONENT_PATH_ITEMS', 'CUSTOM_DIALECT', 'LINKS', 'WEBHOOKS'].sort(),
    );
  });

  it('keeps everything it does not interpret, including extensions', () => {
    const { document } = analyze(
      base({
        'x-company': { owner: 'me' },
        paths: { '/a': { get: { 'x-internal': true, responses: {} } } },
      }),
    );
    expect(document?.['x-company']).toEqual({ owner: 'me' });
  });
});

describe('endpoints', () => {
  it('lists operations with their summary, tags and deprecation', () => {
    const { document } = analyze(
      base({
        paths: {
          '/a': {
            get: { summary: 'List', tags: ['t1', 't2'], responses: {} },
            post: { operationId: 'make', deprecated: true, responses: {} },
            parameters: [],
          },
        },
      }),
    );
    expect(listEndpoints(document).endpoints).toEqual([
      {
        method: 'GET',
        path: '/a',
        summary: 'List',
        operationId: null,
        tags: ['t1', 't2'],
        deprecated: false,
      },
      {
        method: 'POST',
        path: '/a',
        summary: null,
        operationId: 'make',
        tags: [],
        deprecated: true,
      },
    ]);
  });

  it('is safe with unexpected shapes', () => {
    expect(listEndpoints(null).endpoints).toEqual([]);
    expect(listEndpoints({ paths: [] }).endpoints).toEqual([]);
    expect(
      listEndpoints({ paths: { '/a': { get: { tags: [1, 'x'], summary: 5 } } } }).endpoints[0],
    ).toMatchObject({
      tags: ['x'],
      summary: null,
    });
  });
});
