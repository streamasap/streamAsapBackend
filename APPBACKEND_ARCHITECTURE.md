# StreamAsap AppBackend Architecture

This document describes the AppBackend implementation in this repository. It covers the request flow, route groups, source files, public functions, upstream MovieBox calls, and persistent state.

## 1. Service role and request flow

AppBackend is an Express service used by the Expo frontend. It provides authentication/profile endpoints and mediates movie catalog, search, details, playback, and download requests to the separately deployed MovieBox Stream service.

```text
Expo frontend
  └─ /api/*  → appBackend/index.js
       ├─ /auth/* → PostgreSQL users + Redis OTP/session state
       └─ movie routes → Redis catalog cache and/or MOVIEBOX_SERVICE_URL
                                  └─ MovieBox Stream FastAPI service
```

The app mounts `server/newroutes.js` at `/api`. PostgreSQL is accessed through Sequelize; Redis is used for OTP, session cache, and Top Picks cache. The MovieBox service base URL is read from process configuration by the relevant route modules.

At startup the server authenticates the PostgreSQL connection before listening. In development it runs `sequelize.sync({ alter: false })`. Shutdown closes the HTTP server and Sequelize connection.

## 2. Route groups and user flow

### Authentication and profile (`/api/auth`)

1. Frontend requests an OTP with phone information.
2. The user submits the OTP and device key. A first-time user is created in PostgreSQL after the device key is provided; returning users are checked against the registered device key.
3. A successful verification creates a JWT and writes a user session record to Redis.
4. Users can request a session transfer to a new device. The old device session is invalidated and the device binding is updated.
5. The frontend can validate a session and update profile or subscription status.

### Movie catalog and discovery (`/api/*`)

1. The frontend asks `/prefetchdatav1` for home data. AppBackend uses a Redis Top Picks cache when available; otherwise it fetches MovieBox source sections concurrently, normalizes/filters them, and returns hero, trending, and Top Picks data.
2. The frontend requests more category items from `/toppicksv1/:pill`; AppBackend builds a requested batch from cached or freshly fetched catalog data.
3. Search text uses `/searchmoviev1`, which calls the MovieBox service `/search` endpoint and extracts a normalized item list. The frontend genre path requests cached Global Hits from `/getToppicksv1`.

### Watch and downloads (`/api/*`)

1. The frontend loads title details from `/detailsv1/:id`; optional `seriesInfo=true` asks AppBackend to include episode metadata.
2. It requests playback resolution from `/streamv1/:id`, passing season, episode, quality, and resource options as needed.
3. Download info uses `/downloadInfov1/:id`. AppBackend handles movie, single-episode, and season-wide estimates by calling the MovieBox service.
4. `/downloadv1/:id` proxies the upstream download response to the frontend while preserving binary response headers.

## 3. HTTP API reference

All routes below are relative to `/api`. Error responses are JSON for JSON routes; download streaming returns the upstream binary body and selected headers.

| Method and path | Purpose | Inputs | Response / behavior | Frontend caller |
|---|---|---|---|---|
| `POST /auth/send-otp` | Generate and store a phone OTP. | JSON `phone`. | `{ success, message }`; OTP stored in Redis with a 5-minute TTL. | Login screen. |
| `POST /auth/verify-otp` | Verify OTP, create or load user, bind/check device, and issue JWT. | JSON `phone`, `code`, optional `deviceKey`, `country`. | Success includes `token`, `user`, `isNewUser`; may return `allowGenerateDeviceKey` or `transferRequired`. | Login screen. |
| `POST /auth/transfer-session` | Bind an account to another device and invalidate the former session. | JSON `phone`, `deviceKey`, optional `code`, `country`. | Session token and user on success. | Login/session transfer. |
| `GET /auth/validate-session` | Validate bearer JWT and device binding. | `Authorization: Bearer ...`, `x-device-key` header or `deviceKey` query. | `{ success, valid, subStatus }` or 401/500. | AuthContext. |
| `PATCH /auth/subscription-status` | Update a user's subscription status and cached session payload. | JSON `phone`, optional `subStatus`. | Success message and resulting status. | AuthContext. |
| `PATCH /auth/profile1` | Update user profile and cached session fields. | Profile JSON; route may use bearer token/session data. | Updated profile/session response. | Personalization and Edit Profile. |
| `GET /prefetchdatav1` | Build/return home catalog bundle. | Query `includeHero` (default true), `refresh` (`1`/`true`). | Hero, trending, Top Picks and counts, plus cache/source metadata. | `fetchPrefetchData()` / launch prefetch. |
| `GET /toppicksv1/:pill` | Return a Top Picks category batch. | Path `pill`; query `batch` (positive integer, default 2), `refresh`. | Category batch plus cache metadata. | `fetchTopPicksBatch()` / TopPicks. |
| `GET /getToppicksv1` | Return cached Global Hits list for search filtering. | None. | `{ success, source, data }`. | `fetchGlobalHitsTopPicks()` / Search. |
| `GET /searchmoviev1` | Search MovieBox content. | Query `q` (required), `page` (default 1). | `{ success, q, page, total, data }`. | `searchMoviesV1()` / Search. |
| `GET /detailsv1/:id` | Get title details and optionally series episodes. | Path `id`; query `seriesInfo`. | Detail payload and optional series information; partial failures can be reported. | `fetchDetailsV1()` / Watch. |
| `GET /streamv1/:id` | Resolve and normalize a stream response. | Path `id`; query season, episode, quality, resource and quality-first options. | Normalized stream fields from `formatStreamPayload()`. | `fetchStreamV1()` / Watch. |
| `GET /downloadInfov1/:id` | Calculate download size/format information. | Path `id`; quality and optional season, episode, series, single query flags. | Structured size and episode details. | `fetchDownloadInfoV1()` / download service. |
| `GET /downloadv1/:id` | Proxy media download from MovieBox Stream. | Path `id`; quality and optional season, episode, title. | Binary stream with selected content headers. | `buildDownloadV1Url()` / Expo FileSystem. |
| `GET /` (outside `/api`) | Simple service status response. | None. | `Server is running`. | Health/manual check. |

