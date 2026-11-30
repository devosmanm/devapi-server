import dns from 'node:dns';

export type ResolveFn = (hostname: string) => Promise<{ address: string; family: 4 | 6 }[]>;

/** The two lookups the resolver needs. Node's dns.promises.Resolver provides them. */
export type ResolverLike = {
  resolve4: (hostname: string) => Promise<string[]>;
  resolve6: (hostname: string) => Promise<string[]>;
};

function notFound(): NodeJS.ErrnoException {
  // One code for every kind of DNS failure, so callers report a plain "host name not found"
  // and learn nothing about the resolver or the network.
  return Object.assign(new Error('DNS lookup failed'), {
    code: 'ENOTFOUND',
  }) as NodeJS.ErrnoException;
}

/**
 * Looks up A and AAAA records with Node's built-in c-ares resolver, NOT the operating system's
 * getaddrinfo. getaddrinfo runs on libuv's small shared thread pool (4 threads), which also serves
 * password hashing and file access: a handful of slow DNS answers could freeze the whole server.
 * c-ares does its work without that pool and has explicit timeouts.
 *
 * Whether the system "hosts" file is consulted depends on the platform (on the Windows machine
 * this was developed on, "localhost" does resolve). That does not matter for safety: names such
 * as "localhost" are refused before any lookup, and every answer, wherever it came from, goes
 * through the address policy before a connection is made.
 */
export function createDnsResolver(
  resolver: ResolverLike = new dns.promises.Resolver({ timeout: 3000, tries: 2 }),
): ResolveFn {
  return async (hostname) => {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);

    const answers: { address: string; family: 4 | 6 }[] = [];
    const seen = new Set<string>();
    const add = (addresses: string[], family: 4 | 6) => {
      for (const address of addresses) {
        if (!seen.has(address)) {
          seen.add(address);
          answers.push({ address, family });
        }
      }
    };
    if (v4.status === 'fulfilled') add(v4.value, 4);
    if (v6.status === 'fulfilled') add(v6.value, 6);

    // A host with only IPv4 (or only IPv6) records is normal; no records at all is not.
    if (answers.length === 0) throw notFound();
    return answers;
  };
}
