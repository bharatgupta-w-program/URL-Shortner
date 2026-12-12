// Benchmarks GET /:slug with autocannon.
//
// Usage:  npm run bench -- <label> [cache=0|1]
//   e.g.  npm run bench -- baseline cache=0
//         npm run bench -- cached   cache=1
//
// What it does:
//   1. Starts the server as a child process (so the server and benchmark run in one command).
//   2. Warm-up run (5 s, not recorded): lets Node's JIT optimise and fills the cache.
//   3. Measured run (20 s, 50 concurrent connections) hitting random slugs:
//      95% real seeded slugs, 5% unknown slugs (tests negative caching).
//   4. Prints req/s, p50/p95/p99 latency, status codes, cache hit ratio; saves JSON to bench/results/.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const autocannon = require('autocannon');

const label = process.argv[2] || 'run';
const cacheArg = (process.argv.find((a) => a.startsWith('cache=')) || '').split('=')[1];
const clicksArg = (process.argv.find((a) => a.startsWith('clicks=')) || '').split('=')[1];
const rlArg = (process.argv.find((a) => a.startsWith('rl=')) || '').split('=')[1];
const PORT = 3100; // separate port so it doesn't clash with a dev server on 3000
const BASE = `http://localhost:${PORT}`;
const CONNECTIONS = 50;
const DURATION = 20;
const SEEDED = 1000;
const UNKNOWN_SHARE = 0.05;

// Picks a random slug: mostly real ones, a few that don't exist.
function randomPath() {
  if (Math.random() < UNKNOWN_SHARE) return `/nope${Math.floor(Math.random() * 200)}`;
  return `/bench${String(Math.floor(Math.random() * SEEDED)).padStart(4, '0')}`;
}

// p-th percentile of a sorted array of numbers.
function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('server did not start');
}

// Reads hit/miss counters. Returns null if the endpoint doesn't exist (baseline code).
async function cacheStats() {
  try {
    const r = await fetch(`${BASE}/health/cache`);
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

function run(seconds, onResponse) {
  return new Promise((resolve, reject) => {
    const inst = autocannon({
      url: BASE,
      connections: CONNECTIONS,
      duration: seconds,
      // setupRequest runs before every request: we change the path each time.
      requests: [{ method: 'GET', setupRequest: (req) => ({ ...req, path: randomPath() }) }],
    }, (err, res) => (err ? reject(err) : resolve(res)));
    // responseTime is in ms. We record every one so we can compute an exact p95
    // (autocannon's built-in summary has p90 and p97.5, but not p95).
    if (onResponse) inst.on('response', (client, status, bytes, responseTime) => onResponse(status, responseTime));
  });
}

async function main() {
  // Disable per-IP rate limiting during load tests by default (all 50 connections share 127.0.0.1).
  const env = { ...process.env, PORT: String(PORT), RL_ENABLED: rlArg ?? '0' };
  if (cacheArg !== undefined) env.CACHE_ENABLED = cacheArg;
  if (clicksArg !== undefined) env.CLICK_LOGGING = clicksArg;

  const server = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env, stdio: ['ignore', 'inherit', 'inherit'], cwd: path.join(__dirname, '..'),
  });
  // --env-file does not override variables already set in env, so PORT/CACHE_ENABLED above win.

  try {
    await waitForServer();
    console.log(`warm-up 5 s ...`);
    await run(5);

    const before = await cacheStats();
    const latencies = [];
    const statuses = {};
    console.log(`measuring ${DURATION} s, ${CONNECTIONS} connections ...`);
    const res = await run(DURATION, (status, ms) => {
      latencies.push(ms);
      statuses[status] = (statuses[status] || 0) + 1;
    });
    const after = await cacheStats();

    latencies.sort((a, b) => a - b);
    let hitRatio = null;
    if (before && after) {
      const hits = after.hits - before.hits;
      const misses = after.misses - before.misses;
      hitRatio = { hits, misses, errors: after.errors - before.errors,
                   ratio: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null };
    }

    const summary = {
      label,
      cacheEnabled: env.CACHE_ENABLED ?? '(unset)',
    clickLogging: env.CLICK_LOGGING ?? '1',
      date: new Date().toISOString(),
      connections: CONNECTIONS,
      durationSec: DURATION,
      requestsPerSec: Math.round(res.requests.average),
      totalRequests: latencies.length,
      latencyMs: {
        p50: +percentile(latencies, 50).toFixed(2),
        p95: +percentile(latencies, 95).toFixed(2),
        p99: +percentile(latencies, 99).toFixed(2),
        max: +latencies[latencies.length - 1].toFixed(2),
      },
      statusCodes: statuses,
      socketErrors: res.errors,
      timeouts: res.timeouts,
      cache: hitRatio,
    };

    console.log('\n' + JSON.stringify(summary, null, 2));
    const dir = path.join(__dirname, 'results');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${label}-${summary.date.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(summary, null, 2));
    console.log(`saved ${path.relative(process.cwd(), file)}`);
  } finally {
    server.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
