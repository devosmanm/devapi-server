import type { RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { clearSessionCookie, SESSION_COOKIE_NAME, setSessionCookie } from './auth.cookie.js';
import { changePasswordSchema, loginSchema, registerSchema } from './auth.schema.js';
import {
  changePassword,
  getCurrentUser,
  loginUser,
  logoutSession,
  registerUser,
} from './auth.service.js';

/** The session cookie the browser sent, if any. Used to end the old session on sign-in. */
function presentedToken(req: Parameters<RequestHandler>[0]): string | undefined {
  const token: unknown = req.cookies?.[SESSION_COOKIE_NAME];
  return typeof token === 'string' ? token : undefined;
}

export const register: RequestHandler = async (req, res) => {
  const input = registerSchema.parse(req.body);
  const { user, session } = await registerUser(input, presentedToken(req));
  setSessionCookie(res, session.token, session.expiresAt);
  res.status(201).json({ data: { user } });
};

export const login: RequestHandler = async (req, res) => {
  const input = loginSchema.parse(req.body);
  const { user, session } = await loginUser(input, presentedToken(req));
  setSessionCookie(res, session.token, session.expiresAt);
  res.status(200).json({ data: { user } });
};

export const logout: RequestHandler = async (req, res) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof token === 'string') await logoutSession(token);
  clearSessionCookie(res);
  res.status(204).end();
};

export const putPassword: RequestHandler = async (req, res) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  const input = changePasswordSchema.parse(req.body);
  await changePassword(req.auth.userId, req.auth.sessionId, input);
  res.status(204).end();
};

export const me: RequestHandler = async (req, res) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  res.status(200).json({ data: await getCurrentUser(req.auth.userId) });
};