## 4. Source files

### Service entry and configuration

| File | Responsibility |
|---|---|
| `index.js` | Creates Express/HTTP server, enables CORS and JSON parsing, mounts `/api`, checks DB at startup, and handles graceful shutdown. |
| `config/db.js` | Creates Sequelize PostgreSQL connection using runtime configuration. |
| `config/models.js` | Defines and exports `User`, `Subscription`, and Sequelize. |
| `config/redis.js` | Creates Redis client and logs connection/error status. |
| `config/logger.js` | Configures and exports Winston logger. |
| `config/twilio.js` | Creates Twilio client from runtime configuration. Current OTP route comments indicate delivery integration is not wired there. |
| `server/newroutes.js` | Mounted API router; imports auth and feature helpers, validates query inputs, calls upstream provider, and formats HTTP responses. |

### Route feature modules

| File | Responsibility |
|---|---|
| `server/routes/auth.js` | OTP, registration/login-by-OTP, device/session transfer, session validation, subscription status, profile updates. |
| `server/routes/moviecatalogue.js` | Fetches catalog source sections, filters/normalizes home content, constructs hero/trending/Top Picks batches, and reads/writes the Redis Top Picks cache. |
| `server/routes/moviesearch.js` | Extracts the result list from different upstream search response envelope shapes. |
| `server/routes/detailsandepisodds.js` | Parses the `seriesInfo` query flag. |
| `server/routes/stream.js` | Normalizes upstream stream response fields, headers, subtitles, and playback metadata. |
| `server/routes/download.js` | Validates download parameters, queries download info, handles season/episode estimates, formats byte sizes, and proxies binary downloads. |
| `package.json` | Declares Node scripts and backend dependencies. `test` is currently a placeholder that exits with an error. |
| `package-lock.json` | Locks npm dependency versions. |
| `.gitignore` | Backend ignore rules. |

## 5. Exported functions and route helpers

| Function | Inputs | Returns / side effects | Used by |
|---|---|---|---|
| `prefetchCatalogue({ forceRefresh?, includeHero? })` | Cache refresh and hero inclusion options. | Promise of home catalog sections, counts, cache metadata; fetches MovieBox sections and Redis cache. | `GET /prefetchdatav1`. |
| `parseIncludeHero(raw)` | Query value. | Boolean; defaults to true for missing/unrecognized values. | `/prefetchdatav1` handler. |
| `resolveTopPickPill(pill)` | Category path string. | Canonical category name or null; supports aliases. | `buildTopPicksBatch()`, `getTopPicksPillBatch()`. |
| `buildTopPicksBatch(topPicks, options?)` | Category data and optional `pill`, `batch`, `limit`. | Object of category item batches. | `getTopPicksPillBatch()`. |
| `getTopPicksPillBatch({ pill?, batch?, limit?, forceRefresh? })` | Category, batch number, batch limit, refresh flag. | Promise of requested batch and cache/source metadata; may fetch MovieBox sections and Redis. | `GET /toppicksv1/:pill`. |
| `extractSearchItems(payload)` | Upstream payload. | Array from supported list/items envelope or empty array. | `/searchmoviev1`. |
| `parseSeriesInfo(raw)` | Query value. | Boolean for `true` or `1`; otherwise false. | `/detailsv1/:id`. |
| `formatStreamPayload(rawData)` | Raw upstream stream payload. | Normalized URL, headers, cookies/referer, subtitles, quality, episode, and codec fields. | `/streamv1/:id`. |
| `formatBytesSummary(rawBytes)` | Byte value/string/null. | `{ bytes, mb, mib }`, null values for invalid/non-positive sizes. | Download-info helpers and responses. |
| `extractEpisodeNumbersForSeason(payload, season)` | Episode service payload and target season. | Sequential episode-number array based on episode count. | Season-wide download-info calculation. |
| `fetchSingleDownloadInfo(id, options?)` | Subject ID; optional season, episode, quality. | Promise of normalized quality/season/episode/size/raw response; calls MovieBox Stream `/download-info/:id`. | `getDownloadInfo()`. |
| `getDownloadInfo({ id, season?, episode?, quality?, series?, single? })` | Subject and movie/series selection. | Promise of `{ statusCode, body }`; may call `/download-info/:id` and `/episodes/:id`. | `/downloadInfov1/:id`. |
| `proxyDownloadStream({ id, season?, episode?, quality?, title?, req, res })` | Subject ID, download options, Express request/response. | Streams provider response and copies allowed binary headers; calls MovieBox Stream `/download/:id`. | `/downloadv1/:id`. |

