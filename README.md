# Media Catalog Service

A NestJS service that searches a configurable media catalog, extracts movie and series metadata, and follows episode playback pages. The default source is `https://m.myseed.tv`; set `MEDIA_SOURCE_URL` to use another compatible source.

## Requirements

- Node.js 20 or newer
- Redis 7 or newer

## Local setup

```powershell
npm install
Copy-Item .env.example .env
npm run docker:redis
npm run start:dev
```

The API and web interface use port `5000` by default. Health is available at `/health`; Swagger is at `/api/docs` and uses the credentials in `.env`.

Set `MEDIA_SOURCE_URL` to the source site's origin. Redis can be configured with `REDIS_HOST` and `REDIS_PORT`, or with `REDIS_URL` for a managed Redis service.

## Search flow

Create an asynchronous search job:

```http
POST /media/jobs
Content-Type: application/json

{"search":"كوفيد 25","searchType":"series"}
```

`searchType` accepts `all`, `movies`, `series`, or `episodes`. The service searches `/find/?word=...` and passes the selected type as `type=...` when it is not `all`. Read the job at `/media/jobs/:id`, or subscribe to `/media/jobs/:id/events`. After discovery, submit selected candidate IDs to `/media/jobs/:id/start`.

The parser recognizes `/selary/.../` series pages, episode detail pages, and `/watch/` playback pages. Playback results can be direct video files, embedded players, or source watch pages.

## Development and verification

```powershell
npm run build
npm test
```

`npm test` runs parser fixtures and HTTP integration checks against a running server on `PORT` (default `5000`). Start Redis and the app first. The parser fixtures do not contact the external source.

For an isolated load run, build the app and start Redis with `npm run docker:redis`. Use three PowerShell terminals:

```powershell
# Terminal 1: synthetic source; leave running
node scripts/load-test-local.js mock

# Terminal 2: API; leave running
$env:PORT='5101'
$env:MEDIA_SOURCE_URL='http://127.0.0.1:5102'
$env:REDIS_URL='redis://127.0.0.1:6379'
$env:QUEUE_BYPASS_COOKIE_VALUE='local-load-test-only-secret'
$env:QUEUE_MAX_CONCURRENT_JOBS='20'
$env:SCRAPE_REQUESTS_PER_SECOND='5000'
$env:SENTRY_TRACES_SAMPLE_RATE='0'
node dist/main.js

# Terminal 3: benchmark
$env:LOAD_TEST_USERS='1000'
$env:LOAD_TEST_CONCURRENCY='100'
npm run test:load
```

The benchmark uses the local synthetic source and does not send test searches to the configured external source. `LOAD_TEST_USERS` is the request count for each phase; `LOAD_TEST_CONCURRENCY` sets the maximum in-flight requests (default `100`). Raise it to `250` or `1000` for a burst test when the load generator and API run on separate, adequately sized hosts.

## Configuration

See `.env.example` for source, Redis, queue, rate-limit, Swagger, and observability settings. Do not commit `.env` or real credentials.
