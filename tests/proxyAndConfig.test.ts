import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, normalizeProxyUrl, parseProxyUrls, resetConfigCache, setSecretsClientForTesting } from '../src/config.js';
import { pickProxyEntry, pickProxyUrl, redactProxyUrl, resetProxySelector, sanitizeSecrets } from '../src/proxy.js';
import { SlidingWindowRateLimiter } from '../src/rateLimiter.js';
import type { AppConfig } from '../src/types.js';

describe('config and proxy selection', () => {
  beforeEach(() => {
    resetConfigCache();
    resetProxySelector();
  });

  it('normalizes user:pass@host:port, supports explicit default ports 80/443, and redacts credentials', () => {
    const normalized = normalizeProxyUrl('alice:s3cr3t@proxy.host:8080');
    expect(normalized).toBe('http://alice:s3cr3t@proxy.host:8080/');
    expect(redactProxyUrl(normalized)).toBe('http://***:***@proxy.host:8080/');

    const port80 = normalizeProxyUrl('http://user:pass@p.webshare.io:80/');
    expect(port80).toBe('http://user:pass@p.webshare.io/');
    expect(redactProxyUrl(port80)).toBe('http://***:***@p.webshare.io/');

    const sanitized = sanitizeSecrets(
      'Failed connecting via alice:s3cr3t@proxy.host:8080',
      [normalized],
    );
    expect(sanitized).not.toContain('alice');
    expect(sanitized).not.toContain('s3cr3t');
  });

  it('parses comma-separated proxy list and rotates round-robin in list mode', () => {
    const urls = parseProxyUrls('u1:p1@h1:8000, u2:p2@h2:8001');
    const config: AppConfig = {
      proxyUrls: urls,
      proxyMode: 'list',
      proxySelection: 'round-robin',
      sessionPriming: true,
      tmviewTimeoutMs: 8000,
      ipEchoTimeoutMs: 4000,
      requestDeadlineMs: 24000,
      minDelayMs: 400,
      retryBackoffMs: 500,
      wafRetryDelayMs: 2500,
      tmviewUserAgent: 'UA',
      tmviewPageSize: '30',
      tmviewNewPageSubsequent: false,
      rateLimitMaxRequests: 30,
      rateLimitWindowMs: 60000,
      ipEchoUrl: 'https://api.ipify.org?format=json',
    };

    expect(pickProxyUrl(config)).toBe('http://u1:p1@h1:8000/');
    expect(pickProxyUrl(config)).toBe('http://u2:p2@h2:8001/');
    expect(pickProxyUrl(config)).toBe('http://u1:p1@h1:8000/');

    // Excluding index 0 forces index 1
    expect(pickProxyEntry(config, { excludeIndex: 0 })).toEqual({
      index: 1,
      url: 'http://u2:p2@h2:8001/',
    });
  });

  it('reads PROXY_URLS from mocked AWS Secrets Manager when PROXY_SECRET_ARN is set', async () => {
    setSecretsClientForTesting({
      send: async () => ({
        SecretString: JSON.stringify({
          PROXY_URLS: 'secretUser:secretPass@proxy.internal:9000',
          PROXY_MODE: 'rotating-gateway',
        }),
      }),
    } as never);

    const cfg = await loadConfig({
      PROXY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:123:secret:proxy',
    });

    expect(cfg.proxyUrls).toEqual(['http://secretUser:secretPass@proxy.internal:9000/']);
    expect(cfg.proxyMode).toBe('rotating-gateway');
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('allows up to maxRequests within window and rejects subsequent calls with RateLimitError', () => {
    let now = 1000;
    const limiter = new SlidingWindowRateLimiter(2, 10000, () => now);

    limiter.consume();
    now += 100;
    limiter.consume();

    expect(() => limiter.consume()).toThrowError(/rate limit exceeded/i);

    now += 10000;
    limiter.consume();
  });
});
