import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from './logger.js';

function logAndCapture(object: object): string {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink).info(object);
  return lines.join('');
}

describe('logger redaction of request configuration and secrets', () => {
  it('hides header values wherever a request configuration appears', () => {
    const output = logAndCapture({
      config: { headers: [{ key: 'Authorization', value: 'Bearer SECRET-A' }] },
      request: { config: { headers: [{ key: 'Cookie', value: 'sid=SECRET-B' }] } },
      payload: { config: { headers: [{ key: 'X-API-Key', value: 'SECRET-C' }] } },
    });
    expect(output).not.toMatch(/SECRET-[ABC]/);
    expect(output).toContain('"key":"Authorization"'); // names are not secret
  });

  it('hides stored secret envelopes and encryption keys', () => {
    const output = logAndCapture({
      row: { secret: { id: 'x', envelope: { ct: 'CIPHERTEXT-1', iv: 'IV-1', tag: 'TAG-1' } } },
      env: { ENCRYPTION_KEY: 'KEY-MATERIAL' },
      options: { encryptionKey: 'KEY-MATERIAL-2' },
    });
    expect(output).not.toMatch(/CIPHERTEXT-1|IV-1|TAG-1|KEY-MATERIAL/);
  });

  it('still hides the credentials it always hid', () => {
    const output = logAndCapture({
      req: { headers: { authorization: 'Bearer SECRET-D', cookie: 'sid=SECRET-E' } },
      user: { password: 'SECRET-F', token: 'SECRET-G' },
    });
    expect(output).not.toMatch(/SECRET-[DEFG]/);
  });
});
