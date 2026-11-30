import { describe, expect, it } from 'vitest';
import { isPublicAddress } from './ip-policy.js';

describe('isPublicAddress: addresses that must be allowed', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.15.255.255', // just below 172.16.0.0/12
    '172.32.0.1', // just above it
    '100.63.255.255', // just below 100.64.0.0/10
    '100.128.0.1', // just above it
    '169.253.255.255', // just below link-local
    '192.169.0.1', // not 192.168.x.x
    '223.255.255.255', // last address before multicast
    '2606:4700:4700::1111',
    '2001:4860:4860::8888', // Google DNS: in 2001::/16 but outside the blocked 2001::/23
    '2a00:1450:4001:81b::200e',
    '::ffff:8.8.8.8', // IPv4-mapped form of a public address
    '64:ff9b::808:808', // NAT64 form of 8.8.8.8
  ])('allows %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe('isPublicAddress: IPv4 addresses that must be blocked', () => {
  it.each([
    ['0.0.0.0', 'this network'],
    ['0.1.2.3', 'this network'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['100.100.100.200', 'Alibaba metadata'],
    ['100.127.255.255', 'carrier-grade NAT'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.0.1', 'link-local'],
    ['169.254.169.254', 'cloud metadata'],
    ['172.16.0.0', 'private'],
    ['172.31.255.255', 'private'],
    ['192.0.0.1', 'IETF assignments'],
    ['192.0.2.1', 'documentation'],
    ['192.168.0.1', 'private'],
    ['192.168.255.255', 'private'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.7', 'documentation'],
    ['203.0.113.9', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['168.63.129.16', 'Azure platform address'],
  ])('blocks %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('isPublicAddress: IPv6 addresses that must be blocked', () => {
  it.each([
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback, long form'],
    ['fe80::1', 'link-local'],
    ['febf::1', 'link-local'],
    ['fc00::1', 'unique local'],
    ['fd00:ec2::254', 'AWS IPv6 metadata'],
    ['fec0::1', 'site-local'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'documentation'],
    ['2001::1', 'Teredo'],
    ['2001:2::1', 'benchmarking'],
    ['2002:c0a8:101::1', '6to4 embedding 192.168.1.1'],
    ['2002:808:808::1', '6to4 (blocked entirely)'],
    ['3fff::1', 'documentation'],
    ['100::1', 'discard prefix'],
    ['::127.0.0.1', 'IPv4-compatible loopback'],
    ['::8.8.8.8', 'IPv4-compatible (deprecated) form'],
  ])('blocks %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('isPublicAddress: private IPv4 hidden inside IPv6', () => {
  it.each([
    ['::ffff:127.0.0.1', 'mapped loopback'],
    ['::ffff:7f00:1', 'mapped loopback, hex form'],
    ['::ffff:10.0.0.1', 'mapped private'],
    ['::ffff:a00:1', 'mapped private, hex form'],
    ['::ffff:169.254.169.254', 'mapped metadata'],
    ['::ffff:a9fe:a9fe', 'mapped metadata, hex form'],
    ['0:0:0:0:0:ffff:192.168.1.1', 'mapped private, long form'],
    ['64:ff9b::7f00:1', 'NAT64 loopback'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 metadata'],
    ['64:ff9b::192.168.0.1', 'NAT64 private, dotted form'],
  ])('blocks %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe('isPublicAddress: input that is not a clean IP address', () => {
  it.each([
    '',
    ' ',
    'localhost',
    'example.com',
    '8.8.8',
    '8.8.8.8.8',
    '256.1.1.1',
    '08.8.8.8', // leading zero: some parsers read it as octal, so refuse it
    '010.0.0.1',
    '1.1.1.1 ',
    ' 8.8.8.8',
    '8.8.8.8\n',
    '8.8.8.8\r\n',
    '8.8.8.8\u0000',
    '8.8.8.8\u0000.example.com',
    '\u00008.8.8.8',
    '８.８.８.８', // fullwidth digits
    '٨.٨.٨.٨', // Arabic-Indic digits
    '8.8.8.８',
    '8．8．8．8', // fullwidth full stops
    '::ffff:8.8.8.8\n',
    '2606:4700:4700::1111\n',
    '::1\u0000',
    '::ffff:127.0.0.1%eth0',
    '8.8.8.8/32',
    '2130706433', // decimal form of 127.0.0.1
    '0x7f000001', // hex form of 127.0.0.1
    '[::1]',
    'fe80::1%eth0', // zone identifier
    '2606:4700:4700::1111%eth0',
    '1:2:3:4:5:6:7:8:9',
    ':::',
    '2001:db8:::1',
    'gggg::1',
    '12345::1',
  ])('refuses %j', (value) => {
    expect(isPublicAddress(value)).toBe(false);
  });
});

describe('isPublicAddress: boundaries of the IPv4 ranges', () => {
  it('blocks the first and last address of each private block, allows the neighbours', () => {
    const edges: [string, boolean][] = [
      ['9.255.255.255', true],
      ['10.0.0.0', false],
      ['10.255.255.255', false],
      ['11.0.0.0', true],
      ['172.15.255.255', true],
      ['172.16.0.0', false],
      ['172.31.255.255', false],
      ['172.32.0.0', true],
      ['192.167.255.255', true],
      ['192.168.0.0', false],
      ['192.168.255.255', false],
      ['192.169.0.0', true],
      ['126.255.255.255', true],
      ['127.0.0.0', false],
      ['128.0.0.0', true],
    ];
    for (const [address, expected] of edges) {
      expect(isPublicAddress(address), address).toBe(expected);
    }
  });
});
