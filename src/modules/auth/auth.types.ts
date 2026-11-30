/** Safe API shape. Never includes the password hash. */
export type UserDto = {
  id: string;
  email: string;
  createdAt: string;
};

export type SessionIdentity = {
  userId: string;
  sessionId: string;
};

export type IssuedSession = {
  /** Raw token for the cookie. Not stored anywhere on the server. */
  token: string;
  expiresAt: Date;
};
