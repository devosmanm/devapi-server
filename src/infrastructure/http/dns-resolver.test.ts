import { describe, expect, it } from 'vitest';
import { createDnsResolver, type ResolverLike } from './dns-resolver.js';
import { isPublicAddress } from './ip-policy.js';

const fake = (v4: string[] | Error, v6: string[] | Error): ResolverLike => ({
  resolve4: async () => {
    if (v4 instanceof Error) throw v4;
    return v4;
  },
  resolve6: async () => {
    if (v6 instanceof Error) throw v6;
    return v6;
  },
});
const dnsError = (code: string) => Object.assign(new Error(code), { code });

describe('createDnsResolver', () => {
  it('returns IPv4 and IPv6 answers together, IPv4 first', async () => {
    const resolve = createDnsResolver(fake(['93.184.216.34'], ['2606:2800:220:1::1']));
    expect(await resolve('example.com')).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ]);
  });

  it('works for a host that has only one kind of record', async () => {
    expect(await createDnsResolver(fake(['1.2.3.4'], dnsError('ENODATA')))('a.test')).toEqual([
      { address: '1.2.3.4', family: 4 },
    ]);
    expect(await createDnsResolver(fake(dnsError('ENODATA'), ['2001:db8::1']))('a.test')).toEqual([
      { address: '2001:db8::1', family: 6 },
    ]);
  });

  it('removes duplicate answers', async () => {
    const resolve = createDnsResolver(fake(['1.2.3.4', '1.2.3.4', '5.6.7.8'], []));
    expect((await resolve('a.test')).map((a) => a.address)).toEqual(['1.2.3.4', '5.6.7.8']);
  });

  it.each([
    'ENODATA',
    'ENOTFOUND',
    'ETIMEOUT',
    'ESERVFAIL',
    'ECONNREFUSED',
    'EREFUSED',
    'ECANCELLED',
  ])(
    'reports a failure (%s) as one plain "not found" code, revealing nothing else',
    async (code) => {
      const resolve = createDnsResolver(fake(dnsError(code), dnsError(code)));
      await expect(resolve('a.test')).rejects.toMatchObject({ code: 'ENOTFOUND' });
      // The original failure code must not leak through (unless it already was ENOTFOUND).
      if (code !== 'ENOTFOUND') {
        await expect(resolve('a.test')).rejects.not.toMatchObject({ code });
      }
    },
  );

  it('reports an empty answer as not found', async () => {
    await expect(createDnsResolver(fake([], []))('a.test')).rejects.toMatchObject({
      code: 'ENOTFOUND',
    });
  });

  it('whatever the real resolver says about "localhost", every answer is refused by the address policy', async () => {
    // Platforms differ on whether the hosts file is consulted: it may find nothing or return the
    // loopback addresses. Both are safe, because no loopback address is ever allowed.
    const answers = await createDnsResolver()('localhost').catch(() => []);
    for (const answer of answers) {
      expect(isPublicAddress(answer.address), answer.address).toBe(false);
    }
  });
});
