import type https from 'node:https';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { loadConfig } from './config.js';
import { mapSearchResponse } from './mapper.js';
import {
  createProxySession,
  fetchEgressIp,
  sanitizeSecrets,
  type HttpRequestFn,
  type PickProxyOptions,
  type ProxySession,
} from './proxy.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import {
  defaultSleep,
  isRetriableWithDifferentProxy,
  searchTmview,
  type SleepFn,
} from './tmviewClient.js';
import type {
  AppConfig,
  AttemptFailure,
  HealthApiResponse,
  SearchApiResponse,
  TmviewApiResponse,
} from './types.js';
import {
  ProxyConfigError,
  RateLimitError,
  UpstreamError,
  ValidationError,
} from './types.js';

const JSON_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function jsonResponse(
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { ...JSON_HEADERS, ...extraHeaders },
    body: JSON.stringify(body),
  };
}

export function validateSearchParams(
  queryParams: Record<string, string | undefined> | undefined,
): { query: string; page: number } {
  const rawQuery = queryParams?.q;
  if (typeof rawQuery !== 'string') {
    throw new ValidationError('Query parameter "q" is required.');
  }

  const trimmedQuery = rawQuery.trim();
  if (trimmedQuery.length === 0) {
    throw new ValidationError('Query parameter "q" must not be empty.');
  }
  if (trimmedQuery.length > 100) {
    throw new ValidationError('Query parameter "q" must be at most 100 characters.');
  }

  const rawPage = queryParams?.page;
  if (rawPage === undefined) {
    return { query: trimmedQuery, page: 1 };
  }

  const trimmedPage = rawPage.trim();
  if (!/^\d+$/.test(trimmedPage)) {
    throw new ValidationError('Query parameter "page" must be an integer between 1 and 1000.');
  }

  const page = Number(trimmedPage);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000) {
    throw new ValidationError('Query parameter "page" must be an integer between 1 and 1000.');
  }

  return { query: trimmedQuery, page };
}

export interface HandlerDependencies {
  loadConfigFn?: () => Promise<AppConfig>;
  createProxySessionFn?: (config: AppConfig, options?: PickProxyOptions) => ProxySession;
  searchTmviewFn?: (opts: {
    query: string;
    page: number;
    agent: https.Agent;
    config: AppConfig;
    timeoutOverrideMs?: number;
    requestFn?: HttpRequestFn;
    sleepFn?: SleepFn;
  }) => Promise<TmviewApiResponse>;
  fetchEgressIpFn?: (
    agent: https.Agent,
    config: AppConfig,
    requestFn?: HttpRequestFn,
    timeoutOverrideMs?: number,
  ) => Promise<string>;
  rateLimiter?: SlidingWindowRateLimiter;
  sleepFn?: SleepFn;
  nowFn?: () => Date;
}

const MIN_RETRY_REMAINING_MS = 2000;
const MIN_CALL_BUDGET_MS = 500;

function toAttemptFailure(
  attempt: number,
  proxyIndex: number,
  egressIp: string | undefined,
  err: unknown,
  proxyUrls: string[],
): AttemptFailure {
  const reason = sanitizeSecrets(
    err instanceof Error ? err.message : String(err),
    proxyUrls,
  );
  const status = err instanceof UpstreamError ? (err.upstreamStatus ?? 502) : 500;
  const supportId = err instanceof UpstreamError ? err.supportId : undefined;

  return {
    attempt,
    proxy_index: proxyIndex,
    egress_ip: egressIp ?? null,
    status,
    reason,
    ...(supportId ? { support_id: supportId } : {}),
  };
}

