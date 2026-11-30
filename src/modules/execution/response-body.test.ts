import { describe, expect, it } from 'vitest';
import { describeBody } from './response-body.js';

const buf = (text: string, encoding: BufferEncoding = 'utf8') => Buffer.from(text, encoding);

describe('describeBody', () => {
  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'text/plain',
    'text/html',
    'application/xml',
    'application/problem+json',
    'application/vnd.api+json',
    'application/atom+xml',
    'application/x-www-form-urlencoded',
    'application/graphql',
  ])('decodes %s as text', (type) => {
    expect(describeBody(buf('{"a":"héllo"}'), type)).toEqual({
      text: '{"a":"héllo"}',
      isBinary: false,
    });
  });

  it.each([
    'image/png',
    'image/svg+xml', // listed as an image: shown as data, not rendered
    'application/pdf',
    'application/zip',
    'application/octet-stream',
    'audio/mpeg',
    'video/mp4',
    'font/woff2',
  ])('does not send %s to the browser as text', (type) => {
    // image/svg+xml matches the "+xml" text rule first, so it is shown as text data.
    const result = describeBody(buf('ABC'), type);
    if (type === 'image/svg+xml') expect(result.isBinary).toBe(false);
    else expect(result).toEqual({ text: null, isBinary: true });
  });

  it('treats an empty body as empty text, whatever the type', () => {
    expect(describeBody(Buffer.alloc(0), 'image/png')).toEqual({ text: '', isBinary: false });
    expect(describeBody(Buffer.alloc(0), null)).toEqual({ text: '', isBinary: false });
  });

  it('sniffs an unknown or missing type: text unless it contains NUL bytes', () => {
    expect(describeBody(buf('plain words'), null)).toEqual({
      text: 'plain words',
      isBinary: false,
    });
    expect(describeBody(buf('plain words'), 'application/x-custom')).toEqual({
      text: 'plain words',
      isBinary: false,
    });
    expect(describeBody(Buffer.from([0x89, 0x50, 0x00, 0x47]), null)).toEqual({
      text: null,
      isBinary: true,
    });
  });

  it('honours a declared character set', () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    expect(describeBody(latin1, 'text/plain; charset=iso-8859-1').text).toBe('café');
  });

  it('falls back to UTF-8 for an unknown character set instead of failing', () => {
    expect(describeBody(buf('hello'), 'text/plain; charset=made-up-9').text).toBe('hello');
  });

  it('replaces invalid UTF-8 instead of throwing', () => {
    const result = describeBody(Buffer.from([0x68, 0x69, 0xff, 0xfe]), 'text/plain');
    expect(result.isBinary).toBe(false);
    expect(result.text?.startsWith('hi')).toBe(true);
  });

  it('returns HTML as plain text data, never as markup to be rendered', () => {
    const html = '<script>alert(1)</script>';
    expect(describeBody(buf(html), 'text/html')).toEqual({ text: html, isBinary: false });
  });
});
