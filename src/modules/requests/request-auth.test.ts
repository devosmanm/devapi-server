import { describe, expect, it } from 'vitest';
import { secrets } from '../../infrastructure/crypto/secrets-instance.js';
import { AppError } from '../../shared/errors/app-error.js';
import { SECRET_MASK } from '../../shared/secret-mask.js';
import {
  authConflicts,
  exposeAuth,
  protectAuth,
  resolveIncomingAuth,
  resolveStoredAuth,
} from './request-auth.js';
import type { ApiAuth, StoredAuth } from './request-config.schema.js';

const field = (value: string, secretId?: string) => ({ value, ...(secretId ? { secretId } : {}) });
const problemsOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error.details ?? [];
    throw error;
  }
  throw new Error('Expected a validation error');
};

describe('saving credentials', () => {
  it('encrypts a typed credential: nothing readable is stored', () => {
    const stored = protectAuth({ type: 'bearer', token: field('SECRET-TOKEN') }, null, secrets)!;
    expect(stored.type).toBe('bearer');
    expect(JSON.stringify(stored)).not.toContain('SECRET-TOKEN');
    if (stored.type !== 'bearer') throw new Error('unreachable');
    expect(stored.token.value).toBe('');
    expect(stored.token.secret?.envelope).toMatchObject({ v: 1 });
  });

  it('stores only the password of Basic as a secret, and only the value of an API key', () => {
    const basic = protectAuth(
      { type: 'basic', username: 'ada', password: field('pw-1') },
      null,
      secrets,
    )!;
    expect(basic).toMatchObject({ type: 'basic', username: 'ada' });
    expect(JSON.stringify(basic)).not.toContain('pw-1');

    const key = protectAuth(
      { type: 'apiKey', in: 'query', name: 'api_key', value: field('KEY-1') },
      null,
      secrets,
    )!;
    expect(key).toMatchObject({ type: 'apiKey', in: 'query', name: 'api_key' });
    expect(JSON.stringify(key)).not.toContain('KEY-1');
  });

  it('keeps a {{variable}} reference readable, and an empty value empty', () => {
    const variable = protectAuth({ type: 'bearer', token: field('{{apiToken}}') }, null, secrets)!;
    expect(variable).toEqual({ type: 'bearer', token: { value: '{{apiToken}}' } });
    const prefixed = protectAuth(
      { type: 'bearer', token: field('Bearer {{apiToken}}') },
      null,
      secrets,
    )!;
    expect((prefixed as { token: { secret?: unknown } }).token.secret).toBeUndefined();
    const empty = protectAuth({ type: 'bearer', token: field('') }, null, secrets)!;
    expect(empty).toEqual({ type: 'bearer', token: { value: '' } });
  });

  it('stores nothing for "none" or no auth', () => {
    expect(protectAuth({ type: 'none' }, null, secrets)).toBeUndefined();
    expect(protectAuth(undefined, null, secrets)).toBeUndefined();
  });

  it('trims the name of an API key', () => {
    const stored = protectAuth(
      { type: 'apiKey', in: 'header', name: '  X-Key  ', value: field('v') },
      null,
      secrets,
    ) as { name: string };
    expect(stored.name).toBe('X-Key');
  });
});

