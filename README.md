# TMview Lambda Search API

A Node.js + TypeScript AWS Lambda service (API Gateway HTTP API v2) exposing `GET /search` and `GET /health`, routing all outbound requests through a configurable HTTP proxy (`https-proxy-agent` + `node:https`).

## Endpoints

### `GET /search?q=<term>&page=<n>`
- **Query validation**:
  - `q` (required): trimmed, 1–100 characters.
  - `page` (optional, default `1`): integer `1..1000`.
  - Invalid inputs return `400` JSON `{ "error": "validation_error", "message": "..." }`.
- **Live upstream call**:
  - Makes one logical search request per incoming API request (`POST https://www.tmdn.org/tmview/api/search/results?translate=true`), with no caching and no stored fixtures.
  - When `SESSION_PRIMING=true`, performs `GET https://www.tmdn.org/tmview/` through the **same** proxy, stores `Set-Cookie` headers in an in-memory per-request cookie jar (never persisted, never hardcoded), waits `MIN_DELAY_MS`, and sends those cookies on the `POST`.
  - Fetches `egress_ip` from `api.ipify.org` through that same proxy session.
  - Returns:
    ```json
    {
      "query": "nike",
      "page": 1,
      "total_results": 15989,
      "count": 30,
      "results": [...],
      "egress_ip": "203.0.113.42",
      "fetched_live_at": "2026-12-02T10:00:00.000Z"
    }
    ```
  - If `page > totalPages` (or `totalPages === 0`), returns `results: []` and `count: 0` with the real `total_results`.
- **Gentle retry & rate limiting**:
  - At most **1 retry** with `RETRY_BACKOFF_MS` on `5xx` or network errors.
  - **Never** retries on `403` or `429` — returns `502` with a clear message instead.
  - Includes a per-Lambda-instance sliding-window rate limiter (`429` with `Retry-After`).

### `GET /health`
- Returns `200` `{"status":"ok","egress_ip":"<ip>"}`.
- Calls **only** the IP-echo service (`https://api.ipify.org?format=json`) through the proxy, never TMview.

## Project Structure

- `src/handler.ts` — API Gateway HTTP API v2 handler, route dispatch, parameter validation, error mapping.
- `src/tmviewClient.ts` — TMview session priming (`RequestCookieJar`), gentle pacing, POST call, 5xx/network single retry, 403/429 fail-fast.
- `src/mapper.ts` — Maps TMview `tradeMarks` records and builds the API response shape.
- `src/proxy.ts` — Proxy pool selection (`rotating-gateway` vs `list` per-request round-robin/random), `ProxyAgent` lifecycle, IP echo, credential redaction.
- `src/config.ts` — Environment and optional AWS Secrets Manager configuration loader.
- `src/rateLimiter.ts` — Per-instance sliding-window rate limiter.
- `src/types.ts` — Shared TypeScript interfaces and error types.
- `tests/` — Unit tests and test-only TMview sample fixture (`tests/fixtures/tmview-nike-sample.json`, never served at runtime).
- `template.yaml` / `samconfig.toml` — AWS SAM deployment for API Gateway HTTP API + Lambda (`nodejs22.x`, esbuild).

## Configuration

Copy `.env.example` to `.env` for local reference (do **not** commit `.env` or any proxy credentials).

| Variable | Default | Description |
| --- | --- | --- |
| `PROXY_URLS` | *(required unless secret)* | Comma-separated `user:pass@host:port` or `http(s)://user:pass@host:port` |
| `PROXY_SECRET_ARN` | `""` | Optional AWS Secrets Manager ARN/ID containing `PROXY_URLS` (JSON or string) |
| `PROXY_MODE` | `rotating-gateway` | `rotating-gateway` or `list` |
| `PROXY_SELECTION` | `round-robin` | `round-robin` or `random` (used when `PROXY_MODE=list`) |
| `SESSION_PRIMING` | `true` | `true` to prime WAF/session cookies per request via `GET /tmview/` |
| `TMVIEW_TIMEOUT_MS` | `15000` | Timeout per TMview HTTP call (ms) |
| `IP_ECHO_TIMEOUT_MS` | `5000` | Timeout for `api.ipify.org` call (ms) |
| `MIN_DELAY_MS` | `400` | Delay between priming GET and search POST (ms) |
| `RETRY_BACKOFF_MS` | `500` | Backoff before the single retry on 5xx/network error (ms) |
| `TMVIEW_USER_AGENT` | Desktop Chrome UA | Configurable `User-Agent` sent to TMview |
| `TMVIEW_PAGE_SIZE` | `30` | String `pageSize` sent to TMview |
| `TMVIEW_NEW_PAGE_SUBSEQUENT` | `false` | Value of `newPage` when `page > 1` (`page=1` always sends `true`) |
| `RATE_LIMIT_MAX_REQUESTS` | `30` | Max `/search` requests per instance window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window size (ms) |

## Scripts

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Deploy with AWS SAM

Pass `ProxyUrls` as a `NoEcho` parameter (no Secrets Manager monthly fee) or store `PROXY_URLS` in AWS Secrets Manager and pass `ProxySecretArn`.

```bash
npm run build
sam build
sam deploy --guided
```

After testing, remove all stack resources with:

```bash
sam delete --stack-name tmview-bridge --region ap-south-1
```
