# Source parsing guide

The source HTTP client uses `MEDIA_SOURCE_URL` as its origin. Search requests are built with `URL` and `URLSearchParams`:

- `/find/?word=<query>` searches all results.
- `type=movies`, `type=series`, and `type=episodes` select the matching result tab.
- `/selary/<slug>/` identifies a series detail page.
- Episode pages use a title slug and can link to `/watch/` for playback.

`SearchPageParser` extracts candidate cards and identifies series and episode results. `MediaDetailsParser` reads the work's cover and labeled metadata. For MySeed, the server resolves the watch sources to media file URLs. Plyr plays those files through `/media/stream` and tries sequential delivery when range requests stall during startup. `/media/playback` refreshes expired links from the original watch page.

Keep representative HTML fixtures in `scripts/verify-parsers.js`. They should cover lazy-loaded images, the result types, series episode lists, a watch-page link, and both iframe and direct-video playback. These fixtures allow parser changes to be checked without a network connection.

The image proxy only permits HTTPS hosts under the configured source domain suffix and blocks private or reserved DNS addresses. The video proxy has a separate host allowlist. If a source serves images from a separate CDN, add that exact trusted domain to the image proxy allowlist and test the redirect and DNS checks before enabling it.
