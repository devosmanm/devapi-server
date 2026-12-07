declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth. Derived from the server-side session, never from client input. */
      auth?: { userId: string; sessionId: string; emailVerified: boolean };
      /** Set by requireWorkspace after verifying the user is a member. */
      workspace?: { id: string };
    }
  }
}

export {};
