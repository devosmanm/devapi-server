const TEXT_TYPE =
  /^(text\/|application\/(json|xml|javascript|x-javascript|ecmascript|x-www-form-urlencoded|yaml|x-yaml|graphql|ld\+json|problem\+json|problem\+xml)\b)|\+(json|xml|yaml)$/;
const BINARY_TYPE =
  /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|wasm|protobuf|x-protobuf)\b/;

function hasNullByte(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8000);
  for (let i = 0; i < end; i += 1) if (buffer[i] === 0) return true;
  return false;
}

function decoderFor(contentType: string): TextDecoder {
  const label = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType)?.[1];
  if (label) {
    try {
      return new TextDecoder(label, { fatal: false });
    } catch {
      // An unknown character set: fall back to UTF-8 rather than failing the whole response.
    }
  }
  return new TextDecoder('utf-8', { fatal: false });
}

/**
 * Turns the body bytes into something safe to show. Text is decoded; binary content (images,
 * archives, PDFs, anything with NUL bytes) is not sent to the browser as text. The body is only
 * ever returned as plain text data and must never be injected into a page as HTML.
 */
export function describeBody(
  body: Buffer,
  contentType: string | null,
): { text: string | null; isBinary: boolean } {
  if (body.length === 0) return { text: '', isBinary: false };

  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (TEXT_TYPE.test(type))
    return { text: decoderFor(contentType ?? '').decode(body), isBinary: false };
  if (BINARY_TYPE.test(type)) return { text: null, isBinary: true };

  // Unknown or missing type: treat as text unless it clearly is not.
  if (hasNullByte(body)) return { text: null, isBinary: true };
  return { text: decoderFor(contentType ?? '').decode(body), isBinary: false };
}
