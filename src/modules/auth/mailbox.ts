// Which inbox an email address delivers to, for the limit on accounts per inbox:
// one account with the plain address and one with a "+" address, and no more.

const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com'];

export type Mailbox = {
  /** The name before "@" without the "+…" part (and, for Gmail, without dots). */
  base: string;
  /** Domains that deliver to this same inbox. */
  domains: string[];
  /** Gmail ignores dots in the name, so "j.ohn" and "john" are one inbox. */
  ignoreDots: boolean;
  /** The address has a "+…" part. */
  alias: boolean;
  /** One value per inbox. */
  key: string;
};

/** Expects an address that is already validated and in lower case. */
export function mailboxOf(email: string): Mailbox {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const gmail = GMAIL_DOMAINS.includes(domain);
  const name = local.split('+')[0] as string;
  const base = gmail ? name.replaceAll('.', '') : name;
  return {
    base,
    domains: gmail ? GMAIL_DOMAINS : [domain],
    ignoreDots: gmail,
    alias: local.includes('+'),
    key: `${base}@${gmail ? 'gmail.com' : domain}`,
  };
}
