import net from 'node:net';
import tls from 'node:tls';
import { generate } from 'selfsigned';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSmtpMailer } from './mailer.js';

// The real nodemailer library talking to a small mail server on this machine, so the whole
// exchange (upgrade to TLS, sign-in, message) is checked without any real account. The
// certificate is made for this run and trusted only where it is passed in.

let cert = '';
let key = '';
beforeAll(async () => {
  const pems = await generate([{ name: 'commonName', value: 'localhost' }], {
    keySize: 2048,
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }],
  });
  cert = pems.cert;
  key = pems.private;
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

type Seen = { plain: string[]; secure: string[]; message: string };

/** Speaks just enough SMTP: greeting, STARTTLS, AUTH PLAIN, one message. */
async function fakeMailServer(options: { offersTls: boolean; acceptsPassword?: boolean }) {
  const seen: Seen = { plain: [], secure: [], message: '' };
  const sockets = new Set<net.Socket>();

  function converse(socket: net.Socket, encrypted: boolean) {
    let buffer = '';
    let inData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on('error', () => undefined);
    socket.on('data', function onData(chunk: Buffer) {
      buffer += chunk.toString('utf8');
      let at = buffer.indexOf('\r\n');
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        at = buffer.indexOf('\r\n');
        if (inData) {
          if (line === '.') {
            inData = false;
            say('250 queued');
          } else seen.message += `${line}\n`;
          continue;
        }
        (encrypted ? seen.secure : seen.plain).push(line);
        const command = line.split(' ')[0]?.toUpperCase();
        if (command === 'EHLO' || command === 'HELO') {
          if (encrypted) say('250-localhost\r\n250 AUTH PLAIN');
          else say(options.offersTls ? '250-localhost\r\n250 STARTTLS' : '250 localhost');
        } else if (command === 'STARTTLS' && options.offersTls) {
          say('220 go ahead');
          socket.removeListener('data', onData);
          converse(new tls.TLSSocket(socket, { isServer: true, key, cert }), true);
          return;
        } else if (command === 'AUTH') {
          say(options.acceptsPassword === false ? '535 5.7.8 bad credentials' : '235 ok');
        } else if (command === 'MAIL' || command === 'RCPT') say('250 ok');
        else if (command === 'DATA') {
          inData = true;
          say('354 send it');
        } else if (command === 'QUIT') say('221 bye');
        else say('502 not supported');
      }
    });
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.write('220 localhost ready\r\n');
    converse(socket, false);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as net.AddressInfo).port, seen };
}

const mailerFor = (port: number) =>
  createSmtpMailer({
    host: '127.0.0.1',
    port,
    user: 'app@example.test',
    password: 'app-password-1234',
    from: 'DevAPI Studio <app@example.test>',
    tls: { ca: cert, servername: 'localhost' },
  });

const MESSAGE = {
  to: 'someone@example.test',
  subject: 'Confirm your email address',
  text: 'Open this link:\nhttps://app.test/verify-email#token=abc123',
};

describe('sending with nodemailer, end to end', () => {
  it('encrypts first, then signs in, and delivers the message', async () => {
    const server = await fakeMailServer({ offersTls: true });
    await mailerFor(server.port).send(MESSAGE);

    // Nothing but the greeting and the upgrade travelled unencrypted.
    expect(server.seen.plain.join('\n')).toMatch(/^EHLO .*\nSTARTTLS$/);
    const signIn = server.seen.secure.find((line) => line.startsWith('AUTH PLAIN '));
    expect(Buffer.from(signIn?.slice(11) ?? '', 'base64').toString('utf8')).toBe(
      '\u0000app@example.test\u0000app-password-1234',
    );
    expect(server.seen.secure).toContain('RCPT TO:<someone@example.test>');
    expect(server.seen.message).toContain('Subject: Confirm your email address');
    // The body may be wrapped for transport; the link's parts are there.
    expect(server.seen.message.replace(/=\n/g, '').replace(/=3D/g, '=')).toContain(
      'https://app.test/verify-email#token=abc123',
    );
  });

  it('refuses to sign in over a connection that cannot be encrypted', async () => {
    const server = await fakeMailServer({ offersTls: false });
    await expect(mailerFor(server.port).send(MESSAGE)).rejects.toMatchObject({
      name: 'EmailError',
    });
    expect(server.seen.plain.join('\n')).not.toMatch(/AUTH|MAIL FROM/);
  });

  it('reports a wrong password as EAUTH', async () => {
    const server = await fakeMailServer({ offersTls: true, acceptsPassword: false });
    await expect(mailerFor(server.port).send(MESSAGE)).rejects.toMatchObject({
      name: 'EmailError',
      reason: 'EAUTH',
    });
    expect(server.seen.message).toBe('');
  });
});
