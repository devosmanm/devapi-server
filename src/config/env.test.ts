import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseEnv } from './env.js';

const KEY = randomBytes(32).toString('base64');
const VALID = {
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  ENCRYPTION_KEY: KEY,
};

describe('parseEnv', () => {
  it('applies defaults and coerces numbers', () => {
    const env = parseEnv({ ...VALID, PORT: '4000' });
    expect(env.PORT).toBe(4000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.SESSION_TTL_DAYS).toBe(7);
    expect(env.SESSION_IDLE_MINUTES).toBe(30);
    expect(env.AUTH_RATE_LIMIT_MAX).toBe(10);
  });

  it('turns request sending on by default in development and test, but OFF in production', () => {
    expect(parseEnv({ ...VALID, NODE_ENV: 'development' }).EXECUTION_ENABLED).toBe(true);
    expect(parseEnv({ ...VALID, NODE_ENV: 'test' }).EXECUTION_ENABLED).toBe(true);
    expect(parseEnv({ ...VALID, NODE_ENV: 'production' }).EXECUTION_ENABLED).toBe(false);
  });

  it('lets request sending be set explicitly, and rejects anything but true or false', () => {
    // In production it is only accepted together with the free trial (see the trial tests below).
    expect(
      parseEnv({
        ...VALID,
        NODE_ENV: 'production',
        EXECUTION_ENABLED: 'true',
        EXECUTION_TRIAL_ENABLED: 'true',
      }).EXECUTION_ENABLED,
    ).toBe(true);
    expect(
      parseEnv({ ...VALID, NODE_ENV: 'development', EXECUTION_ENABLED: 'false' }).EXECUTION_ENABLED,
    ).toBe(false);
    expect(() => parseEnv({ ...VALID, EXECUTION_ENABLED: 'yes' })).toThrowError(
      /EXECUTION_ENABLED/,
    );
  });

  it('sends mail to a folder in development, and nowhere elsewhere, unless told otherwise', () => {
    expect(parseEnv({ ...VALID, NODE_ENV: 'development' }).EMAIL_PROVIDER).toBe('file');
    expect(parseEnv({ ...VALID, NODE_ENV: 'test' }).EMAIL_PROVIDER).toBe('none');
    const production = parseEnv({ ...VALID, NODE_ENV: 'production' });
    expect(production.EMAIL_PROVIDER).toBe('none');
    expect(production.REQUIRE_VERIFIED_EMAIL).toBe(false);
  });

  it('requires a confirmed address by default once real mail is configured', () => {
    const gmail = {
      ...VALID,
      NODE_ENV: 'production',
      EMAIL_PROVIDER: 'smtp',
      SMTP_USER: 'app@gmail.com',
      SMTP_PASSWORD: 'abcd efgh ijkl mnop',
    };
    expect(parseEnv(gmail).REQUIRE_VERIFIED_EMAIL).toBe(true);
    expect(parseEnv({ ...gmail, REQUIRE_VERIFIED_EMAIL: 'false' }).REQUIRE_VERIFIED_EMAIL).toBe(
      false,
    );
  });

  it('needs only the Gmail address and app password to send through Gmail', () => {
    const env = parseEnv({
      ...VALID,
      NODE_ENV: 'production',
      EMAIL_PROVIDER: 'smtp',
      SMTP_USER: 'app@gmail.com',
      SMTP_PASSWORD: 'abcd efgh ijkl mnop',
    });
    expect(env.SMTP_HOST).toBe('smtp.gmail.com');
    expect(env.SMTP_PORT).toBe(465);
    // Google shows the app password with spaces.
    expect(env.SMTP_PASSWORD).toBe('abcdefghijklmnop');
    expect(env.REQUIRE_VERIFIED_EMAIL).toBe(true);
    // Another provider's password is left exactly as written.
    expect(
      parseEnv({
        ...VALID,
        EMAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'mail.example.com',
        SMTP_USER: 'a@example.com',
        SMTP_PASSWORD: 'with space',
      }).SMTP_PASSWORD,
    ).toBe('with space');
  });

  it('refuses incomplete mail-account settings without repeating the password', () => {
    expect(() => parseEnv({ ...VALID, EMAIL_PROVIDER: 'smtp' })).toThrowError(/SMTP_USER/);
    try {
      parseEnv({ ...VALID, EMAIL_PROVIDER: 'smtp', SMTP_PASSWORD: 'VERY-SECRET-PASSWORD' });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as Error).message).toMatch(/SMTP_USER/);
      expect((error as Error).message).not.toContain('VERY-SECRET-PASSWORD');
    }
  });

  it('treats email lines left empty as not set', () => {
    const env = parseEnv({
      ...VALID,
      EMAIL_PROVIDER: 'file',
      EMAIL_FROM: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '  ',
      SMTP_HOST: '',
      SMTP_PORT: '',
    });
    expect(env.SMTP_USER).toBeUndefined();
    expect(env.SMTP_PASSWORD).toBeUndefined();
    expect(env.SMTP_HOST).toBe('smtp.gmail.com');
    expect(env.SMTP_PORT).toBe(465);
    // Empty lines do not satisfy a provider that needs them.
    expect(() =>
      parseEnv({ ...VALID, EMAIL_PROVIDER: 'smtp', SMTP_USER: '', SMTP_PASSWORD: '' }),
    ).toThrowError(/SMTP_USER/);
  });

  it('refuses email settings that cannot work', () => {
    expect(() =>
      parseEnv({ ...VALID, NODE_ENV: 'production', EMAIL_PROVIDER: 'file' }),
    ).toThrowError(/development only/);
    // Only the providers this app has.
    expect(() => parseEnv({ ...VALID, EMAIL_PROVIDER: 'resend' })).toThrowError(/EMAIL_PROVIDER/);
    expect(() =>
      parseEnv({ ...VALID, EMAIL_PROVIDER: 'none', REQUIRE_VERIFIED_EMAIL: 'true' }),
    ).toThrowError(/cannot be confirmed/);
  });

  it('fails fast, listing every problem', () => {
    expect(() => parseEnv({ PORT: 'abc', LOG_LEVEL: 'loud' })).toThrowError(
      /APP_ORIGIN[\s\S]*DATABASE_URL[\s\S]*PORT|PORT[\s\S]*APP_ORIGIN/,
    );
  });

  it('rejects a DATABASE_URL that is not a postgres URL', () => {
    expect(() => parseEnv({ ...VALID, DATABASE_URL: 'mysql://u:p@h/db' })).toThrowError(
      /DATABASE_URL/,
    );
  });

  it('does not echo secret values in error messages', () => {
    try {
      parseEnv({ ...VALID, DATABASE_URL: 'mysql://user:supersecret@h/db' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain('supersecret');
    }
  });

  it('returns an immutable object', () => {
    expect(Object.isFrozen(parseEnv(VALID))).toBe(true);
  });
});

