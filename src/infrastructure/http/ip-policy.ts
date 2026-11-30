import { isIPv4, isIPv6 } from 'node:net';

// The single authoritative rule for "may the server connect to this IP address?".
// It is an allow policy: only publicly routable unicast addresses pass. Everything else
// (loopback, private networks, link-local, cloud metadata, multicast, reserved, documentation
// ranges, tunnelling forms that hide a private IPv4) is refused. Unparseable input is refused.

// ---- IPv4 ----------------------------------------------------------------------------------

function parseIPv4(address: string): number | null {
  if (!isIPv4(address)) return null; // Node's check rejects leading zeros and short forms
  const parts = address.split('.').map(Number);
  return parts.reduce((total, part) => total * 256 + part, 0);
}

// [network, prefix length]. Source: IANA special-purpose registry, plus one cloud address.
const BLOCKED_IPV4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT (also Alibaba Cloud metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (AWS, Azure, GCP and Oracle metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // deprecated 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including the broadcast address
  ['168.63.129.16', 32], // Azure platform (wire server) address, publicly routable but internal
];

const BLOCKED_IPV4_NUMERIC = BLOCKED_IPV4.map(([network, bits]) => {
  const base = parseIPv4(network) as number;
  const size = 2 ** (32 - bits);
  return { start: base, end: base + size - 1 };
});

function isPublicIPv4Number(value: number): boolean {
  return !BLOCKED_IPV4_NUMERIC.some((range) => value >= range.start && value <= range.end);
}

// ---- IPv6 ----------------------------------------------------------------------------------

/** Parses an IPv6 address into a 128-bit number. Returns null for anything unusual. */
function parseIPv6(address: string): bigint | null {
  // net.isIPv6 accepts a zone suffix ("fe80::1%eth0"). A zone has no place in a destination.
  if (address.includes('%') || !isIPv6(address)) return null;

  let text = address;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<string>(missing).fill('0'), ...rest];
  }

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

const v6 = (address: string): bigint => parseIPv6(address) as bigint;
const inV6Range = (value: bigint, network: bigint, bits: number): boolean =>
  value >> BigInt(128 - bits) === network >> BigInt(128 - bits);

const V6_GLOBAL_UNICAST = v6('2000::'); // 2000::/3
const V6_IPV4_MAPPED = v6('::ffff:0:0'); // ::ffff:0:0/96
const V6_NAT64 = v6('64:ff9b::'); // 64:ff9b::/96 (embeds an IPv4 address)

// Inside 2000::/3 these are still not for the public internet.
const BLOCKED_IPV6_IN_GLOBAL: readonly (readonly [bigint, number])[] = [
  [v6('2001::'), 23], // IETF protocol assignments, Teredo, benchmarking, ORCHID
  [v6('2001:db8::'), 32], // documentation
  [v6('2002::'), 16], // 6to4: embeds an IPv4 address that could be private
  [v6('2620:4f:8000::'), 48], // AS112
  [v6('3fff::'), 20], // documentation
];

function isPublicIPv6Number(value: bigint): boolean {
  // IPv4 hidden inside an IPv6 address: judge the embedded IPv4 address instead.
  if (inV6Range(value, V6_IPV4_MAPPED, 96) || inV6Range(value, V6_NAT64, 96)) {
    return isPublicIPv4Number(Number(value & 0xffffffffn));
  }
  if (!inV6Range(value, V6_GLOBAL_UNICAST, 3)) return false;
  return !BLOCKED_IPV6_IN_GLOBAL.some(([network, bits]) => inV6Range(value, network, bits));
}

// ---- Public API ----------------------------------------------------------------------------

/** True only for a publicly routable unicast IPv4 or IPv6 address. */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4 !== null) return isPublicIPv4Number(v4);
  const v6Value = parseIPv6(address);
  if (v6Value !== null) return isPublicIPv6Number(v6Value);
  return false;
}
