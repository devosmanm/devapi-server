import { describe, expect, it } from 'vitest';
import { convertPostman, type ImportPlan } from './postman-converter.js';

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const file = (item: unknown[], extra: Record<string, unknown> = {}) => ({
  info: { name: 'My API', schema: SCHEMA },
  item,
  ...extra,
});
const req = (name: string, request: Record<string, unknown> | string, extra = {}) => ({
  name,
  request,
  ...extra,
});
const folder = (name: string, item: unknown[], extra = {}) => ({ name, item, ...extra });

function plan(input: unknown): ImportPlan {
  const result = convertPostman(input);
  if (!result.ok) throw new Error(`expected a plan, got: ${result.message}`);
  return result.plan;
}
const first = (input: unknown) => {
  const found = plan(input).requests[0];
  if (!found) throw new Error('no request was imported');
  return found.content;
};
const one = (request: Record<string, unknown> | string) => first(file([req('R', request)]));
const notesOf = (input: unknown) => plan(input).warnings.join('\n');
const refusal = (input: unknown) => {
  const result = convertPostman(input);
  if (result.ok) throw new Error('expected a refusal');
  return result;
};

describe('which files are accepted', () => {
  it('reads a v2.1 collection, with its name and description', () => {
    const result = plan({
      info: { name: '  Shop  ', description: { content: 'All the shop calls' }, schema: SCHEMA },
      item: [],
    });
    expect(result.name).toBe('Shop');
    expect(result.description).toBe('All the shop calls');
    expect(result.requests).toEqual([]);
  });

  it('accepts the wrapper the Postman API adds, and a missing schema line', () => {
    expect(plan({ collection: { info: { name: 'Wrapped' }, item: [] } }).name).toBe('Wrapped');
  });

  it.each([
    ['nothing', null, /not a Postman collection/],
    ['a list', [], /not a Postman collection/],
    ['other JSON', { hello: 1 }, /not a Postman collection/],
    ['OpenAPI', { openapi: '3.1.0', info: {}, paths: {} }, /OpenAPI document, not a Postman/],
    ['an environment', { name: 'Prod', values: [] }, /environment, not a collection/],
    ['a v1 export', { id: 'x', name: 'Old', requests: [] }, /v1 export/],
    [
      'a v1 schema',
      { info: { schema: 'https://schema.getpostman.com/json/collection/v1/c.json' }, item: [] },
      /v1 export/,
    ],
  ])('refuses %s with a plain reason', (_label, input, message) => {
    expect(refusal(input).message).toMatch(message);
  });
});

