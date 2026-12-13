# Kinetic API Gateway: design decisions and their costs

Written 2026-12-12 against `main` at `2a4c047`. Scope: `src/gateway/`, `src/middleware/`, `src/app.js`, `src/server.js`, and the four test files in `tests/`. Every factual statement cites the source as `path:line`. When this document and the code disagree, the code wins (`docs/README.md:14`). Numbers below are code constants or arithmetic on them. None of them is a measurement.

## Decisions at a glance

1. The protected surface is off unless configured completely, and a bad configuration stops the process at boot (`src/gateway/config.js:5-18`, `src/app.js:24`, `src/app.js:58`).
2. A client is a static bearer token whose SHA-256 digest lives in server configuration, and the tenant comes from that configuration, never from the request (`src/gateway/auth.js:13-37`, `src/gateway/auth.js:62-66`).
3. Rate limiting is a fixed-window counter per tenant and client, held in process memory, applied after authentication (`src/gateway/rateLimit.js:9-41`, `src/gateway/router.js:41-42`).
4. Every upstream ambiguity fails closed: no score and no delivery event on timeout, bad shape, tenant mismatch, missing consent, or a non-null `deletedAt` (`src/gateway/router.js:44-88`).
5. Delivery runs inside the request with at most three attempts, and the response says plainly whether the destination returned 2xx (`src/gateway/delivery.js:24-50`, `src/gateway/router.js:134-147`).
6. Delivery records, idempotency keys, deletion tombstones and the delivery/deletion lock are process-local and capped (`src/gateway/store.js:8-13`).

