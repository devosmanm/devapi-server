import { describe, expect, it } from 'vitest';
import { perInstanceShare } from './instance-share.js';

describe('perInstanceShare', () => {
  it('gives the whole limit to a single process', () => {
    expect(perInstanceShare(60, 1)).toBe(60);
    expect(perInstanceShare(5, 1)).toBe(5);
  });

  it('splits the limit between processes, rounding down', () => {
    expect(perInstanceShare(60, 3)).toBe(20);
    expect(perInstanceShare(50, 4)).toBe(12);
    expect(perInstanceShare(5, 2)).toBe(2);
  });

  it('never gives a process less than 1, so nobody is locked out', () => {
    expect(perInstanceShare(5, 10)).toBe(1);
    expect(perInstanceShare(1, 100)).toBe(1);
  });

  it('keeps the whole deployment within the limit, for every combination', () => {
    for (let limit = 1; limit <= 100; limit += 1) {
      for (let instances = 1; instances <= limit; instances += 1) {
        // With at least as many allowed requests as processes, the total never goes over.
        expect(
          perInstanceShare(limit, instances) * instances,
          `${limit}/${instances}`,
        ).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('treats a nonsensical process count as one process', () => {
    expect(perInstanceShare(60, 0)).toBe(60);
    expect(perInstanceShare(60, -3)).toBe(60);
  });
});
