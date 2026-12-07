import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createFileMailer, createMailerFromEnv, createSmtpMailer, EmailError } from './mailer.js';

const MESSAGE = {
  to: 'someone@example.test',
  subject: 'Reset',
  text: 'https://app.test/reset-password#token=SECRET-TOKEN',
};

describe('the SMTP mailer (Gmail and others)', () => {
  const account = {
    host: 'smtp.gmail.com',
    port: 465,
    user: 'app@gmail.com',
    password: 'app-password-SECRET',
    from: 'DevAPI Studio <app@gmail.com>',
  };

  function fakeTransport(sendMail: () => Promise<unknown>) {
    const send = vi.fn(sendMail);
    const create = vi.fn<(options: unknown) => unknown>(() => ({ sendMail: send }));
    return { send, create, createTransport: create as never };
  }

  it.each([
    [465, true, false],
    [587, false, true],
  ])('always encrypts: port %i', async (port, secure, requireTLS) => {
    const fake = fakeTransport(() => Promise.resolve({}));
    createSmtpMailer({ ...account, port, createTransport: fake.createTransport });
    expect(fake.create.mock.calls[0]?.[0]).toMatchObject({
      host: 'smtp.gmail.com',
      port,
      secure,
      requireTLS,
      auth: { user: 'app@gmail.com', pass: 'app-password-SECRET' },
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  });

  it('sends plain text to exactly one address', async () => {
    const fake = fakeTransport(() => Promise.resolve({}));
    await createSmtpMailer({ ...account, createTransport: fake.createTransport }).send(MESSAGE);
    expect(fake.send).toHaveBeenCalledWith({
      from: account.from,
      to: { name: '', address: MESSAGE.to },
      subject: MESSAGE.subject,
      text: MESSAGE.text,
    });
  });

  it('keeps only the error code when the server refuses', async () => {
    const refusal = Object.assign(new Error(`535 bad login for ${MESSAGE.to} ${MESSAGE.text}`), {
      code: 'EAUTH',
    });
    const fake = fakeTransport(() => Promise.reject(refusal));
    const error = await createSmtpMailer({ ...account, createTransport: fake.createTransport })
      .send(MESSAGE)
      .then(
        () => null,
        (err: unknown) => err as EmailError,
      );
    expect(error).toBeInstanceOf(EmailError);
    expect(error?.reason).toBe('EAUTH');
    expect(JSON.stringify([error?.message, error?.reason, error?.cause])).not.toMatch(
      /SECRET|someone@/,
    );
  });

  it('reports a server that cannot be reached, with the real library', async () => {
    // Nothing listens on port 1 of this machine.
    const mailer = createSmtpMailer({ ...account, host: '127.0.0.1', port: 1 });
    await expect(mailer.send(MESSAGE)).rejects.toMatchObject({
      name: 'EmailError',
      reason: expect.stringMatching(/^E[A-Z]+$/),
    });
  });
});

describe('the development file mailer', () => {
  it('writes one file per message', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'devapi-mail-'));
    try {
      const mailer = createFileMailer(path.join(directory, 'outbox'));
      await mailer.send(MESSAGE);
      await mailer.send({ ...MESSAGE, subject: 'Second' });
      const names = await readdir(path.join(directory, 'outbox'));
      expect(names).toHaveLength(2);
      const first = await readFile(
        path.join(directory, 'outbox', names.sort()[0] as string),
        'utf8',
      );
      expect(JSON.parse(first)).toMatchObject({ to: 'someone@example.test' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('choosing a mailer', () => {
  it('follows the setting, and "none" means no mailer', () => {
    const base = { EMAIL_OUTBOX_DIR: '.outbox', SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 465 };
    expect(
      createMailerFromEnv({
        ...base,
        EMAIL_PROVIDER: 'smtp',
        SMTP_USER: 'app@gmail.com',
        SMTP_PASSWORD: 'p',
      }),
    ).not.toBeNull();
    expect(createMailerFromEnv({ ...base, EMAIL_PROVIDER: 'none' })).toBeNull();
    expect(createMailerFromEnv({ ...base, EMAIL_PROVIDER: 'file' })).not.toBeNull();
  });
});
