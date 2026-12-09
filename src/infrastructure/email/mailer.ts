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

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
// Brevo's limit for the name shown next to a sender.
const BREVO_NAME_MAX = 70;

/** Splits `Name <address>` (or a bare address) into the two parts Brevo wants. */
export function parseSender(from: string): { email: string; name?: string } {
  const match = /^\s*(.*?)\s*<\s*([^<>\s]+)\s*>\s*$/.exec(from);
  if (!match) return { email: from.trim() };
  const email = match[2] ?? '';
  const name = (match[1] ?? '').replace(/^"(.*)"$/, '$1').trim();
  return name === '' ? { email } : { email, name: name.slice(0, BREVO_NAME_MAX) };
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, '<br>');

// Brevo's error answer holds a short machine code (`invalid_parameter`) and a readable sentence.
// The sentence can quote what was sent, so only a code of plain lowercase letters is ever kept.
function brevoReason(status: number, body: unknown): string {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z_]{3,40}$/.test(code) ? code : `http_${status}`;
}

/**
 * Sends through Brevo's web API (https://developers.brevo.com/reference/send-transac-email). It
 * uses an ordinary HTTPS request, so it works on hosts that block the mail (SMTP) ports. The
 * address is fixed: nothing a visitor types can change where the key or a message is sent.
 */
export function createBrevoMailer(options: {
  apiKey: string;
  /** `Name <address>` or an address. It must be a sender set up in the Brevo account. */
  from: string;
  /** Tests only. */
  fetch?: typeof fetch;
  /** Tests only. */
  url?: string;
}): Mailer {
  const doFetch = options.fetch ?? fetch;
  const sender = parseSender(options.from);
  return {
    async send(message) {
      let response: Response;
      try {
        response = await doFetch(options.url ?? BREVO_SEND_URL, {
          method: 'POST',
          headers: {
            'api-key': options.apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            sender,
            // An object in a list, so the address is never read as several addresses.
            to: [{ email: message.to }],
            subject: message.subject,
            textContent: message.text,
            htmlContent: message.html ?? `<p>${escapeHtml(message.text)}</p>`,
          }),
          redirect: 'error', // the key must never follow a redirect to another address
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch (error) {
        const reason =
          (error as { name?: unknown } | null)?.name === 'TimeoutError' ? 'timeout' : 'network';
        throw new EmailError(`The mail service could not be reached (${reason}).`, reason);
      }
      if (response.ok) {
        await response.body?.cancel();
        return;
      }
      const body: unknown = await response.json().catch(() => null);
      const reason = brevoReason(response.status, body);
      throw new EmailError(`The mail service did not accept the message (${reason}).`, reason);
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
  EMAIL_PROVIDER: 'none' | 'file' | 'smtp' | 'brevo';
  EMAIL_FROM?: string | undefined;
  BREVO_API_KEY?: string | undefined;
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
  if (env.EMAIL_PROVIDER === 'brevo') {
    // Both were required at startup when the provider is "brevo".
    return createBrevoMailer({
      apiKey: env.BREVO_API_KEY as string,
      from: env.EMAIL_FROM as string,
    });
  }
  if (env.EMAIL_PROVIDER === 'file') return createFileMailer(env.EMAIL_OUTBOX_DIR);
  return null;
}
