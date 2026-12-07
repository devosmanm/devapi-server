import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import { SESSION_COOKIE_NAME, setSessionCookie } from './auth.cookie.js';
import { passwordOnlySchema, twoStepCodeSchema, twoStepResendSchema } from './auth.schema.js';
import { startSession } from './auth.service.js';
import type { TwoStepService } from './two-step.service.js';

// The user comes from the verified session, never from the request.
function auth(req: Request) {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  return req.auth;
}

export function createTwoStepHandlers(twoStep: TwoStepService) {
  /** The second step of signing in: only here is a session given. */
  const signInWithCode: RequestHandler = async (req, res) => {
    const { challenge, code } = twoStepCodeSchema.parse(req.body);
    const { userId } = await twoStep.completeSignIn(challenge, code);
    const token: unknown = req.cookies?.[SESSION_COOKIE_NAME];
    const { user, session } = await startSession(
      userId,
      typeof token === 'string' ? token : undefined,
    );
    setSessionCookie(res, session.token, session.expiresAt);
    res.status(200).json({ data: { user } });
  };

  const resendCode: RequestHandler = async (req, res) => {
    await twoStep.resendSignInCode(twoStepResendSchema.parse(req.body).challenge);
    res.status(202).json({ data: null });
  };

  const status: RequestHandler = async (req, res) => {
    res.status(200).json({ data: await twoStep.status(auth(req).userId) });
  };

  const start: RequestHandler = async (req, res) => {
    const { password } = passwordOnlySchema.parse(req.body);
    res.status(200).json({ data: await twoStep.startEnabling(auth(req).userId, password) });
  };

  const enable: RequestHandler = async (req, res) => {
    const { challenge, code } = twoStepCodeSchema.parse(req.body);
    const { userId, sessionId } = auth(req);
    const data = await twoStep.finishEnabling({ userId, sessionId, challenge, code });
    res.status(200).set('Cache-Control', 'no-store').json({ data });
  };

  const disable: RequestHandler = async (req, res) => {
    const { password } = passwordOnlySchema.parse(req.body);
    await twoStep.disable(auth(req).userId, password);
    res.status(204).end();
  };

  const recoveryCodes: RequestHandler = async (req, res) => {
    const { password } = passwordOnlySchema.parse(req.body);
    const data = await twoStep.regenerateRecoveryCodes(auth(req).userId, password);
    res.status(200).set('Cache-Control', 'no-store').json({ data });
  };

  return { signInWithCode, resendCode, status, start, enable, disable, recoveryCodes };
}
