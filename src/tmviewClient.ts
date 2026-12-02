import type https from 'node:https';
import {
  httpRequest,
  sanitizeSecrets,
  type HttpRequestFn,
  type HttpResponse,
} from './proxy.js';
import type { AppConfig, TmviewApiResponse } from './types.js';
import { UpstreamError } from './types.js';

export const TMVIEW_PRIMING_URL = 'https://www.tmdn.org/tmview/';
export const TMVIEW_SEARCH_URL = 'https://www.tmdn.org/tmview/api/search/results?translate=true';

export class RequestCookieJar {
  private readonly cookies = new Map<string, string>();

  addFromSetCookieHeaders(setCookieHeaders: string[]): void {
    for (const header of setCookieHeaders) {
      const firstSemi = header.indexOf(';');
      const nameValue = (firstSemi === -1 ? header : header.slice(0, firstSemi)).trim();
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx <= 0) {
        continue;
      }
      const name = nameValue.slice(0, eqIdx).trim();
      const value = nameValue.slice(eqIdx + 1).trim();

      const attrs = firstSemi === -1 ? '' : header.slice(firstSemi + 1).toLowerCase();
      if (attrs.includes('max-age=0') || value === '') {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toCookieHeader(): string | undefined {
    if (this.cookies.size === 0) {
      return undefined;
    }
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  size(): number {
    return this.cookies.size;
  }
}

export type SleepFn = (ms: number) => Promise<void>;

export const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function isF5Waf403Error(err: unknown): err is UpstreamError {
  if (!(err instanceof UpstreamError)) {
    return false;
  }
  if (err.upstreamStatus === 429) {
    return false;
  }
  return (
    err.upstreamStatus === 403 ||
    /Request Rejected/i.test(err.bodySnippet ?? '') ||
    /Request Rejected/i.test(err.message)
  );
}

export function isRetriableWithDifferentProxy(err: unknown): err is UpstreamError {
  if (!(err instanceof UpstreamError)) {
    return false;
  }
  if (err.upstreamStatus === 429) {
    return false;
  }
  return err.isNetworkOrTimeout || isF5Waf403Error(err);
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

function extractBodyDetails(
  rawBody: string,
  proxyUrls: string[],
): { bodySnippet?: string; supportId?: string } {
  const collapsed = rawBody.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return {};
  }
  const supportMatch = /(?:support\s*id\s*(?:is)?:?\s*<?)(\d+)/i.exec(collapsed);
  const supportId = supportMatch?.[1];
  const truncated = collapsed.length > 300 ? `${collapsed.slice(0, 300)}...` : collapsed;
  return {
    bodySnippet: sanitizeSecrets(truncated, proxyUrls),
    supportId,
  };
}

function buildBlockedError(
  status: number,
  context: string,
  rawBody: string,
  proxyUrls: string[],
): UpstreamError {
  const { bodySnippet, supportId } = extractBodyDetails(rawBody, proxyUrls);
  const supportSuffix = supportId ? ` (support ID ${supportId})` : '';

  if (status === 403) {
    return new UpstreamError(
      `Upstream TMview ${context} was blocked by WAF/origin (HTTP 403)${supportSuffix}.`,
      { upstreamStatus: 403, bodySnippet, supportId },
    );
  }
  if (status === 429) {
    return new UpstreamError(
      `Upstream TMview ${context} rate-limited our proxy IP (HTTP 429)${supportSuffix}.`,
      { upstreamStatus: 429, bodySnippet, supportId },
    );
  }
  return new UpstreamError(
    `Upstream TMview ${context} failed with HTTP ${status}${supportSuffix}.`,
    { upstreamStatus: status, bodySnippet, supportId },
  );
}

async function requestWith5xxRetryOnly(
  operationName: string,
  config: AppConfig,
  sleepFn: SleepFn,
  execute: () => Promise<HttpResponse>,
): Promise<HttpResponse> {
  const maxAttempts = 2; // 1 initial + at most 1 retry on 5xx only (no same-proxy network retry)

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: HttpResponse;
    try {
      response = await execute();
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      throw new UpstreamError(
        `Upstream TMview ${operationName} network error: ${sanitizeSecrets(rawMessage, config.proxyUrls)}`,
        { isNetworkOrTimeout: true },
      );
    }

    // NEVER retry on 403 or 429 (or any 4xx)
    if (response.status === 403 || response.status === 429) {
      throw buildBlockedError(response.status, operationName, response.body, config.proxyUrls);
    }

    if (isRetryableStatus(response.status)) {
      if (attempt < maxAttempts) {
        if (config.retryBackoffMs > 0) {
          await sleepFn(config.retryBackoffMs);
        }
        continue;
      }
      const { bodySnippet, supportId } = extractBodyDetails(response.body, config.proxyUrls);
      throw new UpstreamError(
        `Upstream TMview ${operationName} failed with HTTP ${response.status} after retry.`,
        { upstreamStatus: response.status, bodySnippet, supportId },
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw buildBlockedError(response.status, operationName, response.body, config.proxyUrls);
    }

    return response;
  }

  throw new UpstreamError(`Upstream TMview ${operationName} failed.`);
}

export interface SearchTmviewOptions {
  query: string;
  page: number;
  agent: https.Agent;
  config: AppConfig;
  timeoutOverrideMs?: number;
  requestFn?: HttpRequestFn;
  sleepFn?: SleepFn;
}

export async function searchTmview({
  query,
  page,
  agent,
  config,
  timeoutOverrideMs,
  requestFn = httpRequest,
  sleepFn = defaultSleep,
}: SearchTmviewOptions): Promise<TmviewApiResponse> {
  const cookieJar = new RequestCookieJar();
  const effectiveTimeoutMs =
    timeoutOverrideMs !== undefined ? Math.max(1, timeoutOverrideMs) : config.tmviewTimeoutMs;

  if (config.sessionPriming) {
    const primingResponse = await requestWith5xxRetryOnly('session priming', config, sleepFn, () =>
      requestFn(TMVIEW_PRIMING_URL, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.7',
          'User-Agent': config.tmviewUserAgent,
        },
        agent,
        timeoutMs: effectiveTimeoutMs,
      }),
    );

    cookieJar.addFromSetCookieHeaders(primingResponse.setCookies);

    if (config.minDelayMs > 0) {
      await sleepFn(config.minDelayMs);
    }
  }

  const requestBody = JSON.stringify({
    page: String(page),
    pageSize: config.tmviewPageSize,
    criteria: 'C',
    basicSearch: query,
    newPage: page === 1 ? true : config.tmviewNewPageSubsequent,
  });

  const postHeaders: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.7',
    'Content-Type': 'application/json; charset=utf-8',
    Origin: 'https://www.tmdn.org',
    Referer: 'https://www.tmdn.org/tmview/',
    'User-Agent': config.tmviewUserAgent,
  };