export function createHandler(deps: HandlerDependencies = {}) {
  const loadConfigFn = deps.loadConfigFn ?? (() => loadConfig());
  const createProxySessionFn = deps.createProxySessionFn ?? createProxySession;
  const searchTmviewFn = deps.searchTmviewFn ?? searchTmview;
  const fetchEgressIpFn = deps.fetchEgressIpFn ?? fetchEgressIp;
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const nowFn = deps.nowFn ?? (() => new Date());

  let instanceRateLimiter: SlidingWindowRateLimiter | undefined = deps.rateLimiter;

  function getRateLimiter(config: AppConfig): SlidingWindowRateLimiter {
    if (!instanceRateLimiter) {
      instanceRateLimiter = new SlidingWindowRateLimiter(
        config.rateLimitMaxRequests,
        config.rateLimitWindowMs,
      );
    }
    return instanceRateLimiter;
  }

  async function runSearchAttempt(
    attempt: number,
    query: string,
    page: number,
    config: AppConfig,
    getRemainingMs: () => number,
    excludeIndex?: number,
  ): Promise<
    | { ok: true; proxyIndex: number; egressIp: string; upstream: TmviewApiResponse }
    | { ok: false; proxyIndex: number; egressIp?: string; failure: AttemptFailure; error: unknown }
  > {
    const proxySession = createProxySessionFn(config, { excludeIndex });
    let egressIp: string | undefined;

    try {
      const ipRemaining = getRemainingMs();
      if (ipRemaining < MIN_CALL_BUDGET_MS) {
        throw new UpstreamError('Request deadline exceeded before IP echo.');
      }

      egressIp = await fetchEgressIpFn(
        proxySession.agent,
        config,
        undefined,
        Math.min(config.ipEchoTimeoutMs, ipRemaining),
      );

      const tmRemaining = getRemainingMs();
      if (tmRemaining < MIN_CALL_BUDGET_MS) {
        throw new UpstreamError('Request deadline exceeded before TMview call.');
      }

      const upstream = await searchTmviewFn({
        query,
        page,
        agent: proxySession.agent,
        config,
        timeoutOverrideMs: Math.min(config.tmviewTimeoutMs, tmRemaining),
      });

      console.info(
        JSON.stringify({
          level: 'info',
          event: 'tmview_attempt',
          attempt,
          proxyIndex: proxySession.proxyIndex,
          egressIp,
          status: 200,
          supportId: null,
        }),
      );

      return {
        ok: true,
        proxyIndex: proxySession.proxyIndex,
        egressIp,
        upstream,
      };
    } catch (err) {
      const failure = toAttemptFailure(
        attempt,
        proxySession.proxyIndex,
        egressIp,
        err,
        config.proxyUrls,
      );

      console.error(
        JSON.stringify({
          level: 'error',
          event: 'tmview_attempt',
          attempt,
          proxyIndex: proxySession.proxyIndex,
          egressIp: egressIp ?? null,
          status: failure.status,
          supportId: failure.support_id ?? null,
          reason: failure.reason,
        }),
      );

      if (err instanceof UpstreamError && !err.egressIp && egressIp) {
        err.egressIp = egressIp;
      }

      return {
        ok: false,
        proxyIndex: proxySession.proxyIndex,
        egressIp,
        failure,
        error: err,
      };
    } finally {
      await proxySession.close();
    }
  }

  return async function handler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const method = (event.requestContext?.http?.method ?? 'GET').toUpperCase();
    const rawPath = event.rawPath ?? event.requestContext?.http?.path ?? '/';
    const path = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;

    let config: AppConfig | undefined;

    try {
      if (method !== 'GET' || (path !== '/health' && path !== '/search')) {
        return jsonResponse(404, {
          error: 'not_found',
          message: `Route ${method} ${path} not found.`,
        });
      }

      if (path === '/health') {
        config = await loadConfigFn();
        const proxySession = createProxySessionFn(config);
        try {
          const egressIp = await fetchEgressIpFn(proxySession.agent, config);
          const payload: HealthApiResponse = {
            status: 'ok',
            egress_ip: egressIp,
          };
          return jsonResponse(200, payload);
        } finally {
          await proxySession.close();
        }
      }

      // GET /search
      const { query, page } = validateSearchParams(event.queryStringParameters);
      config = await loadConfigFn();
      getRateLimiter(config).consume();

      const deadlineAt = nowFn().getTime() + config.requestDeadlineMs;
      const getRemainingMs = (): number => deadlineAt - nowFn().getTime();

      const attempt1 = await runSearchAttempt(1, query, page, config, getRemainingMs);
      if (attempt1.ok) {
        const payload: SearchApiResponse = mapSearchResponse({
          query,
          requestedPage: page,
          upstream: attempt1.upstream,
          egressIp: attempt1.egressIp,
          fetchedLiveAt: nowFn().toISOString(),
        });
        return jsonResponse(200, payload);
      }

      const canRetryDifferentProxy =
        isRetriableWithDifferentProxy(attempt1.error) &&
        config.proxyMode === 'list' &&
        config.proxyUrls.length > 1;

      const remainingBeforeRetryMs = getRemainingMs();
      const hasBudgetForRetry =
        remainingBeforeRetryMs > config.wafRetryDelayMs + MIN_RETRY_REMAINING_MS;

      if (!canRetryDifferentProxy || !hasBudgetForRetry) {
        const triedIps = attempt1.egressIp ? [attempt1.egressIp] : [];
        if (attempt1.error instanceof UpstreamError) {
          attempt1.error.egressIpsTried = triedIps;
          attempt1.error.attempts = [attempt1.failure];
        }
        throw attempt1.error;
      }

      if (config.wafRetryDelayMs > 0) {
        await sleepFn(config.wafRetryDelayMs);
      }

      const attempt2 = await runSearchAttempt(
        2,
        query,
        page,
        config,
        getRemainingMs,
        attempt1.proxyIndex,
      );
      if (attempt2.ok) {
        const payload: SearchApiResponse = mapSearchResponse({
          query,
          requestedPage: page,
          upstream: attempt2.upstream,
          egressIp: attempt2.egressIp,
          fetchedLiveAt: nowFn().toISOString(),
        });
        return jsonResponse(200, payload);
      }

      const triedIps = [attempt1.egressIp, attempt2.egressIp].filter(
        (ip): ip is string => Boolean(ip),
      );
      const attempts = [attempt1.failure, attempt2.failure];
      if (attempt2.error instanceof UpstreamError) {
        attempt2.error.egressIpsTried = triedIps;
        attempt2.error.attempts = attempts;
        if (!attempt2.error.egressIp) {
          attempt2.error.egressIp = attempt1.egressIp;
        }
        throw attempt2.error;
      }

      throw new UpstreamError('Both proxy attempts failed.', {
        egressIp: attempt2.egressIp ?? attempt1.egressIp,
        egressIpsTried: triedIps,
        attempts,
      });
    } catch (err) {
      if (err instanceof ValidationError) {
        return jsonResponse(400, {
          error: 'validation_error',
          message: err.message,
        });
      }

      if (err instanceof RateLimitError) {
        return jsonResponse(
          429,
          {
            error: 'rate_limit_exceeded',
            message: err.message,
          },
          { 'retry-after': String(err.retryAfterSeconds) },
        );
      }

      if (err instanceof UpstreamError) {
        const safeMessage = sanitizeSecrets(err.message, config?.proxyUrls);
        const safeSnippet = err.bodySnippet
          ? sanitizeSecrets(err.bodySnippet, config?.proxyUrls)
          : undefined;
        console.error(
          JSON.stringify({
            level: 'error',
            path,
            error: safeMessage,
            upstreamStatus: err.upstreamStatus,
            egressIp: err.egressIp,
            egressIpsTried: err.egressIpsTried,
            attempts: err.attempts,
            supportId: err.supportId,
            bodySnippet: safeSnippet,
          }),
        );
        return jsonResponse(502, {
          error: 'upstream_error',
          message: safeMessage,
          ...(err.upstreamStatus !== undefined ? { upstream_status: err.upstreamStatus } : {}),
          ...(err.egressIp ? { egress_ip: err.egressIp } : {}),
          ...(err.egressIpsTried && err.egressIpsTried.length > 0
            ? { egress_ips_tried: err.egressIpsTried }
            : {}),
          ...(err.attempts && err.attempts.length > 0 ? { attempts: err.attempts } : {}),
          ...(err.supportId ? { support_id: err.supportId } : {}),
          ...(safeSnippet ? { body_snippet: safeSnippet } : {}),
        });
      }

      if (err instanceof ProxyConfigError) {
        const safeMessage = sanitizeSecrets(err.message, config?.proxyUrls);
        console.error(JSON.stringify({ level: 'error', path, error: safeMessage }));
        return jsonResponse(500, {
          error: 'configuration_error',
          message: safeMessage,
        });
      }

      const rawMessage = err instanceof Error ? err.message : 'Unexpected internal error';
      const safeMessage = sanitizeSecrets(rawMessage, config?.proxyUrls);
      console.error(JSON.stringify({ level: 'error', path, error: safeMessage }));
      return jsonResponse(500, {
        error: 'internal_error',
        message: 'An unexpected internal error occurred.',
      });
    }
  };
}

export const handler = createHandler();