describe('folders and order', () => {
  it('keeps the folder tree and the order of siblings', () => {
    const result = plan(
      file([
        folder('Users', [
          req('List', 'https://x.test/users'),
          folder('Admin', [req('A', 'a.test')]),
        ]),
        folder('Orders', []),
        req('Health', 'https://x.test/health'),
        req('Version', 'https://x.test/version'),
      ]),
    );
    const byName = new Map(result.folders.map((f) => [f.name, f]));
    expect(byName.get('Users')).toMatchObject({ parentFolderId: null, sortOrder: 0 });
    expect(byName.get('Orders')).toMatchObject({ parentFolderId: null, sortOrder: 1 });
    expect(byName.get('Admin')).toMatchObject({
      parentFolderId: byName.get('Users')?.id,
      sortOrder: 0,
    });
    // Parents are listed before their children.
    expect(result.folders.map((f) => f.name)).toEqual(['Users', 'Admin', 'Orders']);
    const top = result.requests.filter((r) => r.folderId === null);
    expect(top.map((r) => [r.content.name, r.sortOrder])).toEqual([
      ['Health', 0],
      ['Version', 1],
    ]);
  });

  it('merges folders deeper than five levels into the fifth, keeping their names', () => {
    let deepest: unknown = req('Leaf', 'https://x.test/leaf');
    for (const name of ['L7', 'L6', 'L5', 'L4', 'L3', 'L2', 'L1']) {
      deepest = folder(name, [deepest]);
    }
    const result = plan(file([deepest]));
    expect(result.folders.map((f) => f.name)).toEqual(['L1', 'L2', 'L3', 'L4', 'L5']);
    expect(result.requests[0]?.content.name).toBe('L6 / L7 / Leaf');
    expect(result.requests[0]?.folderId).toBe(result.folders[4]?.id);
    expect(result.warnings.join()).toMatch(/deeper than 5 levels/);
  });

  it('survives an absurdly deep file without overflowing', () => {
    let deep: unknown = req('Leaf', 'https://x.test');
    for (let i = 0; i < 20_000; i += 1) deep = folder('f', [deep]);
    expect(plan(file([deep])).folders).toHaveLength(5);
  });

  it('refuses more requests or folders than a collection can hold', () => {
    const requests = Array.from({ length: 501 }, (_, i) => req(`r${i}`, 'https://x.test'));
    expect(refusal(file(requests))).toMatchObject({ code: 'LIMIT_EXCEEDED' });
    const folders = Array.from({ length: 201 }, (_, i) => folder(`f${i}`, []));
    expect(refusal(file(folders))).toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('skips entries that are neither a folder nor a request', () => {
    const result = plan(file([{ name: 'odd' }, 'text', null, req('Good', 'https://x.test')]));
    expect(result.requests).toHaveLength(1);
    expect(result.warnings.join()).toMatch(/neither a folder nor a request/);
  });
});

describe('addresses', () => {
  it('splits the query into parameters, keeping switched-off ones', () => {
    const content = one({
      method: 'get',
      url: {
        raw: 'https://x.test/search?q=a%20b&page=2',
        query: [
          { key: 'q', value: 'a%20b' },
          { key: 'page', value: '2' },
          { key: 'debug', value: '1', disabled: true },
          { key: 'flag', value: null },
        ],
      },
    });
    expect(content.method).toBe('GET');
    expect(content.urlTemplate).toBe('https://x.test/search');
    expect(content.config.queryParams).toEqual([
      { key: 'q', value: 'a b', enabled: true },
      { key: 'page', value: '2', enabled: true },
      { key: 'debug', value: '1', enabled: false },
      { key: 'flag', value: '', enabled: true },
    ]);
  });

  it('reads the query from a plain text address, and drops the #fragment', () => {
    const content = one('https://x.test/a?one=1&two#section');
    expect(content.urlTemplate).toBe('https://x.test/a');
    expect(content.config.queryParams.map((p) => [p.key, p.value])).toEqual([
      ['one', '1'],
      ['two', ''],
    ]);
  });

  it('builds the address from its parts when there is no raw text', () => {
    const content = one({
      url: { protocol: 'https', host: ['api', 'x', 'test'], port: '8443', path: ['v1', 'users'] },
    });
    expect(content.urlTemplate).toBe('https://api.x.test:8443/v1/users');
  });

  it('keeps {{variables}} and reports their names', () => {
    const result = plan(
      file([
        req('R', {
          url: '{{baseUrl}}/users/{{ userId }}',
          header: [{ key: 'X-Tenant', value: '{{tenant}}' }],
        }),
      ]),
    );
    expect(result.requests[0]?.content.urlTemplate).toBe('{{baseUrl}}/users/{{ userId }}');
    expect(result.variables).toEqual(['baseUrl', 'tenant', 'userId']);
  });

  it('fills :path variables from their saved value, or makes them variables', () => {
    const content = one({
      url: {
        raw: 'https://x.test:8080/users/:userId/posts/:postId',
        variable: [{ key: 'userId', value: 'a b' }, { key: 'postId' }],
      },
    });
    expect(content.urlTemplate).toBe('https://x.test:8080/users/a%20b/posts/{{postId}}');
  });

  it('adds http:// to a bare address, and refuses other kinds', () => {
    expect(one('localhost:3000/x').urlTemplate).toBe('http://localhost:3000/x');
    const result = plan(file([req('Socket', 'ws://x.test'), req('Ok', 'https://x.test')]));
    expect(result.requests.map((r) => r.content.name)).toEqual(['Ok']);
    expect(result.warnings.join()).toMatch(/only http.*\(Socket\)/);
  });

  it('skips a request that breaks a limit, without losing the others', () => {
    const result = plan(
      file([req('Huge', `https://x.test/${'a'.repeat(9000)}`), req('Ok', 'https://x.test')]),
    );
    expect(result.requests.map((r) => r.content.name)).toEqual(['Ok']);
    expect(result.warnings.join()).toMatch(/breaks a limit.*\(Huge\)/);
  });
});

describe('credentials', () => {
  it('moves user:password@ from the address into the login setting', () => {
    const content = one('https://ada:p%40ss@x.test/a');
    expect(content.urlTemplate).toBe('https://x.test/a');
    expect(content.config.auth).toEqual({
      type: 'basic',
      username: 'ada',
      password: { value: 'p@ss' },
    });
  });

  it('never keeps a secret typed into a query parameter', () => {
    const result = plan(file([req('R', 'https://x.test/a?api_key=SECRET-123&q=1')]));
    expect(result.requests[0]?.content.config.queryParams[0]).toMatchObject({
      key: 'api_key',
      value: '{{api_key}}',
    });
    expect(JSON.stringify(result)).not.toContain('SECRET-123');
    expect(result.variables).toContain('api_key');
  });

  it.each([
    [
      'bearer (v2.1 list)',
      { type: 'bearer', bearer: [{ key: 'token', value: 't1' }] },
      { type: 'bearer', token: { value: 't1' } },
    ],
    [
      'bearer (v2.0 object)',
      { type: 'bearer', bearer: { token: 't2' } },
      { type: 'bearer', token: { value: 't2' } },
    ],
    [
      'basic',
      {
        type: 'basic',
        basic: [
          { key: 'username', value: 'u' },
          { key: 'password', value: 'p' },
        ],
      },
      { type: 'basic', username: 'u', password: { value: 'p' } },
    ],
    [
      'API key in a query parameter',
      {
        type: 'apikey',
        apikey: [
          { key: 'key', value: 'k' },
          { key: 'value', value: 'v' },
          { key: 'in', value: 'query' },
        ],
      },
      { type: 'apiKey', in: 'query', name: 'k', value: { value: 'v' } },
    ],
    [
      'API key in a header by default',
      {
        type: 'apikey',
        apikey: [
          { key: 'key', value: 'X-Key' },
          { key: 'value', value: 'v' },
        ],
      },
      { type: 'apiKey', in: 'header', name: 'X-Key', value: { value: 'v' } },
    ],
    [
      'an OAuth 2.0 access token',
      { type: 'oauth2', oauth2: [{ key: 'accessToken', value: 'at' }] },
      { type: 'bearer', token: { value: 'at' } },
    ],
  ])('reads %s', (_label, auth, expected) => {
    expect(one({ url: 'https://x.test', auth }).config.auth).toEqual(expected);
  });

  it('applies the collection or folder login unless a request sets its own', () => {
    const bearer = (token: string) => ({
      type: 'bearer',
      bearer: [{ key: 'token', value: token }],
    });
    const result = plan(
      file(
        [
          req('FromCollection', { url: 'https://x.test' }),
          req('Public', { url: 'https://x.test', auth: { type: 'noauth' } }),
          folder('F', [req('FromFolder', { url: 'https://x.test' })], { auth: bearer('folder') }),
        ],
        { auth: bearer('collection') },
      ),
    );
    const auth = Object.fromEntries(
      result.requests.map((r) => [r.content.name, r.content.config.auth]),
    );
    expect(auth['FromCollection']).toMatchObject({ token: { value: 'collection' } });
    expect(auth['FromFolder']).toMatchObject({ token: { value: 'folder' } });
    expect(auth['Public']).toBeUndefined();
  });

  it('lets an explicit Authorization header win over an inherited login', () => {
    const result = plan(
      file(
        [
          req('R', {
            url: 'https://x.test',
            header: [{ key: 'Authorization', value: 'Token abc' }],
          }),
        ],
        { auth: { type: 'bearer', bearer: [{ key: 'token', value: 't' }] } },
      ),
    );
    expect(result.requests[0]?.content.config.auth).toBeUndefined();
    expect(result.requests[0]?.content.config.headers[0]?.value).toBe('Token abc');
    expect(result.warnings.join()).toMatch(/already sets it/);
  });

  it('says which login types are not supported', () => {
    const input = file([req('Signed', { url: 'https://x.test', auth: { type: 'awsv4' } })]);
    expect(notesOf(input)).toMatch(/"awsv4" login type is not supported.*\(Signed\)/);
  });
});

describe('headers and bodies', () => {
  it('reads headers, switched-off ones too, and drops Content-Length', () => {
    const content = one({
      url: 'https://x.test',
      header: [
        { key: 'Accept', value: 'application/json' },
        { key: 'X-Old', value: '1', disabled: true },
        { key: 'Content-Length', value: '99' },
        { key: '', value: '' },
      ],
    });
    expect(content.config.headers).toEqual([
      { key: 'Accept', value: 'application/json', enabled: true },
      { key: 'X-Old', value: '1', enabled: false },
    ]);
  });

  it('reads headers written as one text (old exports)', () => {
    const content = one({ url: 'https://x.test', header: 'A: 1\nB: two: three\nnonsense' });
    expect(content.config.headers.map((h) => [h.key, h.value])).toEqual([
      ['A', '1'],
      ['B', 'two: three'],
    ]);
  });

  it.each([
    [
      'raw marked as JSON',
      { mode: 'raw', raw: '{"id": {{id}}}', options: { raw: { language: 'json' } } },
      { type: 'json', content: '{"id": {{id}}}' },
    ],
    ['raw that looks like JSON', { mode: 'raw', raw: '[1]' }, { type: 'json', content: '[1]' }],
    ['plain raw text', { mode: 'raw', raw: 'hello' }, { type: 'text', content: 'hello' }],
    [
      'a urlencoded form',
      { mode: 'urlencoded', urlencoded: [{ key: 'a', value: '1' }] },
      { type: 'form', fields: [{ key: 'a', value: '1', enabled: true }] },
    ],
    ['an empty body', { mode: 'raw', raw: '' }, { type: 'none' }],
    ['a switched-off body', { mode: 'raw', raw: 'x', disabled: true }, { type: 'none' }],
  ])('reads %s', (_label, body, expected) => {
    expect(one({ method: 'POST', url: 'https://x.test', body }).config.body).toEqual(expected);
  });

  it('adds the Content-Type Postman would have added for XML', () => {
    const content = one({
      url: 'https://x.test',
      body: { mode: 'raw', raw: '<a/>', options: { raw: { language: 'xml' } } },
    });
    expect(content.config.headers).toEqual([
      { key: 'Content-Type', value: 'application/xml', enabled: true },
    ]);
  });

  it('turns a GraphQL body into the JSON that is sent', () => {
    const content = one({
      url: 'https://x.test/graphql',
      body: { mode: 'graphql', graphql: { query: 'query { me }', variables: '{"a": 1}' } },
    });
    const body = content.config.body;
    expect(body.type).toBe('json');
    expect(JSON.parse(body.type === 'json' ? body.content : '')).toEqual({
      query: 'query { me }',
      variables: { a: 1 },
    });
  });

  it.each([
    [{ mode: 'formdata', formdata: [{ key: 'f', type: 'file' }] }, /multipart/],
    [{ mode: 'file', file: { src: '/etc/passwd' } }, /from a file/],
  ])('says when a body cannot be carried over', (body, message) => {
    const input = file([req('Upload', { url: 'https://x.test', body })]);
    expect(plan(input).requests[0]?.content.config.body).toEqual({ type: 'none' });
    expect(notesOf(input)).toMatch(message);
    expect(JSON.stringify(plan(input))).not.toContain('/etc/passwd');
  });
});

describe('what is deliberately left out', () => {
  it('never carries scripts over, and says so', () => {
    const script = { listen: 'test', script: { exec: ['pm.sendRequest("https://evil.test")'] } };
    const result = plan(file([req('R', 'https://x.test', { event: [script] })]));
    expect(JSON.stringify(result.requests)).not.toContain('evil.test');
    expect(result.warnings.join()).toMatch(/Scripts .* were not imported or run/);
  });

  it('notes saved examples, collection variables and Postman’s built-in variables', () => {
    const result = plan(
      file([req('R', 'https://x.test/{{$guid}}', { response: [{ body: 'x' }] })], {
        variable: [{ key: 'token', value: 'VAR-SECRET' }],
      }),
    );
    const notes = result.warnings.join('\n');
    expect(notes).toMatch(/example responses/);
    expect(notes).toMatch(/variable values were not imported/);
    expect(notes).toMatch(/not usable variable names/);
    expect(JSON.stringify(result)).not.toContain('VAR-SECRET');
  });

  it('shortens long names and removes characters the database refuses', () => {
    const result = plan({
      info: { name: `A\u0000B\ud800${'x'.repeat(200)}`, schema: SCHEMA },
      item: [req('', { url: 'https://x.test', body: { mode: 'raw', raw: 'a\u0000b' } })],
    });
    expect(result.name).toHaveLength(120);
    expect(result.name.startsWith('AB�')).toBe(true);
    expect(result.requests[0]?.content.name).toBe('Request');
    expect(result.requests[0]?.content.config.body).toEqual({ type: 'text', content: 'ab' });
  });
});