describe('keeping a stored credential', () => {
  const existing = protectAuth(
    { type: 'bearer', token: field('SECRET-OLD') },
    null,
    secrets,
  ) as StoredAuth;
  const id = (existing as { token: { secret?: { id: string } } }).token.secret!.id;

  it('keeps it when the mask comes back with its own id', () => {
    const kept = protectAuth({ type: 'bearer', token: field(SECRET_MASK, id) }, existing, secrets);
    expect(kept).toEqual(existing);
  });

  it('keeps it even when the type is switched back to the same kind with other fields', () => {
    const kept = protectAuth(
      { type: 'apiKey', in: 'header', name: 'X-K', value: field(SECRET_MASK, id) },
      existing,
      secrets,
    ) as { value: { secret?: { id: string } } };
    // The id is honoured only inside this request's own stored auth, whatever the field is called.
    expect(kept.value.secret?.id).toBe(id);
  });

  it('refuses an id that is not in this request’s stored auth', () => {
    const problems = problemsOf(() =>
      protectAuth(
        { type: 'bearer', token: field(SECRET_MASK, '11111111-1111-4111-8111-111111111111') },
        existing,
        secrets,
      ),
    );
    expect(problems[0]).toMatchObject({ field: 'config.auth.token.value' });
    // ...and the same with nothing stored at all (a new request, or another request's id).
    expect(() =>
      protectAuth({ type: 'bearer', token: field(SECRET_MASK, id) }, null, secrets),
    ).toThrow(AppError);
  });

  it('refuses the mask without an id: it is never stored as if it were a value', () => {
    expect(() =>
      protectAuth({ type: 'bearer', token: field(SECRET_MASK) }, existing, secrets),
    ).toThrow(AppError);
  });

  it('replaces it when a new value is typed, discarding the old one', () => {
    const replaced = protectAuth(
      { type: 'bearer', token: field('SECRET-NEW', id) },
      existing,
      secrets,
    ) as {
      token: { secret: { id: string } };
    };
    expect(replaced.token.secret.id).not.toBe(id);
    expect(JSON.stringify(replaced)).not.toContain('SECRET-NEW');
  });
});

describe('showing credentials', () => {
  it('shows the mask and the id, never the value', () => {
    const stored = protectAuth(
      { type: 'basic', username: 'ada', password: field('pw-1') },
      null,
      secrets,
    );
    const shown = exposeAuth(stored) as Extract<ApiAuth, { type: 'basic' }>;
    expect(shown.username).toBe('ada');
    expect(shown.password.value).toBe(SECRET_MASK);
    expect(shown.password.secretId).toEqual(expect.any(String));
    expect(JSON.stringify(shown)).not.toContain('pw-1');
  });

  it('shows plain parts as they are', () => {
    const stored = protectAuth({ type: 'bearer', token: field('{{apiToken}}') }, null, secrets);
    expect(exposeAuth(stored)).toEqual({ type: 'bearer', token: { value: '{{apiToken}}' } });
    expect(exposeAuth(undefined)).toBeUndefined();
  });
});

describe('sending', () => {
  it('decrypts a saved credential to plain text, only when asked', () => {
    const stored = protectAuth(
      { type: 'apiKey', in: 'header', name: 'X-Key', value: field('KEY-VALUE') },
      null,
      secrets,
    );
    expect(resolveStoredAuth(stored, secrets)).toEqual({
      type: 'apiKey',
      in: 'header',
      name: 'X-Key',
      value: { value: 'KEY-VALUE' },
    });
    expect(resolveStoredAuth(undefined, secrets)).toBeUndefined();
  });

  it('fills a masked credential from the stored one, by id', () => {
    const stored = protectAuth({ type: 'bearer', token: field('SECRET-T') }, null, secrets)!;
    const id = (stored as { token: { secret: { id: string } } }).token.secret.id;
    expect(
      resolveIncomingAuth({ type: 'bearer', token: field(SECRET_MASK, id) }, stored, secrets),
    ).toEqual({
      type: 'bearer',
      token: { value: 'SECRET-T' },
    });
  });

  it('uses a typed credential as typed, and ignores "none"', () => {
    expect(resolveIncomingAuth({ type: 'bearer', token: field('typed') }, null, secrets)).toEqual({
      type: 'bearer',
      token: { value: 'typed' },
    });
    expect(resolveIncomingAuth({ type: 'none' }, null, secrets)).toBeUndefined();
  });

  it('refuses a masked credential it cannot trace, and one that belongs elsewhere', () => {
    const stored = protectAuth({ type: 'bearer', token: field('SECRET-T') }, null, secrets);
    expect(() =>
      resolveIncomingAuth({ type: 'bearer', token: field(SECRET_MASK) }, stored, secrets),
    ).toThrow(AppError);
    expect(() =>
      resolveIncomingAuth(
        { type: 'bearer', token: field(SECRET_MASK, '11111111-1111-4111-8111-111111111111') },
        stored,
        secrets,
      ),
    ).toThrow(AppError);
    expect(() =>
      resolveIncomingAuth({ type: 'bearer', token: field(SECRET_MASK) }, null, secrets),
    ).toThrow(AppError);
  });

  it('says a damaged secret cannot be read, without saying why', () => {
    const stored = protectAuth({ type: 'bearer', token: field('SECRET-T') }, null, secrets) as {
      token: { secret: { envelope: { tag: string } } };
    };
    stored.token.secret.envelope.tag = 'AAAAAAAAAAAAAAAAAAAAAA==';
    try {
      resolveStoredAuth(stored as unknown as StoredAuth, secrets);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect(JSON.stringify((error as AppError).details)).not.toContain('SECRET-T');
      expect((error as AppError).status).toBe(409);
    }
  });

  it('cannot decrypt a credential as something else: the purpose is part of the encryption', () => {
    const stored = protectAuth({ type: 'bearer', token: field('SECRET-T') }, null, secrets) as {
      token: { secret: { envelope: Parameters<typeof secrets.decrypt>[0] } };
    };
    expect(() => secrets.decrypt(stored.token.secret.envelope, 'request-header')).toThrow();
    expect(() => secrets.decrypt(stored.token.secret.envelope, 'environment-variable')).toThrow();
  });
});

