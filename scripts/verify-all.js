const assert = require('node:assert/strict');
const http = require('node:http');

const port = Number(process.env.PORT || 5000);
const host = process.env.TEST_HOST || '127.0.0.1';

function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method,
        headers: {
          ...(payload ? {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
          } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let responseBody = text;
          try { responseBody = JSON.parse(text); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: responseBody });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error(`Timed out: ${method} ${path}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const checks = [];
  const check = (condition, description) => {
    assert.ok(condition, description);
    checks.push(description);
    console.log(`PASS ${description}`);
  };

  const health = await request('GET', '/health');
  check(health.status === 200 && health.body?.status === 'ok', 'health endpoint returns OK');
  check(health.body?.redis === 'connected', 'health endpoint confirms Redis connectivity');

  const index = await request('GET', '/');
  check(index.status === 200 && index.body.includes('id="searchType"'), 'home page serves the media type selector');
  check(index.body.includes('value="episodes"'), 'home page offers the episode search filter');

  const appJs = await request('GET', '/app.js');
  check(appJs.status === 200 && appJs.body.includes('searchType'), 'browser client is served with typed search support');
  const styles = await request('GET', '/styles.css');
  check(styles.status === 200 && styles.body.includes('.search-type-select'), 'search filter styles are served');

  const watch = await request('GET', '/watch.html');
  check(watch.status === 200 && watch.body.includes('<video id="player"') && !watch.body.includes('<iframe'), 'watch page serves an HTML video element');
  const watchJs = await request('GET', '/watch.js');
  check(watchJs.status === 200 && watchJs.body.includes('new Plyr(video, opts)'), 'watch client initializes Plyr');
  const plyr = await request('GET', '/vendor/plyr/plyr.polyfilled.js');
  check(plyr.status === 200 && String(plyr.headers['content-type']).includes('javascript'), 'local player library is served');

  const docs = await request('GET', '/api/docs');
  check(docs.status === 401, 'Swagger documentation is protected by configured basic authentication');

  const queue = await request('GET', '/media/jobs/queue/status');
  check(queue.status === 200 && typeof queue.body === 'object', 'queue metrics endpoint responds');

  const badFilter = await request('POST', '/media/jobs', { search: 'كوفيد 25', searchType: 'unknown' });
  check(badFilter.status === 400, 'job API rejects unsupported media filters');

  const blockedStream = await request('GET', `/media/stream?url=${encodeURIComponent('https://video.example.invalid/sample.mp4')}`);
  check(blockedStream.status === 400, 'stream proxy rejects an unapproved host before connecting');

  const blockedPlayback = await request('GET', '/media/playback?url=' + encodeURIComponent('https://video.example.invalid/sample/watch/'));
  check(blockedPlayback.status === 400, 'playback refresh rejects a watch page outside the configured source');

  const blockedImage = await request('GET', `/media/proxy-image?url=${encodeURIComponent('https://images.example.invalid/poster.jpg')}`);
  check(blockedImage.status >= 400, 'image proxy rejects hosts outside the source allowlist');

  const created = await request('POST', '/media/jobs', { search: 'كوفيد 25', searchType: 'episodes' });
  check(created.status === 201 && created.body?.id, 'typed search job is created and queued');
  check(created.body?.searchType === 'episodes', 'created job retains the selected search type');

  const jobId = created.body.id;
  const snapshot = await request('GET', `/media/jobs/${jobId}`);
  check(snapshot.status === 200 && snapshot.body?.id === jobId, 'job snapshot can be read');

  const sseStatus = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port, path: `/media/jobs/${jobId}/events`, headers: { Accept: 'text/event-stream' } }, (res) => {
      const valid = res.statusCode === 200 && String(res.headers['content-type']).includes('text/event-stream');
      res.destroy();
      resolve(valid);
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('Timed out opening SSE stream')));
    req.end();
  });
  check(sseStatus, 'job event stream opens with the SSE content type');

  const deleted = await request('DELETE', `/media/jobs/${jobId}`);
  check(deleted.status === 200, 'job cancellation endpoint responds');

  console.log(`\nHTTP integration verification passed (${checks.length} checks).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