Each decision is costed in the [trade-off table](#trade-off-table). The costs that are open gaps are listed in [Known limits](#known-limits).

## Context and non-goals

The service has two surfaces mounted in one Express app. Public `/api` routes serve fixture leads, accounts and campaigns plus an unauthenticated score calculator (`src/app.js:35-39`). Protected `/gateway/v1` is mounted only when a gateway configuration exists; otherwise every path under it returns `503 gateway_disabled` (`src/app.js:40-46`).

**This runs on synthetic data.** The public routes read in-memory fixtures from `src/data.js` (`src/routes/leads.js:2`, `src/routes/accounts.js:2`, `src/routes/campaigns.js:2`), and fixture contact emails use the reserved `.example` domain (`src/data.js:38`, `src/data.js:51`). The protected gateway has no named CRM source or destination. Its HTTP adapters have been exercised only against loopback mock servers inside the test suite (`tests/gateway.test.js:332-375`, `tests/gateway.test.js:377-433`); most gateway tests inject in-memory adapters directly (`tests/gateway.test.js:70-79`). In practice that means:

- There is no production traffic, so there are no latency, throughput, error-rate or capacity figures. Any timing in this document is an upper bound computed from timeout constants.
- The source record contract (`docs/integration-contract.md:29`) is a reference shape, not a mapping to any real CRM schema.
- A 2xx from the delivery destination proves HTTP acceptance by a mock, not a downstream write (`docs/integration-contract.md:74`).
- Consent and deletion fields are checked as data; the code cannot establish that consent was validly collected (`docs/privacy-lifecycle.md:13`).

Non-goals, consistent with the execution plan's own list (`docs/execplan-2026-09-29-gateway.md:18`): live CRM credentials, real lead ingestion, production deployment, shared or durable state, multi-instance coordination, edge protection for unauthenticated traffic, and delegated user authorization (OAuth, OIDC, JWT).

## Request path

The sequence below follows `POST /gateway/v1/deliveries`, the longest path. `GET /gateway/v1/leads/:id/score` is the same path through step 6 and then returns the score (`src/gateway/router.js:103-105`).

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as app.js middleware
  participant G as gateway router
  participant S as Source adapter
  participant M as In-memory store
  participant D as Delivery adapter
  C->>A: POST /gateway/v1/deliveries with Bearer token, Idempotency-Key and leadId
  A->>A: helmet, request ID, JSON parse (16 KB cap)
  A->>G: authenticate (token digest to client, tenant, scopes)
  G->>G: rate limit (tenant + client bucket)
  G->>G: scope deliveries write, validate body and key
  G->>M: tombstone check
  G->>S: GET lead (tenant path)
  G->>G: tenant, deletedAt, consent checks
  G->>S: GET linked account
  G->>G: input validation, tombstone re-check, score
  G->>M: reserve idempotency record (or return existing)
  G->>D: send signed event (up to 3 attempts)
  D-->>G: delivered or failed
  G->>M: update record, release lock
  G-->>C: 201 delivered, or 502 delivery_failed with deliveryId
```

1. `helmet()` sets security headers (`src/app.js:29`). The request logger generates a fresh UUID, stores it on the request and returns it as `X-Request-Id`; an inbound `X-Request-Id` is ignored (`src/middleware/requestLog.js:17-19`). The JSON parser caps bodies at 16 KB (`src/app.js:31`).
2. The gateway router runs authentication and then the rate limiter for every path under `/gateway/v1` (`src/gateway/router.js:41-42`).
3. Each route then requires its own scope: `scores:read`, `deliveries:write`, `deliveries:read`, or `leads:delete` (`src/gateway/router.js:103`, `src/gateway/router.js:107`, `src/gateway/router.js:153`, `src/gateway/router.js:159`).
4. The delivery handler accepts a body with exactly one key, `leadId`, and an `Idempotency-Key` of 8 to 128 characters from `[A-Za-z0-9._-]` (`src/gateway/router.js:108-116`).
5. `linkedScore` checks the local tombstone, reads the lead by tenant and ID, requires the returned `id` and `tenantId` to match, treats any `deletedAt` other than `null` as deleted, validates consent against the current clock, reads the linked account with the same tenant check, validates numeric and signal inputs, and re-checks the tombstone before scoring (`src/gateway/router.js:44-100`).
6. The store reserves a record keyed by a digest of tenant, client and idempotency key, or returns the existing record for a replay (`src/gateway/router.js:118-126`, `src/gateway/store.js:49-75`).
7. The delivery adapter sends a minimal event (IDs, score, tier, model version, timestamp) with an HMAC-SHA256 signature (`src/gateway/router.js:128-136`, `src/gateway/delivery.js:17-38`).
8. The router records the result, releases the lead lock in a `finally` block, and responds 201 or 502 (`src/gateway/router.js:140-150`).
9. Any thrown error reaches the shared JSON error handler (`src/app.js:54`). Express 5 forwards rejected promises from the async handlers (`package.json:33`, `src/gateway/router.js:103-104`).

## Authentication

**Where credentials come from.** `loadGatewayFromEnv` reads `GATEWAY_CLIENTS_JSON` once at startup and requires it to parse as a non-empty array (`src/gateway/config.js:10-18`). Each entry must have a non-empty `id`, a `tenantId` matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, a 64-hex-character SHA-256 `tokenHash`, and an array of non-empty string scopes; anything else throws (`src/gateway/auth.js:13-23`). Two entries with the same digest also throw (`src/gateway/auth.js:25-29`). Configuration holds digests only, never plaintext tokens (`.env.example:6`). The upstream source credential and the delivery signing secret are separate variables (`src/gateway/config.js:6`, `src/gateway/config.js:21-22`); the inbound client token is never sent upstream (`src/gateway/source.js:25`, `tests/gateway.test.js:417-418`).

**What is checked.** The `Authorization` header must match `^Bearer ([^\s]{1,2048})$`, case-insensitive on the scheme (`src/gateway/auth.js:41`). The token is hashed with SHA-256 (`src/gateway/auth.js:47`).

**How comparison is done.** The supplied digest is compared with `crypto.timingSafeEqual` against every configured digest, with no early return on a match (`src/gateway/auth.js:50-55`). Both sides are 32-byte SHA-256 digests (`src/gateway/auth.js:34`, `src/gateway/auth.js:47`), so the equal-length requirement of `timingSafeEqual` always holds. Comparison time grows with the number of configured clients, not with how much of the token matches.

**What identity results.** A match sets a frozen `req.gatewayClient` of `{ id, tenantId, scopes }` (`src/gateway/auth.js:62-66`). Every source lookup uses that `tenantId` (`src/gateway/router.js:45`); a tenant header in the request has no effect (`tests/security-controls.test.js:50-57`, `tests/gateway.test.js:133-135`).

**What a failed check returns.** A missing, malformed or unknown token returns HTTP 401 with header `WWW-Authenticate: Bearer` and body `{"error":{"code":"unauthorized","message":"Authentication is required."}}` (`src/gateway/auth.js:42-44`, `src/gateway/auth.js:57-60`, `src/middleware/errorHandler.js:14`, `src/middleware/errorHandler.js:19-23`). Missing and wrong tokens produce the same response. A valid token without the route's scope returns 403 `forbidden`, "Insufficient scope." (`src/gateway/auth.js:81-83`).

**What it does not do.** Tokens have no expiry, audience or issuer. Rotation means changing `GATEWAY_CLIENTS_JSON` and restarting, because the variable is parsed once when the module loads (`src/gateway/config.js:12`, `src/app.js:58`). There is no revocation list, lockout, or attempt counter. The `WWW-Authenticate` header carries no `error` parameter (`src/gateway/auth.js:43`).

## Rate limiting

**Algorithm.** Fixed-window counter. A bucket stores `count` and `resetAt`; when the clock reaches `resetAt`, the bucket is replaced with a fresh one (`src/gateway/rateLimit.js:26-30`). A request is allowed while `count < max` and then increments the count (`src/gateway/rateLimit.js:32-41`).

**Key.** `JSON.stringify([tenantId, clientId])` from the authenticated client (`src/gateway/rateLimit.js:25`). It is per client within a tenant. It is not per IP, per token string, or per route.

**Limits and where they are set.** Defaults are `windowMs = 60_000` and `max = 60` (`src/gateway/rateLimit.js:1`). The router accepts a `rateLimit` option (`src/gateway/router.js:32`, `src/gateway/router.js:42`), but `loadGatewayFromEnv` does not set one (`src/gateway/config.js:19-24`). A deployment configured from environment variables therefore always runs at 60 requests per 60 seconds per client. Tests override the values directly (`tests/gateway.test.js:256`, `tests/security-controls.test.js:27`).

**Position in the chain.** The limiter runs after authentication (`src/gateway/router.js:41-42`), so unauthenticated requests are never counted. It runs before the route-level scope check (`src/gateway/router.js:103`), so a request rejected with 403 still consumes quota.

**Storage.** A `Map` inside the limiter closure (`src/gateway/rateLimit.js:9`). The limiter does not use `src/gateway/store.js`; that module holds delivery, idempotency, tombstone and lock state (`src/gateway/store.js:9-13`). Bucket keys come only from authenticated clients (`src/gateway/rateLimit.js:12`, `src/gateway/rateLimit.js:25`), so the map is bounded by the number of configured clients.

**More than one instance.** Each process holds its own map. With N instances behind a load balancer, a client can receive up to N times `max` per window, and a restart resets every counter (inferred from `src/gateway/rateLimit.js:9`; nothing in `src/` coordinates instances).

**Response on limit.** HTTP 429, code `rate_limited`, message "Rate limit exceeded.", and `Retry-After` set to the whole seconds until reset, at least 1 (`src/gateway/rateLimit.js:32-37`). That header is the only one the limiter sets. No `RateLimit-*` or `X-RateLimit-*` headers appear on any response (`src/gateway/rateLimit.js:11-42`). The OpenAPI contract documents `Retry-After` (`docs/openapi.yaml:487-497`).

**Defensive paths.** A request reaching the limiter without `gatewayClient` gets 401 (`src/gateway/rateLimit.js:12-18`). A non-finite clock value raises a plain error that the error handler turns into 500 `internal_error` (`src/gateway/rateLimit.js:20-23`, `src/middleware/errorHandler.js:2`, `src/middleware/errorHandler.js:10-15`). Both fail closed.

## Failure modes

Open or closed is judged from the lead's side: fail closed means no score is returned and no event is sent.

### Upstream source (`src/gateway/source.js`, `src/gateway/http.js`)

| Failure | Behavior | Open or closed | Why |
| --- | --- | --- | --- |
| Transport error or timeout | `fetchWithTimeout` maps an aborted signal to 504 `upstream_timeout` and any other fetch failure to 502 `upstream_unavailable` (`src/gateway/http.js:20-30`). GET retries once at once, with no delay; DELETE does not retry (`src/gateway/source.js:18-29`). | Closed | A score built from a partial read could ignore withdrawn consent. |
| `429` or `5xx` | GET retries once (`src/gateway/source.js:36-39`); a non-2xx on the last attempt becomes 502 `upstream_unavailable` (`src/gateway/source.js:40-43`). | Closed | Same reason. |
| `404` or `410` | Adapter returns `null` (`src/gateway/source.js:32-35`); router returns 404 `not_found` for a lead or linked account (`src/gateway/router.js:51-53`, `src/gateway/router.js:70-72`). | Closed | Unavailable records are not scored. |
| Wrong content type, body over 65,536 bytes, or invalid JSON | 502 `upstream_invalid_response` (`src/gateway/http.js:33-62`). | Closed | Bounds memory use and rejects unparseable data. |
| Record valid JSON but wrong shape or tenant | Tenant or ID mismatch returns 404 (`src/gateway/router.js:51-53`, `src/gateway/router.js:70-72`); bad numeric or signal fields return 502 `upstream_invalid_response` (`src/gateway/router.js:79-85`). | Closed | Cross-tenant data is never scored. |
| Redirect | `redirect: "error"` makes fetch reject, which becomes 502 `upstream_unavailable` (`src/gateway/http.js:24`, `src/gateway/http.js:29`). | Closed | The configured origin is the only allowed host. |
| Consent missing, wrong purpose, recorded in the future, or expired | 403 `consent_required` (`src/gateway/router.js:63-67`). | Closed | Consent is a precondition for scoring. |
| `deletedAt` not `null` (including absent) | Local tombstone written, then 410 `lead_deleted` (`src/gateway/router.js:54-57`). | Closed | An absent field is treated as deleted. |
| Clock not finite | 503 `clock_unavailable` (`src/gateway/router.js:59-62`). | Closed | Consent expiry cannot be checked without a clock. |

Per-attempt timeout is 2,000 ms by default, bounded to 100 to 10,000 ms (`src/gateway/source.js:4`, `src/gateway/source.js:7-9`). The environment path does not pass a timeout (`src/gateway/config.js:21`). The score path makes two sequential source reads (`src/gateway/router.js:50`, `src/gateway/router.js:69`), so the computed upper bound before the gateway gives up is 2 reads × 2 attempts × 2,000 ms, about 8 seconds. That figure is arithmetic, not a measurement.

### Delivery (`src/gateway/delivery.js`, `src/gateway/http.js`)

| Failure | Behavior | Open or closed | Why |
| --- | --- | --- | --- |
| `429`, `5xx`, timeout, transport error | Retried up to `maxAttempts` (default 3, allowed 1 to 3) (`src/gateway/delivery.js:5`, `src/gateway/delivery.js:10-12`, `src/gateway/delivery.js:24-48`). | Closed | "Delivered" is reported only after a 2xx (`src/gateway/delivery.js:39`). |
| Other non-2xx | Terminal, `delivery_rejected`, no retry (`src/gateway/delivery.js:40-42`). | Closed | A 4xx is not expected to change on retry. |
| Unexpected exception inside the adapter | Rethrown (`src/gateway/delivery.js:44`); the router records `delivery_unavailable` with `attempts: 1` (`src/gateway/router.js:135-139`). | Closed | The send path cannot reach a "delivered" state by mistake. |
| All attempts exhausted | Record set to `failed` (`src/gateway/store.js:86-94`), response 502 `{"error":{"code":"delivery_failed",...},"deliveryId":...}` (`src/gateway/router.js:141-146`). | Closed | The caller gets a status ID to inspect (`src/gateway/router.js:153-157`). |

Backoff between attempts is linear, 25 ms × attempt number, with no jitter, and a destination `Retry-After` is ignored (`src/gateway/delivery.js:47`). Per-attempt timeout is 2,000 ms by default, bounded to 100 to 10,000 ms (`src/gateway/delivery.js:5`, `src/gateway/delivery.js:13-15`). Body, timestamp and signature are computed once and reused on every attempt (`src/gateway/delivery.js:18-20`), and the destination `Idempotency-Key` is the gateway's own `deliveryId`, not the client's key (`src/gateway/router.js:136`, `src/gateway/delivery.js:30`). The computed upper bound for one send is 3 × 2,000 ms + 25 ms + 50 ms = 6,075 ms. Added to the source bound, a single `POST /deliveries` can hold a connection for roughly 14 seconds; again arithmetic, not measured.

A replay with the same idempotency key returns the stored record, 202 while `pending` and 200 otherwise, without sending again (`src/gateway/router.js:124-126`). That includes a `failed` record (`tests/gateway.test.js:298-317`).

### Local store (`src/gateway/store.js`)

- Capacity: 1,000 delivery records and 1,000 tombstones per process by default (`src/gateway/store.js:8`). When full, new deliveries and new deletions return 503 `store_full` (`src/gateway/store.js:37-39`, `src/gateway/store.js:63-65`). Fail closed: the gateway refuses work it cannot track.
- Retention: delivery records older than 24 hours are purged lazily, only when `reserve` or `get` runs (`src/gateway/store.js:15-22`, `src/gateway/store.js:50`, `src/gateway/store.js:97`). Tombstones have no TTL (`src/gateway/store.js:40`).
- Conflicts: reusing a key for a different lead returns 409 `idempotency_conflict` (`src/gateway/store.js:56-60`). Deleting a lead with a delivery in flight in the same process returns 409 `delivery_in_progress` (`src/gateway/store.js:34-36`).
- Deletion order: the router writes the tombstone before calling the source DELETE (`src/gateway/router.js:163-164`). If the source call fails or returns 404, the tombstone stays (`src/gateway/router.js:165`), so local scoring and delivery remain blocked. Writing the tombstone also drops that lead's delivery records (`src/gateway/store.js:41-46`).

### Startup and configuration

Incomplete gateway variables or unparseable client JSON throw while `src/app.js` loads, so the process does not start (`src/gateway/config.js:7-18`, `src/app.js:24`, `src/app.js:58`). Invalid client entries throw when the router is built (`src/gateway/auth.js:14-23`, `src/gateway/router.js:41`). Source and delivery URLs must be HTTPS with no credentials, query or fragment (`src/gateway/http.js:10-15`); the environment path never enables the loopback HTTP exception used by tests (`src/gateway/config.js:21-22`). A signing secret shorter than 32 UTF-8 bytes throws (`src/gateway/delivery.js:7-9`). All fail closed by refusing to boot.

### Error envelope (`src/gateway/errors.js`, `src/middleware/errorHandler.js`)

`GatewayError` carries `statusCode`, `publicCode` and `publicMessage` (`src/gateway/errors.js:1-9`). The handler takes the status from `err.statusCode`, then `err.status`, then 500, and forces 413 for an oversized body (`src/middleware/errorHandler.js:2`). The code is `publicCode` if present; otherwise `internal_error` for any 5xx, `bad_request` for a JSON parse failure, `payload_too_large` for an oversized body, then `err.code`, then `not_found` or `bad_request` (`src/middleware/errorHandler.js:10-14`). The message follows the same order, with a generic 5xx message (`src/middleware/errorHandler.js:15-19`). The body is always `{ "error": { "code", "message" } }` (`src/middleware/errorHandler.js:21-23`). If headers were already sent, the error goes to Express's default handler (`src/middleware/errorHandler.js:4-6`). The 502 `delivery_failed` response is written by the router directly, in the same envelope plus `deliveryId` (`src/gateway/router.js:142-145`).

For 5xx this fails closed: internal messages and codes are replaced unless the error is a `GatewayError` with public fields (`tests/api.test.js:163`). For 4xx it trusts the thrower: a 4xx without public fields returns `err.message` verbatim (`src/middleware/errorHandler.js:19`).

### The one fail-open path

Logging. If the log sink throws, the request completes normally and only a fixed line goes to stderr (`src/middleware/requestLog.js:30-35`). The rationale is in the code comment: a logging failure must not take down a worker or expose request data (`src/middleware/requestLog.js:33`). Public `/api` is open by design, not by failure (`src/app.js:35-39`).

## Trade-off table

| Decision | Alternative considered | Why this one | What it costs | Revisit when |
| --- | --- | --- | --- | --- |
| Static bearer tokens, SHA-256 digests in env config (`src/gateway/auth.js:13-37`) | OAuth 2.0 client credentials or signed JWTs checked against an issuer | No identity provider to run for a synthetic reference; a leaked config exposes digests, not tokens | No expiry or audience; rotation needs a restart; unsalted SHA-256 protects only high-entropy tokens, and the gateway cannot check entropy from a digest | A client outside the repo owner needs access, or tokens must rotate without downtime |
| Tenant bound to the credential (`src/gateway/auth.js:62-66`) | Tenant in a header, checked against an allowlist per client | Removes the confused-deputy case where a valid client names another tenant | One token per client per tenant; a client spanning tenants needs several tokens | A real client legitimately operates across tenants |
| Fixed-window counter, in-process, keyed by tenant and client (`src/gateway/rateLimit.js:9-41`) | Sliding window or token bucket in a shared store, plus a per-IP limit at the edge | No dependency; deterministic tests through an injected clock (`tests/gateway.test.js:254-267`) | Up to 2 × `max` across a window boundary (property of fixed windows); N × `max` across N instances; not settable from env | More than one instance runs, or the gateway is reachable from the internet |
| Limiter after authentication (`src/gateway/router.js:41-42`) | Limit by client IP before authentication | The key comes from a verified identity, so no header can move a caller to another bucket | Failed-authentication traffic is unlimited at the app layer, and 16 KB bodies are parsed before auth (`src/app.js:31`) | Any public exposure; put an edge limit in front first |
| Fail closed on every upstream ambiguity (`src/gateway/router.js:44-88`) | Serve a cached or partial score when the source is slow | A score or event for a deleted or unconsented lead is worse than no answer | Gateway availability is capped by source availability; one GET retry only | A cache exists that carries consent and deletion state with it |
| Delivery inside the request, bounded retries (`src/gateway/router.js:134-147`) | Transactional outbox and a background worker | The caller gets a definite delivered or failed answer with no queue to run | A request can hold for about 14 s (computed); a crash mid-send loses the record; a client retry under a new key can duplicate downstream | A real destination, an SLA, or more than trivial volume |
| Process-local store with 1,000-entry caps and lazy 24 h TTL (`src/gateway/store.js:8-22`) | Shared durable store for idempotency, tombstones and locks | Bounded memory, nothing to provision | Lost on restart; not shared across replicas; tombstones never expire and fill at 1,000 | Any second instance, or any real deletion request |
| One timestamp and signature reused across attempts (`src/gateway/delivery.js:18-20`) | New timestamp and signature per attempt | The receiver verifies one signature and deduplicates one key | A receiver with a tight staleness window sees an older timestamp on later attempts, bounded by about 6 s | A receiver requires per-attempt freshness |
| Refuse to boot on bad config (`src/gateway/config.js:7-18`) | Start with the gateway disabled and log a warning | Misconfiguration is visible at deploy time, not at first request | One malformed client entry blocks every client and the public routes in the same process | Client lists change often enough to need hot reload |
| Public `/api` with no auth and open CORS beside the protected prefix (`src/app.js:35-46`) | One authenticated surface | Keeps the demo runnable with no credentials | Anyone can call `/api`; it must stay fixture-only (`docs/architecture.md:7`) | Any real record is proposed for `/api` |
| Generic 5xx messages, verbatim 4xx messages (`src/middleware/errorHandler.js:10-19`) | Allowlist of public codes and messages for every status | Few moving parts; gateway errors already carry public fields | Safety of 4xx bodies depends on every thrower | A dependency starts emitting 4xx errors with sensitive text |

## Known limits

Stated as of 2026-12-12. Item 1 has since been resolved; each open item is a candidate for its own change.

1. **Resolved 2026-12-12: the production dependency audit failed on the earlier lockfile.** `npm audit --omit=dev --audit-level=high` exited 1, reporting body-parser 2.3.0 (high, GHSA-27r3-jxmh-p828), proxy-addr 2.0.7 (critical, GHSA-jqcg-44mw-7w3h) and qs 6.16.0 (moderate, GHSA-6pq8-jhm2-2vcw), all transitive through express 5.2.1. PR #39 refreshed the lockfile to body-parser 2.4.0, proxy-addr 2.0.8 and qs 6.17.2, and the CI job that runs this command (`.github/workflows/ci.yml:65-66`) now passes. `src/` sets no `trust proxy` value, and the proxy-addr advisory concerns trust-subnet matching; exploitability here was not assessed.
2. **All gateway state lives in one process.** Rate buckets (`src/gateway/rateLimit.js:9`), delivery records, idempotency keys, tombstones and in-flight locks (`src/gateway/store.js:9-13`) are lost on restart and not shared across replicas. The delivery/deletion lock does not coordinate instances.
3. **Unauthenticated traffic is unprotected at the app layer.** The limiter runs after authentication (`src/gateway/router.js:41-42`), there is no per-IP limit, and JSON bodies up to 16 KB are parsed before authentication (`src/app.js:31`).
4. **Operational limits cannot be set from the environment.** Rate limit values (`src/gateway/config.js:19-24`), source and delivery timeouts and attempts (`src/gateway/config.js:21-22`), and store caps and TTL (`src/gateway/router.js:40`) all use code defaults in an env-configured deployment.
5. **Clients cannot see their quota.** Only `Retry-After` is sent, and only on 429 (`src/gateway/rateLimit.js:33`).
6. **The fixed window allows edge bursts** of up to twice `max` in a short interval spanning a reset (property of the algorithm in `src/gateway/rateLimit.js:26-41`).
7. **Tokens do not expire or rotate without a restart**, there is no revocation list, and digests are unsalted SHA-256 (`src/gateway/auth.js:47`, `src/gateway/config.js:12`).
8. **Tombstones never expire and cap at 1,000 per process.** After 1,000 distinct deletions, `DELETE` returns 503 `store_full` until restart (`src/gateway/store.js:37-39`).
9. **Delivery capacity is 1,000 records per 24-hour window per process**, after which new deliveries return 503 (`src/gateway/store.js:63-65`). Expiry runs as a full scan on every `reserve` and `get` (`src/gateway/store.js:15-22`).
10. **A failed delivery cannot be retried under the same key.** Replay returns the `failed` record (`src/gateway/router.js:124-126`). A new key creates a new `deliveryId`, which becomes the destination's `Idempotency-Key` (`src/gateway/router.js:136`). If the first attempt reached the destination but timed out, the destination cannot recognize the second as a duplicate.
11. **No reconciliation after a crash.** A process exit during `send` loses the pending record, while the destination may already hold the event. `src/server.js:1-7` has no shutdown handling, so a stop signal ends in-flight sends.
12. **Delivery is synchronous.** One request can hold for about 14 seconds at default timeouts (computed above, not measured). `src/server.js` sets no server timeouts of its own (`src/server.js:5-7`).
13. **Retries do not back off in a meaningful way.** Delivery waits 25 ms and 50 ms with no jitter and ignores `Retry-After` (`src/gateway/delivery.js:47`); the source GET retry is immediate (`src/gateway/source.js:27-39`).
14. **Attempt count can be wrong.** When the adapter throws an unexpected error, the router records `attempts: 1` regardless of how many attempts ran (`src/gateway/router.js:137-139`).
15. **Errors are not logged.** The error handler writes no log (`src/middleware/errorHandler.js:1-24`), so the cause of a 500 is not recorded anywhere. The request log holds only request ID, method, status, duration and route template (`src/middleware/requestLog.js:22-29`): no client or tenant ID, so abuse cannot be attributed to a client from logs. There are no metrics or traces.
16. **4xx messages pass through verbatim** when the error has no public fields (`src/middleware/errorHandler.js:19`).
17. **Consent is not re-checked at send time.** The source read and the send are separate steps (`src/gateway/router.js:117-136`), so a consent change between them is not seen. The integration contract records the same gap (`docs/integration-contract.md:86`).
18. **Public routes are open.** `/api` has no authentication, no rate limit and open CORS (`src/app.js:35-39`); Swagger UI at `/docs` is public (`src/app.js:33`).
19. **Several failure paths have no test.** A search of `tests/` on 2026-12-12 found no test for: `delivery_rejected`, delivery timeout, `store_full`, TTL purge, redirect rejection, HTTPS enforcement in `validateEndpoint`, `loadGatewayFromEnv`, `deletion_disabled`, `clock_unavailable`, the limiter's clock failure, the HTTP source adapter's DELETE path, or a 202 `pending` replay. The idempotency conflict test asserts the 409 status but not the `idempotency_conflict` code (`tests/gateway.test.js:292-293`).

## How it is tested

`npm test` runs `node --test` (`package.json:10`). CI runs it on Node 20, 22 and 24 (`.github/workflows/ci.yml:22-26`) and runs the production dependency audit separately (`.github/workflows/ci.yml:65-66`). Local run on 2026-12-12, Node 24.11.0: 36 tests, 36 passed, 0 failed.

| Control | Test |
| --- | --- |
| Gateway disabled without configuration returns 503 | `tests/gateway.test.js:112` "protected gateway is disabled without configuration" |
| Missing, non-Bearer, wrong and malformed tokens return 401 with `WWW-Authenticate: Bearer` | `tests/security-controls.test.js:38` "authentication fails closed for missing and invalid bearer tokens" |
| Tenant comes from the token, not a header | `tests/security-controls.test.js:50` "client identity and tenant come from configured token, not a request header" |
| Missing scope returns 403 | `tests/security-controls.test.js:59` "scope enforcement denies a valid token lacking the required scope" |
| Bad client config and duplicate digests throw before traffic | `tests/security-controls.test.js:67` "invalid auth configuration fails before accepting traffic" |
| Auth, scope and tenant-bound source lookups end to end; no contact fields in the score | `tests/gateway.test.js:127` "authentication, scopes, and tenant-bound source lookups fail closed" |
| Rate limit isolation, 429 body, `Retry-After`, reset | `tests/security-controls.test.js:73` "rate limit is isolated by configured client and tenant and returns Retry-After"; `tests/gateway.test.js:254` "rate limit is per authenticated client and tenant, with a reset and Retry-After" |
| Revoked, wrong-purpose, future and expired consent | `tests/gateway.test.js:153` "revoked, wrong-purpose, future, and expired consent prevent score and delivery" |
| Deletion suppresses score and delivery and calls tenant-bound DELETE | `tests/gateway.test.js:176` "deletion suppresses scoring and delivery and invokes tenant-bound upstream deletion" |
| Delivery/deletion lock in one process | `tests/gateway.test.js:193` "DELETE refuses an in-flight delivery, then succeeds after delivery settles"; `tests/gateway.test.js:221` "deletion suppression wins before a new delivery and prevents sending" |
| Idempotent replay, status private to tenant and client, key reuse conflict | `tests/gateway.test.js:269` "delivery is idempotent and status is private to the tenant and client" |
| Failed delivery reported as failure, observable, not resent on replay | `tests/gateway.test.js:298` "failed delivery is reported as failure and remains observable without a second send" |
| Source timeout produces no score or event | `tests/gateway.test.js:319` "source timeout does not produce a score or delivery event" |
| Real delivery adapter: 5xx retry, HMAC signature, no inbound credential or contact data | `tests/gateway.test.js:332` "real local delivery adapter retries 5xx and never forwards inbound credentials or contact data" |
| Weak signing secret rejected | `tests/gateway.test.js:120` "delivery adapter rejects a weak signing secret before sending" |
| Real source adapter: fixed tenant paths, own credential, retry, malformed JSON, timeout | `tests/gateway.test.js:377` "HTTP source adapter uses fixed tenant paths and its own credential, then handles retry, malformed JSON, and timeout" |
| 16 KB body cap returns 413 before delivery | `tests/gateway.test.js:435` "gateway rejects JSON bodies beyond 16 KB before delivery" |
| Logs and 404 bodies omit URL, query, body, token and contact canaries | `tests/gateway.test.js:448` "logs and 404 responses omit URL, query, body, bearer token, and contact canaries"; `tests/security-controls.test.js:91` "request logs and request IDs never include query, body, token, or spoofed ID" |
| Throwing log sink does not break the response | `tests/security-controls.test.js:112` "throwing log sink leaves the response intact and writes only a generic fallback" |
| 5xx envelope hides internal messages and codes | `tests/api.test.js:163` "unexpected server errors do not expose internal messages or codes" |
| Malformed JSON returns a stable 400 | `tests/api.test.js:104` "POST /api/score rejects missing and malformed JSON without exposing parser details" |
| Public linked score: traceable inputs, no contact fields, 404 on broken links | `tests/linked-score.test.js:22`, `tests/linked-score.test.js:54`, `tests/linked-score.test.js:60` |

Paths with no test are listed in [Known limits](#known-limits), item 19.
