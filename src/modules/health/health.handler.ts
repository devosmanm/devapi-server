import type { RequestHandler } from 'express';
import { pingDatabase } from '../../infrastructure/database/prisma.js';

export const getLiveness: RequestHandler = (_req, res) => {
  res.status(200).json({ data: { status: 'ok' } });
};

/** Ready only when the database answers. Reveals no connection details either way. */
export const getReadiness: RequestHandler = async (_req, res) => {
  const ready = await pingDatabase();
  res.status(ready ? 200 : 503).json({ data: { status: ready ? 'ok' : 'unavailable' } });
};
