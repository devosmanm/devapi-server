import { z } from 'zod';

// Pages are read by position (time, then id), not by offset, so entries added or removed between
// two requests never cause repeats or gaps. The cursor is opaque to clients.
export type Cursor = { createdAt: Date; id: string };

const idSchema = z.uuid();

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt.toISOString()}|${cursor.id}`, 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(value: string): Cursor | null {
  const text = Buffer.from(value, 'base64url').toString('utf8');
  const [time, id, ...rest] = text.split('|');
  if (time === undefined || id === undefined || rest.length > 0) return null;
  const createdAt = new Date(time);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== time) return null;
  if (!idSchema.safeParse(id).success) return null;
  return { createdAt, id };
}
