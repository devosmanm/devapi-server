import { describe, expect, it } from 'vitest';
import { serializeRequest, serializeResponse } from './http-serializers.js';

describe('access log serializers', () => {
  it('keeps only id, method and path, however much more the request object holds', () => {
    const rawRequest = {
      id: 'req-1',
      method: 'POST',
      url: '/api/v1/workspaces/w/executions?api_key=SECRET-QUERY#frag',
      headers: { authorization: 'Bearer SECRET-TOKEN', cookie: 'sid=SECRET-COOKIE' },
      body: { request: { urlTemplate: 'https://x.test/?token=SECRET-BODY' } },
      remoteAddress: '203.0.113.7',
      socket: { remoteAddress: '203.0.113.7' },
    };
    const logged = JSON.stringify(serializeRequest(rawRequest));

    expect(JSON.parse(logged)).toEqual({
      id: 'req-1',
      method: 'POST',
      path: '/api/v1/workspaces/w/executions',
    });
    for (const secret of [
      'SECRET-QUERY',
      'SECRET-TOKEN',
      'SECRET-COOKIE',
      'SECRET-BODY',
      '203.0.113.7',
    ]) {
      expect(logged, secret).not.toContain(secret);
    }
  });

  it('keeps only the status code of a response, never its headers', () => {
    const rawResponse = {
      statusCode: 201,
      headers: { 'set-cookie': 'sid=SECRET-COOKIE' },
      getHeaders: () => ({ 'set-cookie': 'sid=SECRET-COOKIE' }),
    };
    const logged = JSON.stringify(serializeResponse(rawResponse));
    expect(JSON.parse(logged)).toEqual({ statusCode: 201 });
    expect(logged).not.toContain('SECRET-COOKIE');
  });
});
