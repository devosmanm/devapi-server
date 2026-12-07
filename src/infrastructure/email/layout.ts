// One look for every email the app sends, in the app's colours.
//
// Mail programs are far more limited than browsers, so this uses tables and inline styles. There
// are no images, web fonts or tracking: nothing is loaded from anywhere when a message is opened.
// Every message also has a plain-text version with the same content.

export type EmailContent = {
  heading: string;
  /** The line a mail program shows next to the subject. */
  preview: string;
  paragraphs: string[];
  /** A code to type, shown large. */
  code?: string;
  /** The one thing to do, if any. Shown as a button, and written out in full below it. */
  action?: { label: string; url: string };
  /** Small print: how long a link lasts, what to do if this was not you. */
  notes?: string[];
};

// The same values as client/src/styles/index.css. Buttons use the darker brand shade, so that
// white text on them is easy to read.
const COLOR = {
  brand: '#6767f3',
  button: '#5252d9',
  wordmark: '#20204f',
  heading: '#202331',
  text: '#343849',
  muted: '#626879',
  line: '#e2e4eb',
  page: '#f7f8fc',
  card: '#ffffff',
};

const FONT = "Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function plainText({ heading, paragraphs, code, action, notes = [] }: EmailContent): string {
  return [
    heading,
    '',
    ...paragraphs,
    ...(code ? ['', code] : []),
    ...(action ? ['', `${action.label}:`, action.url] : []),
    ...(notes.length > 0 ? ['', ...notes] : []),
    '',
    'DevAPI Studio',
  ].join('\n');
}

function actionBlock({ label, url }: { label: string; url: string }): string {
  const href = escapeHtml(url);
  return `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 20px;">
  <tr>
    <td bgcolor="${COLOR.button}" style="border-radius:8px;">
      <a href="${href}" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(label)}</a>
    </td>
  </tr>
</table>
<p style="margin:0 0 4px;font-family:${FONT};font-size:13px;line-height:1.5;color:${COLOR.muted};">Button not working? Copy this address into your browser:</p>
<p style="margin:0;font-family:${FONT};font-size:13px;line-height:1.5;word-break:break-all;"><a href="${href}" style="color:${COLOR.button};">${href}</a></p>`;
}

function codeBlock(code: string): string {
  return `<p style="margin:20px 0;padding:16px;text-align:center;background-color:${COLOR.page};border:1px solid ${COLOR.line};border-radius:8px;font-family:Consolas,Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:8px;color:${COLOR.heading};">${escapeHtml(code)}</p>`;
}

function htmlPage(content: EmailContent): string {
  const { heading, preview, paragraphs, code, action, notes = [] } = content;
  const body = paragraphs
    .map(
      (text) =>
        `<p style="margin:0 0 12px;font-family:${FONT};font-size:15px;line-height:1.6;color:${COLOR.text};">${escapeHtml(text)}</p>`,
    )
    .join('\n');
  const small =
    notes.length === 0
      ? ''
      : `<div style="margin-top:24px;padding-top:18px;border-top:1px solid ${COLOR.line};">
${notes.map((text) => `<p style="margin:0 0 6px;font-family:${FONT};font-size:13px;line-height:1.5;color:${COLOR.muted};">${escapeHtml(text)}</p>`).join('\n')}
</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLOR.page};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;">${escapeHtml(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${COLOR.page}">
  <tr>
    <td align="center" style="padding:32px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
        <tr>
          <td style="padding:0 4px 18px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td width="32" height="32" align="center" valign="middle" bgcolor="${COLOR.brand}" style="border-radius:8px;font-family:Consolas,Menlo,monospace;font-size:15px;font-weight:700;color:#ffffff;">D</td>
                <td style="padding-left:10px;font-family:${FONT};font-size:17px;font-weight:600;color:${COLOR.wordmark};">DevAPI Studio</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td bgcolor="${COLOR.card}" style="border:1px solid ${COLOR.line};border-top:4px solid ${COLOR.brand};border-radius:12px;padding:32px 28px;">
<h1 style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:1.35;font-weight:600;color:${COLOR.heading};">${escapeHtml(heading)}</h1>
${body}
${code ? codeBlock(code) : ''}
${action ? actionBlock(action) : ''}
${small}
          </td>
        </tr>
        <tr>
          <td style="padding:18px 4px 0;font-family:${FONT};font-size:12px;line-height:1.5;color:${COLOR.muted};">This is an automatic message from DevAPI Studio, your workspace for testing and organising APIs.</td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export function renderEmail(content: EmailContent): { text: string; html: string } {
  return { text: plainText(content), html: htmlPage(content) };
}