describe('parseEnv: the encryption key', () => {
  it('refuses to start without a key, in every environment', () => {
    for (const NODE_ENV of ['development', 'test', 'production']) {
      const withoutKey = { APP_ORIGIN: VALID.APP_ORIGIN, DATABASE_URL: VALID.DATABASE_URL };
      expect(() => parseEnv({ ...withoutKey, NODE_ENV }), NODE_ENV).toThrowError(/ENCRYPTION_KEY/);
    }
  });

  it('refuses a key that is the wrong size or not base64, without printing it', () => {
    const tooShort = randomBytes(16).toString('base64');
    for (const bad of [tooShort, 'not-base64-at-all!!', '', '   ']) {
      try {
        parseEnv({ ...VALID, ENCRYPTION_KEY: bad });
        expect.unreachable();
      } catch (error) {
        expect(String(error)).toMatch(/ENCRYPTION_KEY/);
        if (bad.trim() !== '') expect(String(error)).not.toContain(bad);
      }
    }
  });

  it('accepts a rotation set: a new current key plus older keys', () => {
    const env = parseEnv({
      ...VALID,
      ENCRYPTION_KEY_VERSION: '2',
      ENCRYPTION_OLD_KEYS: `1:${randomBytes(32).toString('base64')}`,
    });
    expect(env.ENCRYPTION_KEY_VERSION).toBe(2);
  });

  it('rejects a rotation set that repeats a version or has a bad old key', () => {
    expect(() =>
      parseEnv({
        ...VALID,
        ENCRYPTION_KEY_VERSION: '1',
        ENCRYPTION_OLD_KEYS: `1:${randomBytes(32).toString('base64')}`,
      }),
    ).toThrowError(/ENCRYPTION_OLD_KEYS/);
    expect(() => parseEnv({ ...VALID, ENCRYPTION_OLD_KEYS: 'nonsense' })).toThrowError(
      /ENCRYPTION_OLD_KEYS/,
    );
  });

  it('never shows any key in the error, even when several things are wrong', () => {
    const oldKey = randomBytes(20).toString('base64');
    try {
      parseEnv({ ...VALID, ENCRYPTION_KEY: KEY.slice(0, 30), ENCRYPTION_OLD_KEYS: `2:${oldKey}` });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(KEY.slice(0, 30));
      expect(String(error)).not.toContain(oldKey);
    }
  });
});

