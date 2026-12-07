import { describe, expect, it } from 'vitest';
import { renderEmail } from '../../infrastructure/email/layout.js';
import {
  backupCodeUsedEmail,
  confirmationEmail,
  passwordChangedEmail,
  passwordResetEmail,
  twoStepChangedEmail,
  twoStepCodeEmail,
} from './account.emails.js';

const LINK = 'https://app.example.test/verify-email#token=abc-DEF_123';

const all = [
  ['confirmation', confirmationEmail('a@example.test', LINK, 24), /Confirm your email address/],
  ['password reset', passwordResetEmail('a@example.test', LINK, 30), /Reset your/],
  ['password changed', passwordChangedEmail('a@example.test', LINK), /password was changed/],
] as const;

describe.each(all)('the %s email', (_name, message, subject) => {
  it('has a subject, and the link in both the plain and the styled version', () => {
    expect(message.to).toBe('a@example.test');
    expect(message.subject).toMatch(subject);
    expect(message.text).toContain(LINK);
    expect(message.html).toContain(`href="${LINK}"`);
    expect(message.html).toContain('DevAPI Studio');
  });

  it('loads nothing from anywhere and runs nothing', () => {
    const html = message.html ?? '';
    expect(html).not.toMatch(/<img|<script|<link|<iframe|<form|@import|url\(/i);
    expect(html).not.toMatch(/\ssrc=/i);
    // The only addresses are the message's own link.
    const addresses = html.match(/https?:\/\/[^"'<\s]+/g) ?? [];
    expect(new Set(addresses)).toEqual(new Set([LINK]));
  });
});

describe('what the messages say', () => {
  it('states how long each link lasts', () => {
    expect(confirmationEmail('a@b.test', LINK, 24).text).toContain('once, for 24 hours');
    expect(passwordResetEmail('a@b.test', LINK, 30).text).toContain('once, for 30 minutes');
  });
});

describe('the layout', () => {
  it('shows any text as text, never as markup', () => {
    const hostile = '<script>alert("x")</script> & \'quotes\'';
    const { html, text } = renderEmail({
      heading: hostile,
      preview: hostile,
      paragraphs: [hostile],
      action: { label: hostile, url: 'https://x.test/?a=1&b="><img src=x>' },
      notes: [hostile],
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('a=1&amp;b=&quot;&gt;');
    // The plain version is not HTML, so it keeps the characters.
    expect(text).toContain(hostile);
  });

  it('works without a button or small print', () => {
    const { html, text } = renderEmail({ heading: 'H', preview: 'P', paragraphs: ['Body.'] });
    expect(html).not.toContain('<a ');
    expect(text).toBe('H\n\nBody.\n\nDevAPI Studio');
  });
});

describe('the two-step emails', () => {
  it('show the code in both versions and keep it out of the subject', () => {
    const message = twoStepCodeEmail('a@b.test', '482913', 10, 'sign_in');
    expect(message.text).toContain('482913');
    expect(message.html).toContain('482913');
    expect(message.subject).not.toContain('482913');
    expect(message.text).toContain('once, for 10 minutes');
  });

  it('have no links to follow, and load nothing', () => {
    for (const message of [
      twoStepCodeEmail('a@b.test', '482913', 10, 'enable'),
      twoStepChangedEmail('a@b.test', true),
      twoStepChangedEmail('a@b.test', false),
      backupCodeUsedEmail('a@b.test', 7),
    ]) {
      expect(message.html).not.toMatch(/href=|<img|<script|\ssrc=/i);
    }
  });
});