  const cookieHeader = cookieJar.toCookieHeader();
  if (cookieHeader) {
    postHeaders.Cookie = cookieHeader;
  }

  const searchResponse = await requestWith5xxRetryOnly('search', config, sleepFn, () =>
    requestFn(TMVIEW_SEARCH_URL, {
      method: 'POST',
      headers: postHeaders,
      body: requestBody,
      agent,
      timeoutMs: effectiveTimeoutMs,
    }),
  );

  let payload: unknown;
  try {
    payload = JSON.parse(searchResponse.body);
  } catch {
    const { bodySnippet, supportId } = extractBodyDetails(searchResponse.body, config.proxyUrls);
    if (/Request Rejected/i.test(searchResponse.body)) {
      const supportSuffix = supportId ? ` (support ID ${supportId})` : '';
      throw new UpstreamError(`Upstream TMview WAF rejected the request${supportSuffix}.`, {
        upstreamStatus: searchResponse.status,
        bodySnippet,
        supportId,
      });
    }
    throw new UpstreamError('Upstream TMview returned invalid JSON.', {
      upstreamStatus: searchResponse.status,
      bodySnippet,
      supportId,
    });
  }

  if (
    typeof payload !== 'object' ||
    payload === null ||
    !Array.isArray((payload as TmviewApiResponse).tradeMarks) ||
    typeof (payload as TmviewApiResponse).totalResults !== 'number' ||
    typeof (payload as TmviewApiResponse).totalPages !== 'number'
  ) {
    throw new UpstreamError('Upstream TMview response did not match expected schema.');
  }

  return payload as TmviewApiResponse;
}