describe('parseEnv: sending mail through Brevo', () => {
  const BREVO = {
    ...VALID,
    NODE_ENV: 'production',
    EMAIL_PROVIDER: 'brevo',
    BREVO_API_KEY: 'xkeysib-test',
    EMAIL_FROM: 'DevAPI Studio <no-reply@example.com>',
  };

  it('needs the key and a sender address, and asks for address confirmation by default', () => {
    const env = parseEnv(BREVO);
    expect(env.EMAIL_PROVIDER).toBe('brevo');
    expect(env.REQUIRE_VERIFIED_EMAIL).toBe(true);
    expect(() => parseEnv({ ...BREVO, BREVO_API_KEY: '' })).toThrowError(/BREVO_API_KEY/);
    expect(() => parseEnv({ ...BREVO, EMAIL_FROM: '' })).toThrowError(/EMAIL_FROM/);
    expect(() => parseEnv({ ...BREVO, EMAIL_FROM: 'DevAPI Studio' })).toThrowError(/EMAIL_FROM/);
  });

  it('lets confirmation be switched off, and does not need SMTP settings', () => {
    expect(parseEnv({ ...BREVO, REQUIRE_VERIFIED_EMAIL: 'false' }).REQUIRE_VERIFIED_EMAIL).toBe(
      false,
    );
    expect(parseEnv(BREVO).SMTP_USER).toBeUndefined();
  });

  it('does not repeat the key in an error', () => {
    try {
      parseEnv({ ...BREVO, EMAIL_FROM: '' });
    } catch (error) {
      expect(String(error)).not.toContain('xkeysib-test');
    }
  });
});

describe('parseEnv: the free trial of sending', () => {
  it('is off by default, with the accepted limits and approved sites', () => {
    const env = parseEnv(VALID);
    expect(env).toMatchObject({
      EXECUTION_TRIAL_ENABLED: false,
      EXECUTION_TRIAL_MINUTES: 15,
      EXECUTION_TRIAL_MAX_REQUESTS: 20,
      EXECUTION_TRIAL_DAILY_LIMIT: 500,
      EXECUTION_FULL_ACCESS_EMAILS: [],
    });
    expect(env.EXECUTION_TRIAL_HOSTS).toEqual([
      'jsonplaceholder.typicode.com',
      'httpbin.org',
      'postman-echo.com',
    ]);
  });

  it('reads the lists, lowercased', () => {
    const env = parseEnv({
      ...VALID,
      EXECUTION_TRIAL_ENABLED: 'true',
      EXECUTION_TRIAL_HOSTS: 'Example.com, api.example.org',
      EXECUTION_FULL_ACCESS_EMAILS: 'Owner@Example.com',
    });
    expect(env.EXECUTION_TRIAL_ENABLED).toBe(true);
    expect(env.EXECUTION_TRIAL_HOSTS).toEqual(['example.com', 'api.example.org']);
    expect(env.EXECUTION_FULL_ACCESS_EMAILS).toEqual(['owner@example.com']);
  });

  it('rejects a list that is not host names or addresses, without repeating it', () => {
    expect(() => parseEnv({ ...VALID, EXECUTION_TRIAL_HOSTS: '127.0.0.1' })).toThrowError(
      /EXECUTION_TRIAL_HOSTS/,
    );
    expect(() =>
      parseEnv({ ...VALID, EXECUTION_FULL_ACCESS_EMAILS: 'not-an-address' }),
    ).toThrowError(/EXECUTION_FULL_ACCESS_EMAILS/);
    try {
      parseEnv({ ...VALID, EXECUTION_FULL_ACCESS_EMAILS: 'not-an-address' });
    } catch (error) {
      expect(String(error)).not.toContain('not-an-address');
    }
  });

  it('rejects limits outside their range', () => {
    for (const bad of [
      { EXECUTION_TRIAL_MINUTES: '0' },
      { EXECUTION_TRIAL_MINUTES: '1441' },
      { EXECUTION_TRIAL_MAX_REQUESTS: '0' },
      { EXECUTION_TRIAL_DAILY_LIMIT: '0' },
    ]) {
      expect(() => parseEnv({ ...VALID, ...bad })).toThrowError();
    }
  });

  it('refuses to send requests for everybody on a production server', () => {
    const production = { ...VALID, NODE_ENV: 'production', EXECUTION_ENABLED: 'true' };
    expect(() => parseEnv(production)).toThrowError(/EXECUTION_TRIAL_ENABLED/);
    expect(() => parseEnv({ ...production, EXECUTION_TRIAL_ENABLED: 'false' })).toThrowError(
      /EXECUTION_TRIAL_ENABLED/,
    );
    expect(parseEnv({ ...production, EXECUTION_TRIAL_ENABLED: 'true' }).EXECUTION_ENABLED).toBe(
      true,
    );
    // Sending left off, or a development machine, is not affected.
    expect(parseEnv({ ...VALID, NODE_ENV: 'production' }).EXECUTION_ENABLED).toBe(false);
    expect(parseEnv({ ...VALID, NODE_ENV: 'development' }).EXECUTION_ENABLED).toBe(true);
  });
});

