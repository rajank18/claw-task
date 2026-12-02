import type {
  MappedTrademark,
  SearchApiResponse,
  TmviewApiResponse,
  TmviewRawTrademark,
} from './types.js';

function formatDateYmd(isoOrDate: string | undefined): string | null {
  if (!isoOrDate || typeof isoOrDate !== 'string') {
    return null;
  }
  const trimmed = isoOrDate.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (match) {
    return match[1]!;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString().slice(0, 10);
}

export function mapTrademark(raw: TmviewRawTrademark): MappedTrademark {
  const applicantList = Array.isArray(raw.applicantName)
    ? raw.applicantName.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : [];

  return {
    name: raw.tmName ?? null,
    office: raw.tmOffice ?? null,
    status: raw.tradeMarkStatus ?? null,
    application_number: raw.applicationNumber ?? null,
    nice_classes: Array.isArray(raw.niceClass) ? raw.niceClass : [],
    applicant: applicantList.join('; '),
    application_date: formatDateYmd(raw.applicationDate),
    st13: raw.ST13,
    source_url: raw.tmOfficeURL ?? null,
  };
}

export interface MapSearchResponseInput {
  query: string;
  requestedPage: number;
  upstream: TmviewApiResponse;
  egressIp: string;
  fetchedLiveAt?: string;
}

export function mapSearchResponse({
  query,
  requestedPage,
  upstream,
  egressIp,
  fetchedLiveAt = new Date().toISOString(),
}: MapSearchResponseInput): SearchApiResponse {
  const isBeyondTotalPages =
    upstream.totalPages === 0 || requestedPage > upstream.totalPages;

  const results = isBeyondTotalPages
    ? []
    : upstream.tradeMarks.map((item) => mapTrademark(item));

  return {
    query,
    page: requestedPage,
    total_results: upstream.totalResults,
    count: results.length,
    results,
    egress_ip: egressIp,
    fetched_live_at: fetchedLiveAt,
  };
}
