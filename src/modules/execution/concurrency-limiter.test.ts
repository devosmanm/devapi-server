import { describe, expect, it } from 'vitest';
import { createConcurrencyLimiter } from './concurrency-limiter.js';

describe('createConcurrencyLimiter', () => {
  it('allows up to the per-user limit and then refuses', () => {
    const limiter = createConcurrencyLimiter({ perUser: 2, global: 10 });
    expect(limiter.acquire('a')).toBeTypeOf('function');
    expect(limiter.acquire('a')).toBeTypeOf('function');
    expect(limiter.acquire('a')).toBeNull();
    expect(limiter.activeFor('a')).toBe(2);
  });

  it("does not let one user use up another user's share", () => {
    const limiter = createConcurrencyLimiter({ perUser: 1, global: 10 });
    expect(limiter.acquire('a')).not.toBeNull();
    expect(limiter.acquire('a')).toBeNull();
    expect(limiter.acquire('b')).not.toBeNull();
  });

  it('enforces the server-wide limit across users', () => {
    const limiter = createConcurrencyLimiter({ perUser: 5, global: 3 });
    limiter.acquire('a');
    limiter.acquire('b');
    limiter.acquire('c');
    expect(limiter.acquire('d')).toBeNull();
    expect(limiter.activeTotal()).toBe(3);
  });

  it('frees a slot when released, and releasing twice frees only one', () => {
    const limiter = createConcurrencyLimiter({ perUser: 1, global: 10 });
    const release = limiter.acquire('a') as () => void;
    expect(limiter.acquire('a')).toBeNull();

    release();
    release(); // a second call must not free someone else's slot
    expect(limiter.activeFor('a')).toBe(0);
    expect(limiter.activeTotal()).toBe(0);

    expect(limiter.acquire('a')).not.toBeNull();
    expect(limiter.acquire('a')).toBeNull();
  });
});
