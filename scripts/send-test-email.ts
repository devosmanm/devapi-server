// Sends one test message with the configured email settings, to check them before relying on them.
//
//   npm run email:test -w server -- you@example.com
//
// It reads server/.env. It never prints a password or key.
import { env } from '../src/config/env.js';
import { renderEmail } from '../src/infrastructure/email/layout.js';
import { createMailerFromEnv, EmailError } from '../src/infrastructure/email/mailer.js';

const out = (text: string) => process.stdout.write(`${text}\n`);
const to = process.argv[2] ?? '';

if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) {
  process.stderr.write('Usage: npm run email:test -w server -- you@example.com\n');
  process.exit(2);
}

const HELP: Record<string, string> = {
  EAUTH:
    'The sign-in was refused. For Gmail use an app password (it needs 2-Step Verification), not your normal password.',
  ETIMEDOUT: 'The mail server did not answer. Your network or host may block this port.',
  ESOCKET: 'The connection failed. Check SMTP_HOST and SMTP_PORT; some hosts block these ports.',
  ECONNECTION: 'Could not connect. Check SMTP_HOST and SMTP_PORT; some hosts block these ports.',
};

const mailer = createMailerFromEnv(env);
if (!mailer) {
  process.stderr.write('Email is switched off. Set EMAIL_PROVIDER in server/.env.\n');
  process.exit(1);
}

try {
  await mailer.send({
    to,
    subject: 'DevAPI Studio test email',
    ...renderEmail({
      heading: 'Your email settings work',
      preview: 'DevAPI Studio can send email.',
      paragraphs: ['If you can read this, DevAPI Studio can send email.'],
      action: { label: 'Open DevAPI Studio', url: env.APP_ORIGIN },
      notes: ['This test was sent by the email:test command.'],
    }),
  });
  out(
    env.EMAIL_PROVIDER === 'file'
      ? `No real mail was sent: EMAIL_PROVIDER is "file", so the message is in ${env.EMAIL_OUTBOX_DIR}.`
      : `Sent with "${env.EMAIL_PROVIDER}". Check the inbox (and the spam folder).`,
  );
} catch (error) {
  const reason = error instanceof EmailError ? error.reason : 'unknown';
  process.stderr.write(`Not sent (${reason}). ${HELP[reason] ?? 'Check the email settings.'}\n`);
  process.exitCode = 1;
}
