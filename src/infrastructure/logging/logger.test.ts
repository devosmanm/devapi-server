import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from './logger.js';

describe('logger redaction', () => {
  it('removes credentials from log output', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);

    log.info({
      req: { headers: { authorization: 'Bearer secret-token', cookie: 'sid=abc123' } },
      user: { password: 'hunter2', token: 'tok-xyz' },
    });

    const output = lines.join('');
    expect(output).not.toMatch(/secret-token|abc123|hunter2|tok-xyz/);
    expect(output).toContain('[REDACTED]');
  });
});
