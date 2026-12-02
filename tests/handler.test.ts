import type https from 'node:https';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { createHandler, validateSearchParams } from '../src/handler.js';
import { SlidingWindowRateLimiter } from '../src/rateLimiter.js';
import type { AppConfig, TmviewApiResponse } from '../src/types.js';
import { UpstreamError } from '../src/types.js';
import nikeSample from './fixtures/tmview-nike-sample.json' with { type: 'json' };

const testConfig: AppConfig = {
  proxyUrls: ['http://user:pass@proxy.example:8000'],
  proxyMode: 'list',
  proxySelection: 'round-robin',
  sessionPriming: true,
  tmviewTimeoutMs: 8000,
  ipEchoTimeoutMs: 4000,
  requestDeadlineMs: 24000,
  minDelayMs: 400,
  retryBackoffMs: 500,
  wafRetryDelayMs: 2500,
  tmviewUserAgent: 'Mozilla/5.0 Test',
  tmviewPageSize: '30',
  tmviewNewPageSubsequent: false,
  rateLimitMaxRequests: 5,
  rateLimitWindowMs: 60000,
  ipEchoUrl: 'https://api.ipify.org?format=json',
};

function makeEvent(
  method: string,
  path: string,
  queryStringParameters?: Record<string, string | undefined>,
): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: {},
    queryStringParameters,
    requestContext: {
      accountId: '123456789012',
      apiId: 'api123',
      domainName: 'example.execute-api.us-east-1.amazonaws.com',
      domainPrefix: 'example',
      http: {
        method,
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'test',
      },
      requestId: 'req-1',
      routeKey: `${method} ${path}`,
      stage: '$default',
      time: '02/Dec/2026:10:00:00 +0000',
      timeEpoch: 1796205600000,
    },
    isBase64Encoded: false,
  };
}

describe('validateSearchParams', () => {
  it('trims q, defaults page to 1, and rejects invalid q or page', () => {
    expect(validateSearchParams({ q: '  nike  ' })).toEqual({ query: 'nike', page: 1 });
    expect(validateSearchParams({ q: 'nike', page: '1000' })).toEqual({ query: 'nike', page: 1000 });

    expect(() => validateSearchParams(undefined)).toThrow();
    expect(() => validateSearchParams({ q: '   ' })).toThrow();
    expect(() => validateSearchParams({ q: 'a'.repeat(101) })).toThrow();
    expect(() => validateSearchParams({ q: 'nike', page: '0' })).toThrow();
    expect(() => validateSearchParams({ q: 'nike', page: '1001' })).toThrow();
    expect(() => validateSearchParams({ q: 'nike', page: '1.5' })).toThrow();
    expect(() => validateSearchParams({ q: 'nike', page: 'abc' })).toThrow();
  });
});

