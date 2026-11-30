/**
 * The limits are counted in memory inside each server process. To keep the whole deployment within
 * a limit when several processes run side by side, each process enforces its SHARE of it: the limit
 * divided by the number of processes, rounded down, but at least 1.
 *
 * Because every process enforces its share on its own, the total can never exceed the limit,
 * whichever process a request happens to reach. The cost is that a user who is always routed to
 * one process gets only that process's share (the limit divided by N), and rounding down can leave
 * a little of the limit unused. Safe in the cautious direction.
 *
 * Counters live in memory, so they also restart from zero when a process restarts.
 */
export function perInstanceShare(limit: number, instanceCount: number): number {
  return Math.max(1, Math.floor(limit / Math.max(1, instanceCount)));
}
