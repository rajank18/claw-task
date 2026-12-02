import type https from 'node:https';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequestOptions, HttpResponse } from '../src/proxy.js';
import {
  RequestCookieJar,
  TMVIEW_PRIMING_URL,
  TMVIEW_SEARCH_URL,
  searchTmview,
} from '../src/tmviewClient.js';
import type { AppConfig } from '../src/types.js';
import { UpstreamError } from '../src/types.js';

const baseConfig: AppConfig = {
  proxyUrls: ['http://user:secret@proxy.example:8000'],
  proxyMode: 'rotating-gateway',
  proxySelection: 'round-robin',
  sessionPriming: true,
  tmviewTimeoutMs: 8000,
  ipEchoTimeoutMs: 4000,
  requestDeadlineMs: 24000,
  minDelayMs: 250,
  retryBackoffMs: 100,
  wafRetryDelayMs: 2500,
  tmviewUserAgent: 'Mozilla/5.0 TestDesktopUA',
  tmviewPageSize: '30',
  tmviewNewPageSubsequent: false,
  rateLimitMaxRequests: 30,
  rateLimitWindowMs: 60000,
  ipEchoUrl: 'https://api.ipify.org?format=json',
};

const dummyAgent = {} as https.Agent;

function makeHttpResponse(
  status: number,
  body: string,
  setCookies: string[] = [],
): HttpResponse {
  return {
    status,
    headers: {},
    setCookies,
    body,
  };
}

describe('RequestCookieJar', () => {
  it('stores cookies per-request, updates duplicates, and drops deleted cookies', () => {
    const jar = new RequestCookieJar();
    jar.addFromSetCookieHeaders([
      'session_id=abc123; Path=/; HttpOnly',
      'TS01919f74=waf1; Path=/; Secure',
      'session_id=xyz789; Path=/',
      'old_cookie=gone; Max-Age=0; Path=/',
    ]);

    expect(jar.size()).toBe(2);
    expect(jar.toCookieHeader()).toBe('session_id=xyz789; TS01919f74=waf1');
  });
});

