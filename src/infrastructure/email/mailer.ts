import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTransport as nodemailerTransport } from 'nodemailer';

// The one place mail leaves the application. Messages carry one-time links, so their content is
// never logged, and errors never repeat the content, the address or the account password.

export type EmailMessage = {
  to: string;
  subject: string;
  /** The plain-text version: every message has one. */
  text: string;
  /** The styled version, for mail programs that show it. */
  html?: string;
};
export type Mailer = { send: (message: EmailMessage) => Promise<void> };

export class EmailError extends Error {
  /** A short code that is safe to log, such as "EAUTH" (sign-in refused). */
  readonly reason: string;
  constructor(message: string, reason: string) {
    super(message);
    this.name = 'EmailError';
    this.reason = reason;
  }
}

const SEND_TIMEOUT_MS = 10_000;

// A mail server's error can quote the address or the message, so only its code is kept.
function smtpReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z]{2,20}$/.test(code) ? code : 'unknown';
}

/**
 * Sends through an ordinary mail account over SMTP: Gmail with an "app password", or any other
 * provider. The connection is always encrypted: from the start on port 465, and with a required
 * upgrade (STARTTLS) on any other port. See https://nodemailer.com/smtp
 */
export function createSmtpMailer(options: {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  /** Tests only. */
  createTransport?: typeof nodemailerTransport;
  /** Tests only: trust a certificate made for the test. Checking is never switched off. */
  tls?: { ca: string; servername: string };
}): Mailer {
  const create = options.createTransport ?? nodemailerTransport;
  const transport = create({
    host: options.host,
    port: options.port,
    secure: options.port === 465,
    requireTLS: options.port !== 465,
    auth: { user: options.user, pass: options.password },
    connectionTimeout: SEND_TIMEOUT_MS,
    greetingTimeout: SEND_TIMEOUT_MS,
    socketTimeout: 2 * SEND_TIMEOUT_MS,
    // Our messages carry their own content: the library may never read a file or fetch an address.
    disableFileAccess: true,
    disableUrlAccess: true,
    ...(options.tls ? { tls: options.tls } : {}),
  });
  return {
    async send(message) {
      try {
        await transport.sendMail({
          from: options.from,
          // As an object, so the address is never read as a list of addresses.
          to: { name: '', address: message.to },
          subject: message.subject,
          text: message.text,
          ...(message.html !== undefined ? { html: message.html } : {}),
        });
      } catch (error) {
        const reason = smtpReason(error);
        throw new EmailError(`The mail server did not accept the message (${reason}).`, reason);
      }
    },
  };
}

/** Development only: each message becomes a JSON file, so links can be followed without mail. */
export function createFileMailer(directory: string): Mailer {
  return {
    async send(message) {
      await mkdir(directory, { recursive: true });
      const name = `${Date.now()}-${randomUUID()}.json`;
      await writeFile(path.join(directory, name), JSON.stringify(message, null, 2), {
        mode: 0o600,
      });
    },
  };
}

/** Null when mail is turned off. The settings were validated at startup. */
export function createMailerFromEnv(env: {
  EMAIL_PROVIDER: 'none' | 'file' | 'smtp';
  EMAIL_FROM?: string | undefined;
  SMTP_HOST: string;
  SMTP_PORT: number;
  SMTP_USER?: string | undefined;
  SMTP_PASSWORD?: string | undefined;
  EMAIL_OUTBOX_DIR: string;
}): Mailer | null {
  if (env.EMAIL_PROVIDER === 'smtp') {
    const user = env.SMTP_USER as string;
    return createSmtpMailer({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      user,
      password: env.SMTP_PASSWORD as string,
      // Gmail sends from the signed-in address whatever is written here.
      from: env.EMAIL_FROM ?? `DevAPI Studio <${user}>`,
    });
  }
  if (env.EMAIL_PROVIDER === 'file') return createFileMailer(env.EMAIL_OUTBOX_DIR);
  return null;
}
