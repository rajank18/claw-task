import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { AppConfig, ProxyMode, ProxySelectionStrategy } from './types.js';
import { ProxyConfigError } from './types.js';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_IP_ECHO_URL = 'https://api.ipify.org?format=json';

let cachedSecretData: Record<string, string> | null = null;
let secretsClient: SecretsManagerClient | null = null;

function getSecretsClient(): SecretsManagerClient {
  if (!secretsClient) {
    secretsClient = new SecretsManagerClient({});
  }
  return secretsClient;
}

export function resetConfigCache(): void {
  cachedSecretData = null;
  secretsClient = null;
}

export function setSecretsClientForTesting(client: SecretsManagerClient | null): void {
  secretsClient = client;
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new ProxyConfigError(`Invalid boolean configuration value: "${value}"`);
}

function parseInteger(
  value: string | undefined,
  defaultValue: number,
  name: string,
  minValue: number,
): number {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < minValue) {
    throw new ProxyConfigError(`Invalid ${name} value: expected integer >= ${minValue}`);
  }
  return parsed;
}

function parseProxyMode(value: string | undefined): ProxyMode {
  const mode = (value ?? 'rotating-gateway').trim().toLowerCase();
  if (mode === 'rotating-gateway' || mode === 'list') {
    return mode;
  }
  throw new ProxyConfigError(
    `Invalid PROXY_MODE "${value ?? ''}". Expected "rotating-gateway" or "list".`,
  );
}

function parseProxySelection(value: string | undefined): ProxySelectionStrategy {
  const strategy = (value ?? 'round-robin').trim().toLowerCase();
  if (strategy === 'round-robin' || strategy === 'random') {
    return strategy;
  }
  throw new ProxyConfigError(
    `Invalid PROXY_SELECTION "${value ?? ''}". Expected "round-robin" or "random".`,
  );
}

export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ProxyConfigError('Empty proxy URL entry in PROXY_URLS.');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ProxyConfigError('Malformed proxy URL in PROXY_URLS.');
  }
  if (!parsed.hostname) {
    throw new ProxyConfigError('Proxy URL is missing a hostname.');
  }
  const authority = withScheme.replace(/^[a-zA-Z]+:\/\//, '').split('/')[0] ?? '';
  const hostPart = authority.includes('@') ? (authority.split('@').pop() ?? '') : authority;
  const hasExplicitPort = /:\d+$/.test(hostPart);
  if (!parsed.port && !hasExplicitPort) {
    throw new ProxyConfigError('Proxy URL is missing a port.');
  }
  return parsed.toString();
}

export function parseProxyUrls(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => normalizeProxyUrl(item));
}

async function loadSecretEnv(secretId: string): Promise<Record<string, string>> {
  if (cachedSecretData) {
    return cachedSecretData;
  }

  const client = getSecretsClient();
  const response = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  const secretString = response.SecretString;

  if (!secretString) {
    throw new ProxyConfigError('AWS Secrets Manager secret has no SecretString.');
  }

  const trimmed = secretString.trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const normalized: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string') {
        normalized[key] = val;
      } else if (typeof val === 'number' || typeof val === 'boolean') {
        normalized[key] = String(val);
      }
    }
    cachedSecretData = normalized;
    return cachedSecretData;
  }

  cachedSecretData = { PROXY_URLS: trimmed };
  return cachedSecretData;
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  const secretId = env.PROXY_SECRET_ARN?.trim() || env.SECRETS_MANAGER_SECRET_ID?.trim();
  const secretValues = secretId ? await loadSecretEnv(secretId) : {};

  const getVal = (key: string): string | undefined => env[key] ?? secretValues[key];

  const rawProxyUrls = getVal('PROXY_URLS') ?? secretValues.proxyUrls;
  const proxyUrls = parseProxyUrls(rawProxyUrls);
  if (proxyUrls.length === 0) {
    throw new ProxyConfigError(
      'PROXY_URLS is required (via environment variable or AWS Secrets Manager).',
    );
  }

  const pageSizeRaw = getVal('TMVIEW_PAGE_SIZE')?.trim() || '30';
  const pageSizeNum = Number(pageSizeRaw);
  if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > 100) {
    throw new ProxyConfigError('TMVIEW_PAGE_SIZE must be an integer between 1 and 100.');
  }

  return {
    proxyUrls,
    proxyMode: parseProxyMode(getVal('PROXY_MODE')),
    proxySelection: parseProxySelection(getVal('PROXY_SELECTION')),
    sessionPriming: parseBoolean(getVal('SESSION_PRIMING'), true),
    tmviewTimeoutMs: parseInteger(getVal('TMVIEW_TIMEOUT_MS'), 8000, 'TMVIEW_TIMEOUT_MS', 500),
    ipEchoTimeoutMs: parseInteger(getVal('IP_ECHO_TIMEOUT_MS'), 4000, 'IP_ECHO_TIMEOUT_MS', 500),
    requestDeadlineMs: parseInteger(getVal('REQUEST_DEADLINE_MS'), 24000, 'REQUEST_DEADLINE_MS', 1000),
    minDelayMs: parseInteger(getVal('MIN_DELAY_MS'), 400, 'MIN_DELAY_MS', 0),
    retryBackoffMs: parseInteger(getVal('RETRY_BACKOFF_MS'), 500, 'RETRY_BACKOFF_MS', 0),
    wafRetryDelayMs: parseInteger(getVal('WAF_RETRY_DELAY_MS'), 2500, 'WAF_RETRY_DELAY_MS', 0),
    tmviewUserAgent: getVal('TMVIEW_USER_AGENT')?.trim() || DEFAULT_USER_AGENT,
    tmviewPageSize: String(pageSizeNum),
    tmviewNewPageSubsequent: parseBoolean(getVal('TMVIEW_NEW_PAGE_SUBSEQUENT'), false),
    rateLimitMaxRequests: parseInteger(
      getVal('RATE_LIMIT_MAX_REQUESTS'),
      30,
      'RATE_LIMIT_MAX_REQUESTS',
      1,
    ),
    rateLimitWindowMs: parseInteger(
      getVal('RATE_LIMIT_WINDOW_MS'),
      60000,
      'RATE_LIMIT_WINDOW_MS',
      1000,
    ),
    ipEchoUrl: getVal('IP_ECHO_URL')?.trim() || DEFAULT_IP_ECHO_URL,
  };
}