`startServer()` and `shutdown()` are private lifecycle functions in `index.js`; they connect/close Sequelize and start/close the HTTP server. Auth route handlers are declared inline in `auth.js` rather than exported as separate functions.

## 6. Upstream MovieBox Stream calls

| AppBackend operation | Upstream request | Purpose |
|---|---|---|
| Catalog prefetch and Top Picks batch | `GET {MOVIEBOX_SERVICE_URL}/{home,trending,western,asian,nollywood,anime}` | Retrieve source catalogs concurrently for home and category data. |
| Text search | `GET {MOVIEBOX_SERVICE_URL}/search?q=...&page=...` | Retrieve search page; AppBackend extracts the item list. |
| Details | `GET {MOVIEBOX_SERVICE_URL}/detail/:id` | Fetch title detail. |
| Series data | `GET {MOVIEBOX_SERVICE_URL}/episodes/:id` | Fetch episodes when requested or needed for series download estimates. |
| Playback | `GET {MOVIEBOX_SERVICE_URL}/stream/:id?...` | Resolve stream candidate(s); AppBackend formats the response. |
| Download metadata | `GET {MOVIEBOX_SERVICE_URL}/download-info/:id?...` | Fetch size/quality details. |
| Download bytes | `GET {MOVIEBOX_SERVICE_URL}/download/:id?...` | Proxy the binary media stream. |

## 7. Persistent state and storage

### PostgreSQL (Sequelize)

| Table/model | Stored fields / purpose |
|---|---|
| `users` / `User` | UUID, name, phone, email, join date, country, account status, subscription status, role, device key, last IP, and Sequelize timestamps. Phone and email are unique. |
| `subscriptions` / `Subscription` | UUID, user ID foreign key, date, subscription type/status, JSON details, and Sequelize timestamps. |

The `Subscription` model is defined, but the mounted routes inspected primarily update `User.subStatus`; a payment/subscription transaction flow is not exposed by the current route list.

### Redis

| Key pattern | TTL/use |
|---|---|
| `otp:<phone>` | OTP value, 5 minutes. |
| `pending_otp:<phone>` | OTP state for the first-time device-key step, 5 minutes. |
| `transfer_pending:<phone>` | Transfer verification state, 5 minutes. |
| `user:session:<userId>` | Cached user/session payload, 30 days. |
| `revoked_device:<deviceKey>` | Device transfer marker, 30 days. |
| `streamAsap:topPicks:v1` | Catalog Top Picks cache; TTL capped at 24 hours and aligned to the next Lagos midnight. |

### External services and in-memory state

- MovieBox catalog/search/details/stream/download data is fetched from the configured MovieBox Stream service; its source data is not stored in PostgreSQL by these routes.
- OTP and session records use Redis; account and profile fields use PostgreSQL.
- This AppBackend has no frontend-style AsyncStorage or local media storage.

## 8. Current boundaries and review notes

- The frontend should call the `/api` paths listed above.
- AppBackend route handlers use the configured MovieBox Stream base URL; AppBackend does not implement the provider protocol itself.
- The OTP handler stores a generated code in Redis, while the Twilio send call is currently only indicated in a comment in `auth.js`.
- The package `test` script is a placeholder and does not run an actual test suite.
- `server/newroutes.js` is the only API router mounted by `index.js`; other helper modules are used through its imports.


### Download diagnostics

The shared Winston logger emits messages only when `NODE_ENV=development` and
`APP_LOG_ENABLED=true`. Frontend logging is controlled separately in Expo config.

`prepareDownloadSubtitles` logs stream extraction results with the title ID,
season, episode, quality and subtitle paths. Remote URL queries are omitted.
The download route logs metadata and video requests separately. The metadata
handler logs the upstream stream request, response and returned subtitle count.
Extraction failures are logged with the request identifiers and status when available.

### Download subtitle metadata

`GET /api/downloadv1/:id` normally proxies the binary video. With
`metadataOnly=true&includeSubtitle=true`, it requests the matching
MovieBoxStream stream metadata using the supplied season, episode and quality.
`prepareDownloadSubtitles` returns JSON with `includeSubtitle`, `subtitles`
and `subtitleStatus` (available, none or unavailable). It does not call the
upstream video download endpoint. Missing subtitle metadata does not prevent
a later binary download. The frontend requests the binary response separately
with both flags omitted. Sending `includeSubtitle=true` without
`metadataOnly=true` returns a 400 response.
