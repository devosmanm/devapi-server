/**
 * Caps how many outbound requests run at once, per user and across the whole server, so one
 * user (or one bug) cannot exhaust sockets and memory. In-memory: correct for a single server
 * process. With several instances the counters would need a shared store.
 */
export type ConcurrencyLimiter = {
  /** Returns a release function, or null when a limit is reached. Release is safe to call twice. */
  acquire: (userId: string) => (() => void) | null;
  activeFor: (userId: string) => number;
  activeTotal: () => number;
};

export function createConcurrencyLimiter(limits: {
  perUser: number;
  global: number;
}): ConcurrencyLimiter {
  const perUser = new Map<string, number>();
  let total = 0;

  return {
    acquire(userId) {
      const current = perUser.get(userId) ?? 0;
      if (current >= limits.perUser || total >= limits.global) return null;

      perUser.set(userId, current + 1);
      total += 1;

      let released = false;
      return () => {
        if (released) return;
        released = true;
        total -= 1;
        const remaining = (perUser.get(userId) ?? 1) - 1;
        if (remaining <= 0) perUser.delete(userId);
        else perUser.set(userId, remaining);
      };
    },
    activeFor: (userId) => perUser.get(userId) ?? 0,
    activeTotal: () => total,
  };
}
