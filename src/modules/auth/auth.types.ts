/** Safe API shape. Never includes the password hash. */
export type UserDto = {
  id: string;
  email: string;
  /** True once the address was confirmed with a link sent to it. */
  emailVerified: boolean;
  /** True while a code from the email is asked for after the password. */
  twoFactorEnabled: boolean;
  createdAt: string;
};

export type SessionIdentity = {
  userId: string;
  sessionId: string;
  /** Read from the database with the session. */
  emailVerified: boolean;
};

export type IssuedSession = {
  /** Raw token for the cookie. Not stored anywhere on the server. */
  token: string;
  expiresAt: Date;
};