describe('Lambda handler', () => {
  it('GET /health calls ONLY IP echo through the proxy and never TMview', async () => {
    const closeSpy = vi.fn(async () => undefined);
    const searchSpy = vi.fn();
    const ipSpy = vi.fn(async () => '198.51.100.25');

    const handler = createHandler({
      loadConfigFn: async () => testConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@proxy.example:8000',
        agent: {} as https.Agent,
        close: closeSpy,
      }),
      searchTmviewFn: searchSpy,
      fetchEgressIpFn: ipSpy,
    });

    const res = await handler(makeEvent('GET', '/health'));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body!)).toEqual({
      status: 'ok',
      egress_ip: '198.51.100.25',
    });
    expect(ipSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('GET /search uses ONE proxy session for TMview + IP echo and returns exact response shape', async () => {
    const closeSpy = vi.fn(async () => undefined);
    const sharedAgent = { id: 'single-proxy' } as unknown as https.Agent;

    const searchSpy = vi.fn(async () => nikeSample as TmviewApiResponse);
    const ipSpy = vi.fn(async () => '203.0.113.99');

    const handler = createHandler({
      loadConfigFn: async () => testConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@proxy.example:8000',
        agent: sharedAgent,
        close: closeSpy,
      }),
      searchTmviewFn: searchSpy,
      fetchEgressIpFn: ipSpy,
      nowFn: () => new Date('2026-12-02T10:00:00.000Z'),
    });

    const res = await handler(makeEvent('GET', '/search', { q: ' nike ', page: '1' }));
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.body!);
    expect(Object.keys(body)).toEqual([
      'query',
      'page',
      'total_results',
      'count',
      'results',
      'egress_ip',
      'fetched_live_at',
    ]);
    expect(body.query).toBe('nike');
    expect(body.page).toBe(1);
    expect(body.total_results).toBe(15989);
    expect(body.count).toBe(30);
    expect(body.results).toHaveLength(30);
    expect(Object.keys(body.results[0])).toEqual([
      'name',
      'office',
      'status',
      'application_number',
      'nice_classes',
      'applicant',
      'application_date',
      'st13',
      'source_url',
    ]);
    expect(body.egress_ip).toBe('203.0.113.99');
    expect(body.fetched_live_at).toBe('2026-12-02T10:00:00.000Z');

    expect(searchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'nike', page: 1, agent: sharedAgent }),
    );
    expect(ipSpy).toHaveBeenCalledWith(sharedAgent, testConfig, undefined, 4000);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('returns 400 JSON error on invalid query params without calling upstream', async () => {
    const searchSpy = vi.fn();
    const handler = createHandler({
      loadConfigFn: async () => testConfig,
      searchTmviewFn: searchSpy,
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike', page: '1001' }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body!).error).toBe('validation_error');
    expect(searchSpy).not.toHaveBeenCalled();
  });

  it('returns 502 with egress_ip, egress_ips_tried, support_id, and body_snippet when single-proxy TMview returns 403', async () => {
    const closeSpy = vi.fn(async () => undefined);
    const handler = createHandler({
      loadConfigFn: async () => testConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@proxy.example:8000',
        agent: {} as https.Agent,
        close: closeSpy,
      }),
      searchTmviewFn: async () => {
        throw new UpstreamError(
          'Upstream TMview search was blocked by WAF/origin (HTTP 403) (support ID 998877).',
          {
            upstreamStatus: 403,
            supportId: '998877',
            bodySnippet: '<html>Request Rejected support ID is: <998877></html>',
          },
        );
      },
      fetchEgressIpFn: async () => '203.0.113.55',
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body!)).toEqual({
      error: 'upstream_error',
      message: 'Upstream TMview search was blocked by WAF/origin (HTTP 403) (support ID 998877).',
      upstream_status: 403,
      egress_ip: '203.0.113.55',
      egress_ips_tried: ['203.0.113.55'],
      attempts: [
        {
          attempt: 1,
          proxy_index: 0,
          egress_ip: '203.0.113.55',
          status: 403,
          reason: 'Upstream TMview search was blocked by WAF/origin (HTTP 403) (support ID 998877).',
          support_id: '998877',
        },
      ],
      support_id: '998877',
      body_snippet: '<html>Request Rejected support ID is: <998877></html>',
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('retries exactly once with a DIFFERENT proxy after wafRetryDelayMs on F5 403 and succeeds', async () => {
    const multiProxyConfig: AppConfig = {
      ...testConfig,
      proxyUrls: ['http://u1:p1@p1.example:8000', 'http://u2:p2@p2.example:8000'],
      proxyMode: 'list',
      wafRetryDelayMs: 2500,
    };
    const agent0 = { id: 'p0' } as unknown as https.Agent;
    const agent1 = { id: 'p1' } as unknown as https.Agent;
    const sleepCalls: number[] = [];
    const excludeIndices: Array<number | undefined> = [];

    const handler = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: (_cfg, opts) => {
        excludeIndices.push(opts?.excludeIndex);
        const idx = opts?.excludeIndex === 0 ? 1 : 0;
        return {
          proxyIndex: idx,
          redactedUrl: `http://***:***@p${idx + 1}.example:8000`,
          agent: idx === 0 ? agent0 : agent1,
          close: async () => undefined,
        };
      },
      fetchEgressIpFn: async (agent) => (agent === agent0 ? '198.51.100.1' : '198.51.100.2'),
      searchTmviewFn: async ({ agent }) => {
        if (agent === agent0) {
          throw new UpstreamError(
            'Upstream TMview WAF rejected the request (support ID 111222).',
            {
              upstreamStatus: 403,
              supportId: '111222',
              bodySnippet: '<html>Request Rejected support ID is: <111222></html>',
            },
          );
        }
        return nikeSample as TmviewApiResponse;
      },
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      nowFn: () => new Date('2026-12-02T10:00:00.000Z'),
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body!);
    expect(body.egress_ip).toBe('198.51.100.2');
    expect(body.total_results).toBe(15989);
    expect(excludeIndices).toEqual([undefined, 0]);
    expect(sleepCalls).toEqual([2500]);
  });

  it('returns 502 with both egress_ips_tried when F5 403 retry also fails, and NEVER retries 429', async () => {
    const multiProxyConfig: AppConfig = {
      ...testConfig,
      proxyUrls: ['http://u1:p1@p1.example:8000', 'http://u2:p2@p2.example:8000'],
      proxyMode: 'list',
      wafRetryDelayMs: 2500,
    };
    const agent0 = { id: 'p0' } as unknown as https.Agent;
    const agent1 = { id: 'p1' } as unknown as https.Agent;

    const handler403 = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: (_cfg, opts) => {
        const idx = opts?.excludeIndex === 0 ? 1 : 0;
        return {
          proxyIndex: idx,
          redactedUrl: `http://***:***@p${idx + 1}.example:8000`,
          agent: idx === 0 ? agent0 : agent1,
          close: async () => undefined,
        };
      },
      fetchEgressIpFn: async (agent) => (agent === agent0 ? '198.51.100.1' : '198.51.100.2'),
      searchTmviewFn: async ({ agent }) => {
        const sid = agent === agent0 ? '111' : '222';
        throw new UpstreamError(`Upstream TMview search was blocked (HTTP 403) (support ID ${sid}).`, {
          upstreamStatus: 403,
          supportId: sid,
          bodySnippet: `<html>Request Rejected ${sid}</html>`,
        });
      },
      sleepFn: async () => undefined,
    });

    const res403 = await handler403(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res403.statusCode).toBe(502);
    expect(JSON.parse(res403.body!)).toMatchObject({
      error: 'upstream_error',
      upstream_status: 403,
      egress_ip: '198.51.100.2',
      egress_ips_tried: ['198.51.100.1', '198.51.100.2'],
      support_id: '222',
    });

    const search429Spy = vi.fn(async () => {
      throw new UpstreamError('Upstream TMview search rate-limited our proxy IP (HTTP 429).', 429);
    });
    const sleep429Spy = vi.fn(async () => undefined);
    const handler429 = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@p1.example:8000',
        agent: agent0,
        close: async () => undefined,
      }),
      fetchEgressIpFn: async () => '198.51.100.1',
      searchTmviewFn: search429Spy,
      sleepFn: sleep429Spy,
    });

    const res429 = await handler429(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res429.statusCode).toBe(502);
    expect(search429Spy).toHaveBeenCalledTimes(1);
    expect(sleep429Spy).not.toHaveBeenCalled();
  });

  it('retries ONCE through a different proxy when first proxy hangs/times out and succeeds on second proxy', async () => {
    const multiProxyConfig: AppConfig = {
      ...testConfig,
      proxyUrls: ['http://u1:p1@dead.example:8000', 'http://u2:p2@healthy.example:8000'],
      proxyMode: 'list',
      wafRetryDelayMs: 2500,
    };
    const deadAgent = { id: 'dead' } as unknown as https.Agent;
    const healthyAgent = { id: 'healthy' } as unknown as https.Agent;
    let fakeTime = 1_700_000_000_000;
    const sleepCalls: number[] = [];

    const handler = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: (_cfg, opts) => {
        const idx = opts?.excludeIndex === 0 ? 1 : 0;
        return {
          proxyIndex: idx,
          redactedUrl: `http://***:***@p${idx}.example:8000`,
          agent: idx === 0 ? deadAgent : healthyAgent,
          close: async () => undefined,
        };
      },
      fetchEgressIpFn: async (agent) => {
        if (agent === deadAgent) {
          fakeTime += 4000;
          throw new UpstreamError('IP echo request failed via proxy: Request timed out after 4000ms', {
            isNetworkOrTimeout: true,
          });
        }
        fakeTime += 300;
        return '38.154.185.97';
      },
      searchTmviewFn: async ({ agent }) => {
        expect(agent).toBe(healthyAgent);
        fakeTime += 1200;
        return nikeSample as TmviewApiResponse;
      },
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
        fakeTime += ms;
      },
      nowFn: () => new Date(fakeTime),
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body!);
    expect(body.egress_ip).toBe('38.154.185.97');
    expect(body.total_results).toBe(15989);
    expect(sleepCalls).toEqual([2500]);
  });

  it('returns 502 with per-attempt failure reasons and egress_ips_tried when both attempts fail within deadline', async () => {
    const multiProxyConfig: AppConfig = {
      ...testConfig,
      proxyUrls: ['http://alice:s3cr3t@p1.example:8000', 'http://bob:p4ssw0rd@p2.example:8000'],
      proxyMode: 'list',
      requestDeadlineMs: 24000,
      wafRetryDelayMs: 2500,
    };
    const agent0 = { id: 'p0' } as unknown as https.Agent;
    const agent1 = { id: 'p1' } as unknown as https.Agent;
    let fakeTime = 1_700_000_000_000;
    const observedTimeouts: number[] = [];

    const handler = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: (_cfg, opts) => {
        const idx = opts?.excludeIndex === 0 ? 1 : 0;
        return {
          proxyIndex: idx,
          redactedUrl: `http://***:***@p${idx + 1}.example:8000`,
          agent: idx === 0 ? agent0 : agent1,
          close: async () => undefined,
        };
      },
      fetchEgressIpFn: async (agent) => {
        fakeTime += 500;
        return agent === agent0 ? '198.51.100.1' : '198.51.100.2';
      },
      searchTmviewFn: async ({ agent, timeoutOverrideMs }) => {
        observedTimeouts.push(timeoutOverrideMs ?? 0);
        fakeTime += 8000;
        if (agent === agent0) {
          throw new UpstreamError(
            'Upstream TMview search network error: Request timed out after 8000ms via http://alice:s3cr3t@p1.example:8000',
            { isNetworkOrTimeout: true },
          );
        }
        throw new UpstreamError('Upstream TMview search was blocked by WAF/origin (HTTP 403) (support ID 555666).', {
          upstreamStatus: 403,
          supportId: '555666',
          bodySnippet: '<html>Request Rejected support ID is: <555666></html>',
        });
      },
      sleepFn: async (ms) => {
        fakeTime += ms;
      },
      nowFn: () => new Date(fakeTime),
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res.statusCode).toBe(502);
    const body = JSON.parse(res.body!);
    expect(body.egress_ips_tried).toEqual(['198.51.100.1', '198.51.100.2']);
    expect(body.attempts).toEqual([
      {
        attempt: 1,
        proxy_index: 0,
        egress_ip: '198.51.100.1',
        status: 502,
        reason: 'Upstream TMview search network error: Request timed out after 8000ms via http://***:***@p1.example:8000',
      },
      {
        attempt: 2,
        proxy_index: 1,
        egress_ip: '198.51.100.2',
        status: 403,
        reason: 'Upstream TMview search was blocked by WAF/origin (HTTP 403) (support ID 555666).',
        support_id: '555666',
      },
    ]);
    expect(res.body).not.toContain('alice');
    expect(res.body).not.toContain('s3cr3t');
    expect(observedTimeouts).toEqual([8000, 8000]);
  });

  it('skips retry and returns 502 immediately if too little deadline budget remains', async () => {
    const multiProxyConfig: AppConfig = {
      ...testConfig,
      proxyUrls: ['http://u1:p1@p1.example:8000', 'http://u2:p2@p2.example:8000'],
      proxyMode: 'list',
      requestDeadlineMs: 12000,
      wafRetryDelayMs: 2500,
    };
    let fakeTime = 1_700_000_000_000;
    const sleepSpy = vi.fn(async () => undefined);
    const searchSpy = vi.fn(async () => {
      fakeTime += 8000;
      throw new UpstreamError('Upstream TMview search network error: Request timed out', {
        isNetworkOrTimeout: true,
      });
    });

    const handler = createHandler({
      loadConfigFn: async () => multiProxyConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@p1.example:8000',
        agent: {} as https.Agent,
        close: async () => undefined,
      }),
      fetchEgressIpFn: async () => {
        fakeTime += 500;
        return '198.51.100.1';
      },
      searchTmviewFn: searchSpy,
      sleepFn: sleepSpy,
      nowFn: () => new Date(fakeTime),
    });

    const res = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(res.statusCode).toBe(502);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(sleepSpy).not.toHaveBeenCalled();
    const body = JSON.parse(res.body!);
    expect(body.egress_ips_tried).toEqual(['198.51.100.1']);
    expect(body.attempts).toHaveLength(1);
  });

  it('returns 429 when per-instance rate limit is exceeded', async () => {
    const limiter = new SlidingWindowRateLimiter(1, 60000);
    const handler = createHandler({
      loadConfigFn: async () => testConfig,
      createProxySessionFn: () => ({
        proxyIndex: 0,
        redactedUrl: 'http://***:***@proxy.example:8000',
        agent: {} as https.Agent,
        close: async () => undefined,
      }),
      searchTmviewFn: async () => ({
        tradeMarks: [],
        page: 1,
        totalPages: 0,
        totalResults: 0,
      }),
      fetchEgressIpFn: async () => '203.0.113.10',
      rateLimiter: limiter,
    });

    const first = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(first.statusCode).toBe(200);

    const second = await handler(makeEvent('GET', '/search', { q: 'nike' }));
    expect(second.statusCode).toBe(429);
    expect(second.headers?.['retry-after']).toBeDefined();
  });
});
