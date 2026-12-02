export type ProxyMode = 'rotating-gateway' | 'list';
export type ProxySelectionStrategy = 'round-robin' | 'random';

export interface AppConfig {
  proxyUrls: string[];
  proxyMode: ProxyMode;
  proxySelection: ProxySelectionStrategy;
  sessionPriming: boolean;
  tmviewTimeoutMs: number;
  ipEchoTimeoutMs: number;
  requestDeadlineMs: number;
  minDelayMs: number;
  retryBackoffMs: number;
  wafRetryDelayMs: number;
  tmviewUserAgent: string;
  tmviewPageSize: string;
  tmviewNewPageSubsequent: boolean;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  ipEchoUrl: string;
}

export interface TmviewRepresentative {
  fullName?: string;
}

export interface TmviewRawTrademark {
  ST13: string;
  tmName?: string;
  tmOffice?: string;
  tmOfficeURL?: string;
  tProtection?: string[];
  applicationNumber?: string;
  registrationNumber?: string;
  tradeMarkStatus?: string;
  niceClass?: number[];
  applicantName?: string[];
  applicationDate?: string;
  tradeMarkType?: string;
  registrationDate?: string;
  expirationDate?: string;
  markImageURI?: string;
  detailImageURI?: string;
  seniorityClaimed?: boolean;
  viennaCodes?: string[];
  oppositionPeriodStart?: string;
  oppositionPeriodEnd?: string;
  oppositionDeadLine?: string;
  representatives?: TmviewRepresentative[];
}

export interface TmviewApiResponse {
  tradeMarks: TmviewRawTrademark[];
  page: number;
  totalPages: number;
  totalResults: number;
}

export interface MappedTrademark {
  name: string | null;
  office: string | null;
  status: string | null;
  application_number: string | null;
  nice_classes: number[];
  applicant: string;
  application_date: string | null;
  st13: string;
  source_url: string | null;
}

export interface SearchApiResponse {
  query: string;
  page: number;
  total_results: number;
  count: number;
  results: MappedTrademark[];
  egress_ip: string;
  fetched_live_at: string;
}

export interface HealthApiResponse {
  status: 'ok';
  egress_ip: string;
}

export class ValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class RateLimitError extends Error {
  readonly statusCode = 429;
  readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface AttemptFailure {
  attempt: number;
  proxy_index: number;
  egress_ip: string | null;
  status: number | null;
  reason: string;
  support_id?: string;
}

export interface UpstreamErrorDetails {
  upstreamStatus?: number;
  bodySnippet?: string;
  supportId?: string;
  egressIp?: string;
  egressIpsTried?: string[];
  isNetworkOrTimeout?: boolean;
  attempts?: AttemptFailure[];
}

export class UpstreamError extends Error {
  readonly statusCode = 502;
  readonly upstreamStatus?: number;
  readonly bodySnippet?: string;
  readonly supportId?: string;
  readonly isNetworkOrTimeout: boolean;
  egressIp?: string;
  egressIpsTried?: string[];
  attempts?: AttemptFailure[];

  constructor(message: string, upstreamStatusOrDetails?: number | UpstreamErrorDetails) {
    super(message);
    this.name = 'UpstreamError';
    if (typeof upstreamStatusOrDetails === 'number') {
      this.upstreamStatus = upstreamStatusOrDetails;
      this.isNetworkOrTimeout = false;
    } else if (upstreamStatusOrDetails) {
      this.upstreamStatus = upstreamStatusOrDetails.upstreamStatus;
      this.bodySnippet = upstreamStatusOrDetails.bodySnippet;
      this.supportId = upstreamStatusOrDetails.supportId;
      this.egressIp = upstreamStatusOrDetails.egressIp;
      this.egressIpsTried = upstreamStatusOrDetails.egressIpsTried;
      this.isNetworkOrTimeout = Boolean(upstreamStatusOrDetails.isNetworkOrTimeout);
      this.attempts = upstreamStatusOrDetails.attempts;
    } else {
      this.isNetworkOrTimeout = false;
    }
  }
}

export class ProxyConfigError extends Error {
  readonly statusCode = 500;
  constructor(message: string) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}
