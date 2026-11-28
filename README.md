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

## Configuration

See `.env.example` for source, Redis, queue, rate-limit, Swagger, and observability settings. Do not commit `.env` or real credentials.