describe('parseEnv: request sending limits', () => {
  it('uses the accepted defaults', () => {
    const env = parseEnv(VALID);
    expect(env).toMatchObject({
      EXECUTION_RATE_LIMIT_PER_MINUTE: 60,
      EXECUTION_MAX_CONCURRENT_PER_USER: 5,
      EXECUTION_MAX_CONCURRENT_GLOBAL: 50,
      EXECUTION_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
      EXECUTION_DEFAULT_TIMEOUT_MS: 30_000,
      EXECUTION_MAX_TIMEOUT_MS: 60_000,
      EXECUTION_MAX_REDIRECTS: 3,
      EXECUTION_INSTANCE_COUNT: 1,
    });
    expect(env.EXECUTION_ALLOWED_PORTS).toEqual([80, 443, 8080, 8443]);
  });

  it('allows tightening the limits', () => {
    const env = parseEnv({
      ...VALID,
      EXECUTION_MAX_CONCURRENT_PER_USER: '2',
      EXECUTION_MAX_CONCURRENT_GLOBAL: '10',
      EXECUTION_RATE_LIMIT_PER_MINUTE: '20',
      EXECUTION_MAX_RESPONSE_BYTES: '1048576',
      EXECUTION_MAX_TIMEOUT_MS: '10000',
      EXECUTION_DEFAULT_TIMEOUT_MS: '5000',
      EXECUTION_MAX_REDIRECTS: '1',
    });
    expect(env).toMatchObject({
      EXECUTION_MAX_CONCURRENT_PER_USER: 2,
      EXECUTION_MAX_CONCURRENT_GLOBAL: 10,
      EXECUTION_RATE_LIMIT_PER_MINUTE: 20,
      EXECUTION_MAX_RESPONSE_BYTES: 1_048_576,
      EXECUTION_MAX_TIMEOUT_MS: 10_000,
      EXECUTION_DEFAULT_TIMEOUT_MS: 5_000,
      EXECUTION_MAX_REDIRECTS: 1,
    });
  });

  it('refuses to raise the limits above the accepted ceilings', () => {
    for (const bad of [
      { EXECUTION_MAX_RESPONSE_BYTES: String(10 * 1024 * 1024 + 1) },
      { EXECUTION_MAX_TIMEOUT_MS: '60001' },
      { EXECUTION_DEFAULT_TIMEOUT_MS: '60001' },
      { EXECUTION_MAX_REDIRECTS: '6' },
      { EXECUTION_MAX_CONCURRENT_PER_USER: '21' },
      { EXECUTION_MAX_CONCURRENT_GLOBAL: '501' },
      { EXECUTION_RATE_LIMIT_PER_MINUTE: '0' },
      { EXECUTION_INSTANCE_COUNT: '0' },
    ]) {
      expect(() => parseEnv({ ...VALID, ...bad }), JSON.stringify(bad)).toThrowError();
    }
  });

  it('refuses a default timeout longer than the maximum timeout', () => {
    expect(() =>
      parseEnv({
        ...VALID,
        EXECUTION_DEFAULT_TIMEOUT_MS: '20000',
        EXECUTION_MAX_TIMEOUT_MS: '10000',
      }),
    ).toThrowError(/EXECUTION_DEFAULT_TIMEOUT_MS/);
  });

  it('parses a port allow list and rejects malformed or always-blocked ports', () => {
    expect(
      parseEnv({ ...VALID, EXECUTION_ALLOWED_PORTS: ' 443 , 8443,443, 3000' })
        .EXECUTION_ALLOWED_PORTS,
    ).toEqual([443, 8443, 3000]);

    for (const bad of [
      '',
      ',',
      'abc',
      '80,abc',
      '0',
      '65536',
      '-1',
      '80.5',
      '22',
      '443,6379',
      '3306',
    ]) {
      expect(() => parseEnv({ ...VALID, EXECUTION_ALLOWED_PORTS: bad }), bad).toThrowError(
        /EXECUTION_ALLOWED_PORTS/,
      );
    }
  });
});
