# Development workflow

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`, then configure Redis and `MEDIA_SOURCE_URL`.
3. Start Redis with `npm run docker:redis` and the API with `npm run start:dev`.
4. Build with `npm run build` and run `npm test` while the API is available.

Search requests create BullMQ jobs. Discovery returns selectable candidates; processing fetches chosen details and episode playback sources. The UI uses the same `/media/jobs` API and listens for progress through server-sent events.

Keep the source origin configurable. When adding a compatible source, update its URL patterns in `src/infrastructure/scraping/parsers/` and add HTML fixtures to `scripts/verify-parsers.js`.
