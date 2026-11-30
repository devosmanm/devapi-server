// Helpers for the HTTP client tests. Everything runs against servers on this machine: the tests
// never contact a real third-party host.
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { DestinationPolicy } from './destination-policy.js';
import { isPublicAddress } from './ip-policy.js';

export type TestServer = {
  host: string;
  port: number;
  /** Number of HTTP requests that reached this server. */
  requestCount: () => number;
  close: () => Promise<void>;
};

export async function startServer(
  handler: http.RequestListener,
  host = '127.0.0.1',
  tlsOptions?: https.ServerOptions,
): Promise<TestServer> {
  let requests = 0;
  const wrapped: http.RequestListener = (req, res) => {
    requests += 1;
    handler(req, res);
  };
  const server = tlsOptions ? https.createServer(tlsOptions, wrapped) : http.createServer(wrapped);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    host,
    port,
    requestCount: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Allows only the loopback address 127.0.0.1 (where the test servers live) plus genuinely public
 * addresses. Every other private or reserved address stays blocked, so tests can still prove
 * that redirects and DNS answers pointing elsewhere are refused.
 */
export const TEST_POLICY: DestinationPolicy = {
  isAddressAllowed: (address) => address === '127.0.0.1' || isPublicAddress(address),
  isPortAllowed: () => true, // test servers use random ports
};

export const TEST_LIMITS = {
  timeoutMs: 5_000,
  maxResponseBytes: 1024 * 1024,
  maxRedirects: 3,
} as const;