describe('conflicts with the rest of the configuration', () => {
  const none = { headers: [], queryParams: [] };
  const bearer: ApiAuth = { type: 'bearer', token: field('x') };

  it('refuses Bearer and Basic next to an enabled Authorization header', () => {
    for (const auth of [
      bearer,
      { type: 'basic', username: 'a', password: field('b') } as ApiAuth,
    ]) {
      const problems = authConflicts({
        ...none,
        headers: [{ key: ' authorization ', enabled: true }],
        auth,
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]!.field).toBe('config.auth');
    }
    // A switched-off header is not sent, so it is not a conflict.
    expect(
      authConflicts({ ...none, headers: [{ key: 'Authorization', enabled: false }], auth: bearer }),
    ).toEqual([]);
  });

  it('refuses an API key header that is already set, and a query parameter that is already set', () => {
    const header: ApiAuth = { type: 'apiKey', in: 'header', name: 'X-Key', value: field('v') };
    expect(
      authConflicts({ ...none, headers: [{ key: 'x-KEY', enabled: true }], auth: header }),
    ).toHaveLength(1);
    const query: ApiAuth = { type: 'apiKey', in: 'query', name: 'k', value: field('v') };
    expect(
      authConflicts({ ...none, queryParams: [{ key: 'k', enabled: true }], auth: query }),
    ).toHaveLength(1);
    expect(
      authConflicts({ ...none, queryParams: [{ key: 'other', enabled: true }], auth: query }),
    ).toEqual([]);
  });

  it('refuses a name that cannot be a header, and a Basic username with a colon', () => {
    for (const name of ['Bad Name', 'a:b', '__proto__', 'x\ny']) {
      const problems = authConflicts({
        ...none,
        auth: { type: 'apiKey', in: 'header', name, value: field('v') },
      });
      expect(problems[0]?.field, name).toBe('config.auth.name');
    }
    const colon = authConflicts({
      ...none,
      auth: { type: 'basic', username: 'a:b', password: field('p') },
    });
    expect(colon[0]?.field).toBe('config.auth.username');
  });

  it('has nothing to say about "none" or no auth', () => {
    expect(
      authConflicts({
        ...none,
        headers: [{ key: 'Authorization', enabled: true }],
        auth: { type: 'none' },
      }),
    ).toEqual([]);
    expect(authConflicts({ ...none, headers: [{ key: 'Authorization', enabled: true }] })).toEqual(
      [],
    );
  });
});
