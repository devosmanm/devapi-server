import type { CookieOptions, Response } from 'express';
import { env } from '../../config/env.js';

export const SESSION_COOKIE_NAME = 'devapi_sid';

function baseOptions(): CookieOptions {
  return {
    httpOnly: true, // JavaScript in the page can never read the session token
    secure: env.NODE_ENV === 'production', // HTTPS only in production
    sameSite: 'lax',
    path: '/',
  };
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(SESSION_COOKIE_NAME, token, { ...baseOptions(), expires: expiresAt });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, baseOptions());
}