describe('searchTmview', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('primes cookies via GET using the same agent, waits MIN_DELAY_MS, and sends POST with string page/pageSize', async () => {
    const sleepCalls: number[] = [];
    const sleepFn = vi.fn(async (ms: number) => {
      sleepCalls.push(ms);
    });

    const requestCalls: Array<{ url: string; options: HttpRequestOptions }> = [];
    const requestFn = vi.fn(async (url: string, options: HttpRequestOptions) => {
      requestCalls.push({ url, options });
      if (url === TMVIEW_PRIMING_URL) {
        return makeHttpResponse(200, '<html>ok</html>', [
          'session_id=fresh123; Path=/; HttpOnly',
          'TS01f35510=wafcookie; Path=/',
        ]);
      }
      return makeHttpResponse(
        200,
        JSON.stringify({
          tradeMarks: [{ ST13: 'EU0001', tmName: 'ACME' }],
          page: 1,
          totalPages: 1,
          totalResults: 1,
        }),
      );
    });

    const result = await searchTmview({
      query: 'acme',
      page: 1,
      agent: dummyAgent,
      config: baseConfig,
      requestFn,
      sleepFn,
    });

    expect(result.totalResults).toBe(1);
    expect(requestCalls).toHaveLength(2);
    expect(requestCalls[0]!.url).toBe(TMVIEW_PRIMING_URL);
    expect(requestCalls[0]!.options.agent).toBe(dummyAgent);
    expect(sleepCalls).toEqual([250]);

    const postCall = requestCalls[1]!;
    expect(postCall.url).toBe(TMVIEW_SEARCH_URL);
    expect(postCall.options.agent).toBe(dummyAgent);
    const headers = postCall.options.headers ?? {};
    expect(headers.Cookie).toBe('session_id=fresh123; TS01f35510=wafcookie');
    expect(headers['User-Agent']).toBe('Mozilla/5.0 TestDesktopUA');
    expect(headers.Origin).toBe('https://www.tmdn.org');
    expect(headers.Referer).toBe('https://www.tmdn.org/tmview/');
    expect(JSON.parse(postCall.options.body!)).toEqual({
      page: '1',
      pageSize: '30',
      criteria: 'C',
      basicSearch: 'acme',
      newPage: true,
    });
  });

  it('skips priming when SESSION_PRIMING=false and respects TMVIEW_NEW_PAGE_SUBSEQUENT for page > 1', async () => {
    const requestCalls: Array<{ url: string; body?: string }> = [];
    const requestFn = vi.fn(async (url: string, options: HttpRequestOptions) => {
      requestCalls.push({ url, body: options.body });
      return makeHttpResponse(
        200,
        JSON.stringify({ tradeMarks: [], page: 2, totalPages: 1, totalResults: 30 }),
      );
    });

    await searchTmview({
      query: 'nike',
      page: 2,
      agent: dummyAgent,
      config: { ...baseConfig, sessionPriming: false, tmviewNewPageSubsequent: false },
      requestFn,
      sleepFn: vi.fn(async () => undefined),
    });

    expect(requestCalls).toHaveLength(1);
    expect(requestCalls[0]!.url).toBe(TMVIEW_SEARCH_URL);
    expect(JSON.parse(requestCalls[0]!.body!)).toEqual({
      page: '2',
      pageSize: '30',
      criteria: 'C',
      basicSearch: 'nike',
      newPage: false,
    });
  });

  it('NEVER retries on 403 or 429 and attaches sanitized bodySnippet and supportId', async () => {
    for (const status of [403, 429]) {
      const requestFn = vi.fn(async () =>
        makeHttpResponse(
          status,
          '<html>Request Rejected via http://user:secret@proxy.example:8000 Your support ID is: <1122334455></html>',
        ),
      );
      const sleepFn = vi.fn(async () => undefined);

      let caught: UpstreamError | undefined;
      try {
        await searchTmview({
          query: 'nike',
          page: 1,
          agent: dummyAgent,
          config: { ...baseConfig, sessionPriming: false },
          requestFn,
          sleepFn,
        });
      } catch (err) {
        caught = err as UpstreamError;
      }

      expect(caught).toBeInstanceOf(UpstreamError);
      expect(caught!.statusCode).toBe(502);
      expect(caught!.upstreamStatus).toBe(status);
      expect(caught!.supportId).toBe('1122334455');
      expect(caught!.bodySnippet).not.toContain('secret');
      expect(caught!.bodySnippet).toContain('1122334455');
      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(sleepFn).not.toHaveBeenCalled();
    }
  });

  it('detects F5 WAF Request Rejected HTML page and throws clear 502 UpstreamError', async () => {
    const requestFn = vi.fn(async () =>
      makeHttpResponse(
        200,
        '<html><head><title>Request Rejected</title></head><body>Your support ID is: <123456789></body></html>',
      ),
    );

    await expect(
      searchTmview({
        query: 'nike',
        page: 1,
        agent: dummyAgent,
        config: { ...baseConfig, sessionPriming: false },
        requestFn,
        sleepFn: vi.fn(async () => undefined),
      }),
    ).rejects.toMatchObject({
      name: 'UpstreamError',
      statusCode: 502,
      message: 'Upstream TMview WAF rejected the request (support ID 123456789).',
    });
  });

  it('retries at most once on 5xx and succeeds if retry succeeds', async () => {
    let attempts = 0;
    const sleepFn = vi.fn(async () => undefined);
    const requestFn = vi.fn(async () => {
      attempts++;
      if (attempts === 1) {
        return makeHttpResponse(503, 'server error');
      }
      return makeHttpResponse(
        200,
        JSON.stringify({ tradeMarks: [], page: 1, totalPages: 0, totalResults: 0 }),
      );
    });

    const result = await searchTmview({
      query: 'nike',
      page: 1,
      agent: dummyAgent,
      config: { ...baseConfig, sessionPriming: false },
      requestFn,
      sleepFn,
    });

    expect(attempts).toBe(2);
    expect(sleepFn).toHaveBeenCalledWith(100);
    expect(result.totalResults).toBe(0);
  });

  it('does NOT retry network/timeout errors on the same proxy, flags isNetworkOrTimeout, and redacts proxy secrets', async () => {
    const requestFn = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED http://user:secret@proxy.example:8000');
    });
    const sleepFn = vi.fn(async () => undefined);

    let caught: UpstreamError | undefined;
    try {
      await searchTmview({
        query: 'nike',
        page: 1,
        agent: dummyAgent,
        config: { ...baseConfig, sessionPriming: false },
        requestFn,
        sleepFn,
      });
    } catch (err) {
      caught = err as UpstreamError;
    }

    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(UpstreamError);
    expect(caught!.isNetworkOrTimeout).toBe(true);
    expect(caught!.message).not.toContain('secret');
    expect(caught!.message).toContain('***:***@proxy.example:8000');
  });
});
