import { describe, expect, it } from 'vitest';
import { lookupPath, MAX_PATH_LENGTH, MAX_PATH_SEGMENTS, parseJsonPath } from './json-path.js';

const parse = (path: string) => {
  const result = parseJsonPath(path);
  if (!result.ok) throw new Error(result.message);
  return result.segments;
};
const problem = (path: string) => {
  const result = parseJsonPath(path);
  if (result.ok) throw new Error(`"${path}" was accepted`);
  return result.message;
};

describe('parsing paths', () => {
  it('reads keys, quoted keys and positions', () => {
    expect(parse('$')).toEqual([]);
    expect(parse('$.a.b')).toEqual([
      { kind: 'key', key: 'a' },
      { kind: 'key', key: 'b' },
    ]);
    expect(parse("$['a b'].c[2]")).toEqual([
      { kind: 'key', key: 'a b' },
      { kind: 'key', key: 'c' },
      { kind: 'index', index: 2 },
    ]);
    expect(parse('$["x"]')).toEqual([{ kind: 'key', key: 'x' }]);
    expect(parse('$.items[0].id')).toHaveLength(3);
    expect(parse('$.data-1.user_id')).toHaveLength(2);
  });

  it.each([
    ['', /Enter a path/],
    ['a.b', /starts with \$/],
    ['$..a', /search everywhere/],
    ['$.', /name is missing/],
    ['$.a.', /name is missing/],
    ['$.*', /wildcards/],
    ['$.a[*]', /position/],
    ['$.a[?(@.b)]', /position/],
    ['$.a[1:3]', /position/],
    ['$.a[0,1]', /position/],
    ['$.a[-1]', /position/],
    ['$.a[1.5]', /position/],
    ['$.a[', /not closed/],
    ["$['a", /quoted name/],
    ["$['a']b", /Unexpected/],
    ["$['a\\'b']", /Backslashes|quoted name/],
    ['$.a(b)', /cannot be used/],
    ['$.a b', /cannot be used/],
    ['$.a$b', /cannot be used/],
    ['$.@a', /cannot be used/],
    ['$.a[99999999]', /position/],
  ])('refuses %j', (path, message) => {
    expect(problem(path)).toMatch(message);
  });

  it('limits length and number of parts', () => {
    expect(problem(`$.${'a'.repeat(MAX_PATH_LENGTH)}`)).toMatch(/longer than/);
    expect(parse(`$${'.a'.repeat(MAX_PATH_SEGMENTS)}`)).toHaveLength(MAX_PATH_SEGMENTS);
    expect(problem(`$${'.a'.repeat(MAX_PATH_SEGMENTS + 1)}`)).toMatch(/at most/);
  });
});

describe('looking values up', () => {
  const doc = {
    user: { name: 'Ada', tags: ['a', 'b'], nothing: null, zero: 0, empty: '' },
    list: [{ id: 1 }, { id: 2 }],
    'weird key': true,
  };
  const get = (path: string) => lookupPath(doc, parse(path));

  it('finds values, including falsy ones and null', () => {
    expect(get('$.user.name')).toEqual({ found: true, value: 'Ada' });
    expect(get('$.user.nothing')).toEqual({ found: true, value: null });
    expect(get('$.user.zero')).toEqual({ found: true, value: 0 });
    expect(get('$.user.empty')).toEqual({ found: true, value: '' });
    expect(get('$.list[1].id')).toEqual({ found: true, value: 2 });
    expect(get("$['weird key']")).toEqual({ found: true, value: true });
    expect(get('$').found).toBe(true);
  });

  it('says "not found" instead of throwing', () => {
    for (const path of [
      '$.nope',
      '$.user.name.x',
      '$.list[5]',
      '$.list.id',
      '$.user[0]',
      '$.user.tags.length',
    ]) {
      expect(get(path), path).toEqual({ found: false });
    }
    expect(lookupPath(null, parse('$.a'))).toEqual({ found: false });
    expect(lookupPath('text', parse('$.a'))).toEqual({ found: false });
  });

  it('only follows the document’s own properties, never a prototype', () => {
    for (const path of [
      '$.__proto__',
      '$.constructor',
      '$.toString',
      '$.hasOwnProperty',
      '$.user.__proto__',
      '$.list.length',
      '$.list.constructor',
    ]) {
      expect(get(path), path).toEqual({ found: false });
    }
    // A document that really has such a key (made by JSON.parse) is read normally.
    const parsed = JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}') as unknown;
    expect(lookupPath(parsed, parse('$.constructor'))).toEqual({ found: true, value: 2 });
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});
