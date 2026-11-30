import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

/** Always generated server-side so clients cannot inject values into logs. */
export const requestId: RequestHandler = (req, res, next) => {
  req.id = randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
};
