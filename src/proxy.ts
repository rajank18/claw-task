import http from 'node:http';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { AppConfig } from './types.js';
import { ProxyConfigError, UpstreamError } from './types.js';

let roundRobinIndex = 0;

export function resetProxySelector(): void {
  roundRobinIndex = 0;
}

export function redactProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return proxyUrl.replace(/\/\/[^/@\s]+@/g, '//***:***@');
  }
}

export function sanitizeSecrets(text: string, proxyUrls: string[] = []): string {
  let sanitized = text.replace(/([a-zA-Z]+:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1***:***@');
  sanitized = sanitized.replace(/([^/\s:@]+):([^/\s@]+)@([a-zA-Z0-9.-]+:\d+)/g, '***:***@$3');

  for (const rawUrl of proxyUrls) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.username) {
        sanitized = sanitized.split(parsed.username).join('***');
      }
      if (parsed.password) {
        sanitized = sanitized.split(parsed.password).join('***');
      }
    } catch {
      // ignore malformed URLs during redaction
    }
  }
  return sanitized;
}

export interface PickProxyOptions {
  excludeIndex?: number;
  randomFn?: () => number;
}

export function pickProxyEntry(
  config: AppConfig,
  options: PickProxyOptions = {},
): { index: number; url: string } {
  if (config.proxyUrls.length === 0) {
    throw new ProxyConfigError('No proxy URLs configured.');
  }

  if (config.proxyMode === 'rotating-gateway' || config.proxyUrls.length === 1) {
    return { index: 0, url: config.proxyUrls[0]! };
  }

  const candidateIndices: number[] = [];
  for (let i = 0; i < config.proxyUrls.length; i++) {
    if (i !== options.excludeIndex) {
      candidateIndices.push(i);
    }
  }
  const pool = candidateIndices.length > 0 ? candidateIndices : [0];

  if (config.proxySelection === 'random') {
    const randomFn = options.randomFn ?? Math.random;
    const chosen = pool[Math.floor(randomFn() * pool.length)] ?? pool[0]!;
    return { index: chosen, url: config.proxyUrls[chosen]! };
  }

  let idx = roundRobinIndex % config.proxyUrls.length;
  roundRobinIndex = (roundRobinIndex + 1) % Number.MAX_SAFE_INTEGER;
  if (idx === options.excludeIndex && config.proxyUrls.length > 1) {
    idx = (idx + 1) % config.proxyUrls.length;
    roundRobinIndex = (roundRobinIndex + 1) % Number.MAX_SAFE_INTEGER;
  }
  return { index: idx, url: config.proxyUrls[idx]! };
}

export function pickProxyUrl(config: AppConfig, randomFn: () => number = Math.random): string {
  return pickProxyEntry(config, { randomFn }).url;
}

export interface HttpRequestOptions {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  agent: https.Agent;
  timeoutMs: number;
}

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  setCookies: string[];
  body: string;
}

export type HttpRequestFn = (url: string, options: HttpRequestOptions) => Promise<HttpResponse>;

export function httpRequest(url: string, options: HttpRequestOptions): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'http:' ? http : https;

    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const bodyBuffer = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    if (bodyBuffer !== undefined) {
      headers['Content-Length'] = String(bodyBuffer.byteLength);
    }

    const req = transport.request(
      parsedUrl,
      {
        method: options.method,
        headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawSetCookie = res.headers['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
              ? [rawSetCookie]
              : [];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );

    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
    });
    req.on('error', reject);

    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export interface ProxySession {
  proxyIndex: number;
  redactedUrl: string;
  agent: https.Agent;
  close(): Promise<void>;
}

export function createProxySession(
  config: AppConfig,
  options: PickProxyOptions = {},
): ProxySession {
  const { index, url } = pickProxyEntry(config, options);
  const agent = new HttpsProxyAgent(url) as unknown as https.Agent;

  return {
    proxyIndex: index,
    redactedUrl: redactProxyUrl(url),
    agent,
    close: async () => {
      agent.destroy();
    },
  };
}

export async function fetchEgressIp(
  agent: https.Agent,
  config: AppConfig,
  requestFn: HttpRequestFn = httpRequest,
  timeoutOverrideMs?: number,
): Promise<string> {
  const timeoutMs = timeoutOverrideMs !== undefined ? Math.max(1, timeoutOverrideMs) : config.ipEchoTimeoutMs;
  let response: HttpResponse;
  try {
    response = await requestFn(config.ipEchoUrl, {
      method: 'GET',
      headers: { Accept: 'application/json, text/plain' },
      agent,
      timeoutMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new UpstreamError(
      `IP echo request failed via proxy: ${sanitizeSecrets(message, config.proxyUrls)}`,
      { isNetworkOrTimeout: true },
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw new UpstreamError(`IP echo service returned HTTP ${response.status}`, response.status);
  }

  const bodyText = response.body.trim();
  if (!bodyText) {
    throw new UpstreamError('IP echo service returned an empty body.');
  }

  if (bodyText.startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText) as { ip?: unknown };
      if (typeof parsed.ip === 'string' && parsed.ip.trim().length > 0) {
        return parsed.ip.trim();
      }
    } catch {
      throw new UpstreamError('IP echo service returned invalid JSON.');
    }
    throw new UpstreamError('IP echo JSON response missing "ip" field.');
  }

  return bodyText;
}
