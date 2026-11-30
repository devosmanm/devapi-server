import type { RequestHandler } from 'express';
import { authenticateSessionToken, SESSION_COOKIE_NAME } from '../modules/auth/index.js';
import { AppError } from '../shared/errors/app-error.js';

/** Identity always comes from the server-side session, never from the request body or URL. */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE_NAME];
  const session = typeof token === 'string' ? await authenticateSessionToken(token) : null;
  if (!session) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
    return;
  }
  req.auth = { userId: session.userId, sessionId: session.sessionId };
  next();
};
