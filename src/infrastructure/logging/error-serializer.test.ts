import { pino } from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../database/prisma.js';
import { cleanupTestData, registerWithWorkspace } from '../../tests/helpers.js';
import { serializeError } from './http-serializers.js';
import { logger } from './logger.js';

afterAll(cleanupTestData);

describe('what is logged about an error', () => {
  it('keeps the kind, message, code and stack', () => {
    const error = Object.assign(new Error('Something broke'), {
      code: 'ECONNRESET',
      syscall: 'read',
    });
    const logged = serializeError(error);
    expect(logged).toMatchObject({
      type: 'Error',
      message: 'Something broke',
      code: 'ECONNRESET',
      syscall: 'read',
    });
    expect(logged['stack']).toEqual(expect.any(String));
  });

  it('drops everything else an error object may carry', () => {
    const error = Object.assign(new Error('Database error'), {
      meta: {
        modelName: 'EnvironmentVariable',
        driverAdapterError: { cause: { detail: 'Failing row contains (SECRET-ROW)' } },
      },
      cause: new Error('Failing row contains (SECRET-CAUSE)'),
      detail: 'Failing row contains (SECRET-DETAIL)',
      data: { content: 'SECRET-DOCUMENT' },
      response: { body: 'SECRET-BODY' },
    });
    const logged = serializeError(error);
    expect(JSON.stringify(logged)).not.toMatch(/SECRET/);
    expect(logged['model']).toBe('EnvironmentVariable'); // which table is useful, and is not data
  });

  it('handles things that are not errors', () => {
    expect(serializeError('SECRET-STRING')).toEqual({ type: 'NonError' });
    expect(serializeError({ message: 'SECRET-OBJECT' })).toEqual({ type: 'NonError' });
    expect(serializeError(undefined)).toEqual({ type: 'NonError' });
  });

  it('is what the application logger uses for every { err } it logs', () => {
    const serializers = (logger as unknown as Record<symbol, Record<string, unknown>>)[
      pino.symbols.serializersSym
    ];
    expect(serializers?.['err']).toBe(serializeError);
  });

  it('keeps a failing database row out of the log: Postgres puts every value in the error', async () => {
    const user = await registerWithWorkspace();
    const created = await user.browser
      .post(`${user.base}/environments`)
      .send({ name: 'Probe', variables: [] });
    const failure = await prisma.environmentVariable
      .create({
        data: {
          environmentId: created.body.data.id,
          key: 'not a valid name',
          value: 'PLAINTEXT-VARIABLE-VALUE',
          isSecret: false,
        },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Error);
    // The raw error really does carry the value (this is why the allow-list exists)...
    expect(JSON.stringify((failure as { meta?: unknown }).meta)).toContain(
      'PLAINTEXT-VARIABLE-VALUE',
    );
    // ...and what is logged does not.
    const logged = JSON.stringify(serializeError(failure));
    expect(logged).not.toContain('PLAINTEXT-VARIABLE-VALUE');
    expect(logged).toContain('EnvironmentVariable');
  });
});
