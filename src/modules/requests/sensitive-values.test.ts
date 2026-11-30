import { describe, expect, it } from 'vitest';
import {
  findPlainSecretInUrl,
  isLiteralSecretValue,
  isSensitiveHeaderName,
  isVariableReference,
} from './sensitive-values.js';

describe('isVariableReference', () => {
  it.each(['{{apiToken}}', ' {{ apiToken }} ', 'Bearer {{token}}', 'basic {{creds.main}}'])(
    'accepts %s',
    (value) => expect(isVariableReference(value)).toBe(true),
  );
  it.each([
    'abc123',
    'Bearer abc123',
    '{{a}} and more',
    'prefix{{a}}',
    '{{}}',
    'Bearer {{a}}{{b}}',
    '{{a b}}',
  ])('rejects %s', (value) => expect(isVariableReference(value)).toBe(false));
});

describe('isSensitiveHeaderName', () => {
  it('matches case-insensitively and ignores surrounding spaces', () => {
    expect(isSensitiveHeaderName('Authorization')).toBe(true);
    expect(isSensitiveHeaderName(' X-API-KEY ')).toBe(true);
    expect(isSensitiveHeaderName('Content-Type')).toBe(false);
  });
});

describe('isLiteralSecretValue', () => {
  it('treats an empty value as fine and a variable as fine', () => {
    expect(isLiteralSecretValue('')).toBe(false);
    expect(isLiteralSecretValue('  ')).toBe(false);
    expect(isLiteralSecretValue('{{token}}')).toBe(false);
    expect(isLiteralSecretValue('real-secret')).toBe(true);
  });
});

describe('findPlainSecretInUrl', () => {
  it('allows ordinary URLs and variable references', () => {
    expect(findPlainSecretInUrl('')).toBeNull();
    expect(findPlainSecretInUrl('{{baseUrl}}/users?page=2')).toBeNull();
    expect(findPlainSecretInUrl('https://api.example.com/v1?api_key={{apiKey}}')).toBeNull();
    expect(findPlainSecretInUrl('https://api.example.com/users/me@example.com')).toBeNull();
  });

  it('rejects credentials embedded before the host', () => {
    expect(findPlainSecretInUrl('https://user:pass@api.example.com/')).toEqual({
      kind: 'credentials',
    });
    expect(findPlainSecretInUrl('http://token@host')).toEqual({ kind: 'credentials' });
  });

  it('rejects a literal secret in a sensitive query parameter', () => {
    expect(findPlainSecretInUrl('https://x.test/a?page=1&api_key=abc123')).toEqual({
      kind: 'query',
      key: 'api_key',
    });
    expect(findPlainSecretInUrl('https://x.test/a?ACCESS_TOKEN=abc')).toEqual({
      kind: 'query',
      key: 'ACCESS_TOKEN',
    });
  });

  it('catches an encoded parameter name and ignores the fragment', () => {
    expect(findPlainSecretInUrl('https://x.test/a?api%5Fkey=abc')).toEqual({
      kind: 'query',
      key: 'api_key',
    });
    expect(findPlainSecretInUrl('https://x.test/a#?token=abc')).toBeNull();
  });
});
