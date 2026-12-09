import { describe, expect, it, vi } from 'vitest';
import { createBrevoMailer, createMailerFromEnv, EmailError, parseSender } from './mailer.js';

const KEY = 'xkeysib-test-key-do-not-leak';
const MESSAGE = {
  to: 'person@example.com',
  subject: 'Confirm your email',
  text: 'Open this link: https://app.example/confirm?token=abc',
  html: '<p>Open this link</p>',
};

type Call = { url: string; init: RequestInit };
function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer();
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const created = () => new Response(JSON.stringify({ messageId: '<1@x>' }), { status: 201 });
const mailerWith = (fetchFn: typeof fetch, from = 'DevAPI Studio <no-reply@example.com>') =>
  createBrevoMailer({ apiKey: KEY, from, fetch: fetchFn });

async function failure(promise: Promise<void>): Promise<EmailError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EmailError);
    return error as EmailError;
  }
  throw new Error('Expected the send to fail.');
}

describe('parseSender', () => {
  it('reads a name and an address, a quoted name, and a bare address', () => {
    expect(parseSender('DevAPI Studio <no-reply@example.com>')).toEqual({
      email: 'no-reply@example.com',
      name: 'DevAPI Studio',
    });
    expect(parseSender('"DevAPI, Studio" <no-reply@example.com>')).toEqual({
      email: 'no-reply@example.com',
      name: 'DevAPI, Studio',
    });
    expect(parseSender('no-reply@example.com')).toEqual({ email: 'no-reply@example.com' });
    expect(parseSender('<no-reply@example.com>')).toEqual({ email: 'no-reply@example.com' });
  });

  it('keeps the name within Brevo’s limit of 70 characters', () => {
    expect(parseSender(`${'x'.repeat(100)} <a@example.com>`).name).toHaveLength(70);
  });
});

describe('the Brevo mailer', () => {
  it('posts the message to Brevo’s address with the key in the api-key header', async () => {
    const { fetchFn, calls } = fakeFetch(created);
    await mailerWith(fetchFn).send(MESSAGE);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(call?.init.method).toBe('POST');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['api-key']).toBe(KEY);
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      sender: { email: 'no-reply@example.com', name: 'DevAPI Studio' },
      to: [{ email: 'person@example.com' }],
      subject: MESSAGE.subject,
      textContent: MESSAGE.text,
      htmlContent: MESSAGE.html,
    });
  });

  it('never follows a redirect (the key must not travel on) and gives up after a time limit', async () => {
    const { fetchFn, calls } = fakeFetch(created);
    await mailerWith(fetchFn).send(MESSAGE);
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('makes an HTML version from the text when there is none, with markup made harmless', async () => {
    const { fetchFn, calls } = fakeFetch(created);
    await mailerWith(fetchFn).send({ to: MESSAGE.to, subject: 's', text: 'a <b>&</b>\nline' });
    const body = JSON.parse(String(calls[0]?.init.body)) as { htmlContent: string };
    expect(body.htmlContent).toBe('<p>a &#60;b&#62;&#38;&#60;/b&#62;<br>line</p>');
  });

  it('sends one recipient, however the address is written', async () => {
    const { fetchFn, calls } = fakeFetch(created);
    await mailerWith(fetchFn).send({ ...MESSAGE, to: 'a@example.com,b@example.com' });
    const body = JSON.parse(String(calls[0]?.init.body)) as { to: unknown[] };
    expect(body.to).toEqual([{ email: 'a@example.com,b@example.com' }]);
  });
});

describe('the Brevo mailer when sending fails', () => {
  it('keeps only a safe code, never the key, the address or the content', async () => {
    const { fetchFn } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            code: 'unauthorized',
            message: `Key ${KEY} refused; message to ${MESSAGE.to}: ${MESSAGE.text}`,
          }),
          { status: 401 },
        ),
    );
    const error = await failure(mailerWith(fetchFn).send(MESSAGE));
    expect(error.reason).toBe('unauthorized');
    for (const secret of [KEY, MESSAGE.to, 'token=abc', 'Open this link']) {
      expect(error.message).not.toContain(secret);
      expect(String(error.stack)).not.toContain(secret);
    }
  });

  it('falls back to the HTTP status when the answer has no usable code', async () => {
    for (const [status, body] of [
      [500, 'not json'],
      [400, JSON.stringify({ code: 'Authentication failed', message: 'x' })],
      [429, JSON.stringify({ message: 'slow down' })],
      [403, JSON.stringify({ code: 'a'.repeat(200) })],
    ] as const) {
      const { fetchFn } = fakeFetch(() => new Response(body, { status }));
      const error = await failure(mailerWith(fetchFn).send(MESSAGE));
      expect(error.reason, String(status)).toBe(`http_${status}`);
    }
  });

  it('reports a network failure and a timeout without repeating what the library said', async () => {
    const down = fakeFetch(() => Promise.reject(new Error(`connect failed for ${KEY}`)));
    const downError = await failure(mailerWith(down.fetchFn).send(MESSAGE));
    expect(downError.reason).toBe('network');
    expect(downError.message).not.toContain(KEY);

    const slow = fakeFetch(() =>
      Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
    );
    expect((await failure(mailerWith(slow.fetchFn).send(MESSAGE))).reason).toBe('timeout');
  });
});

describe('createMailerFromEnv with Brevo', () => {
  const base = {
    EMAIL_PROVIDER: 'brevo' as const,
    SMTP_HOST: 'smtp.gmail.com',
    SMTP_PORT: 465,
    EMAIL_OUTBOX_DIR: '.outbox',
  };

  it('makes a mailer when the key and sender are given', () => {
    expect(
      createMailerFromEnv({ ...base, BREVO_API_KEY: KEY, EMAIL_FROM: 'a@example.com' }),
    ).not.toBeNull();
  });
});
