const http = require('node:http');
const { performance } = require('node:perf_hooks');

const appPort = Number(process.env.LOAD_TEST_PORT || 5101);
const sourcePort = Number(process.env.LOAD_TEST_SOURCE_PORT || 5102);
const users = Math.max(1, Number(process.env.LOAD_TEST_USERS || 1000));
const connections = Math.max(
  1,
  Math.min(users, Number(process.env.LOAD_TEST_CONCURRENCY || 100)),
);
const agent = new http.Agent({ keepAlive: true, maxSockets: connections + 100 });

function request(port, method, route, body, headers = {}, timeoutMs = 30000, requestAgent = agent) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: route,
        method,
        agent: requestAgent,
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timed out: ${method} ${route}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function percentile(values, p) {
  if (values.length === 0) return null;
  return values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
}

function benchmarkIp(index) {
  const value = index + 1;
  const third = Math.floor(value / 254) % 254;
  const fourth = (value % 254) + 1;
  return `198.18.${third}.${fourth}`;
}

async function benchmark(name, count, route, method = 'GET', bodyFactory) {
  const phaseAgent = new http.Agent({ keepAlive: true, maxSockets: connections + 100 });
  const latencies = [];
  const statuses = new Map();
  const errors = [];
  const startedAt = performance.now();
  let next = 0;
  const concurrency = Math.min(count, connections);

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= count) return;
      const started = performance.now();
      try {
        const headers = method === 'POST' ? { 'X-Forwarded-For': benchmarkIp(index) } : {};
        const response = await request(
          appPort,
          method,
          route,
          bodyFactory ? bodyFactory(index) : undefined,
          headers,
          30000,
          phaseAgent,
        );
        latencies.push(performance.now() - started);
        statuses.set(response.status, (statuses.get(response.status) || 0) + 1);
        if (response.status < 200 || response.status >= 300) errors.push(`HTTP ${response.status}`);
      } catch (error) {
        latencies.push(performance.now() - started);
        errors.push(error.message);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  phaseAgent.destroy();
  const elapsedMs = performance.now() - startedAt;
  const sorted = latencies.sort((a, b) => a - b);
  return {
    name,
    requests: count,
    concurrency,
    elapsedMs: Math.round(elapsedMs),
    requestsPerSecond: Math.round((count * 1000) / elapsedMs),
    statusCounts: Object.fromEntries(statuses),
    errors: errors.length,
    errorSamples: [...new Set(errors)].slice(0, 5),
    latencyMs: {
      p50: Math.round(percentile(sorted, 0.5) || 0),
      p95: Math.round(percentile(sorted, 0.95) || 0),
      p99: Math.round(percentile(sorted, 0.99) || 0),
      max: Math.round(sorted.at(-1) || 0),
    },
  };
}

async function runMockSource() {
  let sourceRequests = 0;
  const source = http.createServer((req, res) => {
    if (req.url === '/__metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ searchRequests: sourceRequests }));
      return;
    }
    if (req.url?.startsWith('/find/')) {
      sourceRequests++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><main><p>No synthetic results</p></main></body></html>');
      }, 15);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve, reject) => {
    source.once('error', reject);
    source.listen(sourcePort, '127.0.0.1', resolve);
  });
  console.log(`Synthetic source listening at http://127.0.0.1:${sourcePort}`);
  console.log('Keep this process running while the API and benchmark are running.');

  const close = () => source.close(() => process.exit(0));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

async function runBenchmarks() {
  const health = await request(appPort, 'GET', '/health');
  if (health.status !== 200 || !health.body.includes('"redis":"connected"')) {
    throw new Error(`API/Redis is not ready: HTTP ${health.status} ${health.body}`);
  }

  console.log(`API under test: http://127.0.0.1:${appPort}`);
  console.log(`Requests per phase: ${users}; maximum in flight: ${connections}`);
  const reports = [];
  reports.push(await benchmark('health (Redis ping)', users, '/health'));
  reports.push(await benchmark('static home page', users, '/'));
  reports.push(await benchmark('queue metrics', users, '/media/jobs/queue/status'));
  reports.push(
    await benchmark('create async search jobs', users, '/media/jobs', 'POST', (index) => ({
      search: `load-test-${index}`,
      searchType: 'all',
    })),
  );

  const sourceMetrics = await request(sourcePort, 'GET', '/__metrics');
  console.log('\nLoad test measurements:');
  console.log(JSON.stringify(reports, null, 2));
  console.log(`Synthetic source metrics: ${sourceMetrics.body}`);
  const failures = reports.reduce((total, report) => total + report.errors, 0);
  if (failures > 0) {
    process.exitCode = 1;
    console.error(`Load test failed: ${failures} request(s) failed.`);
  }
  agent.destroy();
}

const mode = process.argv[2] || 'bench';
(mode === 'mock' ? runMockSource() : runBenchmarks()).catch((error) => {
  console.error(`Load test failed: ${error.stack || error.message}`);
  agent.destroy();
  process.exitCode = 1;
});
