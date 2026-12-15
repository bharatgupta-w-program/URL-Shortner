// End-to-end verification of ABUSE_AND_CLICKS_SPEC.md:
//   1. Fixed Window vs Sliding Window rate limiters (proves the boundary-burst difference)
//   2. Per-user POST /links 429 + Retry-After header
//   3. Per-IP GET /:slug 429 + Retry-After header
//   4. Non-blocking Redis INCR + HINCRBY click counters (time, referrer, country, user-agent)
//   5. Periodic batch flush job -> Postgres + GET /links/:id/stats reading from Postgres
//
// Run: npm run abuse-check   (requires Docker Postgres + Redis running)
const { spawn } = require('node:child_process');
const path = require('node:path');
const { fixedWindow, slidingWindow } = require('../src/rateLimiter');
const { redis } = require('../src/redis');

const PORT = 3300;
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}

async function main() {
  if (redis.status !== 'ready') {
    await new Promise((resolve, reject) => {
      redis.once('ready', resolve);
      setTimeout(() => reject(new Error('Redis did not connect on localhost:6379')), 5000);
    });
  }

  // --- Part A: Direct algorithm test (Fixed Window vs Sliding Window at a window boundary) ---
  const tag = Date.now().toString(36);
  const baseBoundary = 1_800_000_000_000; // exact multiple of 60,000 ms (60 s window)
  const beforeBoundary = baseBoundary - 500; // 59.5 s into bucket N-1
  const afterBoundary = baseBoundary + 500;  // 0.5 s into bucket N (only 1 second later!)

  // 1) Fixed window: 5 requests at :59.5, then 5 more at :00.5 -> allows ALL 10 in 1 second!
  let fwAllowed = 0;
  for (let i = 0; i < 5; i++) {
    if ((await fixedWindow({ scope: 'test', id: 'u-' + tag, limit: 5, windowSec: 60, nowMs: beforeBoundary })).allowed) fwAllowed++;
  }
  const fw6thSameBucket = await fixedWindow({ scope: 'test', id: 'u-' + tag, limit: 5, windowSec: 60, nowMs: beforeBoundary });
  for (let i = 0; i < 5; i++) {
    if ((await fixedWindow({ scope: 'test', id: 'u-' + tag, limit: 5, windowSec: 60, nowMs: afterBoundary })).allowed) fwAllowed++;
  }
  check('Fixed Window blocks 6th request inside same window with Retry-After',
    !fw6thSameBucket.allowed && fw6thSameBucket.retryAfter >= 1, `retryAfter=${fw6thSameBucket.retryAfter}`);
  check('Fixed Window suffers 2x boundary burst (allows 10/5 across 1 s boundary)',
    fwAllowed === 10, `allowed=${fwAllowed}`);

  // 2) Sliding window: 5 requests at :59.5, then at :00.5 -> BLOCKS because rolling 60 s still has ~4.96!
  for (let i = 0; i < 5; i++) {
    await slidingWindow({ scope: 'test', id: 'u-' + tag, limit: 5, windowSec: 60, nowMs: beforeBoundary });
  }
  const swAfterBoundary = await slidingWindow({ scope: 'test', id: 'u-' + tag, limit: 5, windowSec: 60, nowMs: afterBoundary });
  check('Sliding Window stops boundary burst 1 s later + computes Retry-After',
    !swAfterBoundary.allowed && swAfterBoundary.retryAfter >= 1,
    `allowed=${swAfterBoundary.allowed}, retryAfter=${swAfterBoundary.retryAfter}s`);

  // --- Part B: Live HTTP server test (small limits + 1.5 s flush interval so test finishes fast) ---
  const server = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ALLOW_DEV_HEADER_AUTH: '1',
      RL_ENABLED: '1',
      RL_ALGO: 'sliding',
      RL_CREATE_LIMIT: '3',
      RL_CREATE_WINDOW_SEC: '60',
      RL_REDIRECT_LIMIT: '8',
      RL_REDIRECT_WINDOW_SEC: '60',
      CLICK_FLUSH_INTERVAL_MS: '1500', // 1.5 s flush timer for fast verification (30 s in prod .env)
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    cwd: path.join(__dirname, '..'),
  });

  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(BASE + '/health')).ok) break; } catch {}
      await sleep(200);
    }

    // Clear any prior localhost redirect rate-limit keys before testing HTTP endpoints.
    const oldKeys = await redis.keys('rl:*');
    if (oldKeys.length) await redis.del(...oldKeys);

    const userA = String(500000 + Math.floor(Math.random() * 100000));
    const userB = String(600000 + Math.floor(Math.random() * 100000));
    const createLink = (uid, customSlug) => fetch(`${BASE}/links`, {
      method: 'POST',
      headers: { 'x-user-id': uid, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://8.8.8.8/target', customSlug }),
    });

    // 3) Per-user link creation limit (3/min): 3 succeed (201), 4th returns 429 + Retry-After, User B still gets 201.
    const r1 = await createLink(userA, `rl1_${tag}`);
    const created = await r1.json();
    const r2 = await createLink(userA, `rl2_${tag}`);
    const r3 = await createLink(userA, `rl3_${tag}`);
    const r4 = await createLink(userA, `rl4_${tag}`);
    const rOtherUser = await createLink(userB, `rlb_${tag}`);

    check('POST /links allows first 3 creations for user A',
      r1.status === 201 && r2.status === 201 && r3.status === 201,
      `${r1.status},${r2.status},${r3.status}`);
    check('POST /links blocks 4th creation with 429 + Retry-After header',
      r4.status === 429 && Number(r4.headers.get('retry-after')) >= 1,
      `status=${r4.status}, Retry-After=${r4.headers.get('retry-after')}`);
    check('POST /links limit is per-user (user B is unaffected)',
      rOtherUser.status === 201, `status=${rOtherUser.status}`);

    // 4) Click counting in Redis (INCR + HINCRBY) BEFORE flush runs:
    // Make sure we test right after a flush boundary so we inspect Redis before the next 1.5 s tick.
    await sleep(1600);
    const visits = [
      { referer: 'https://www.google.com/search?q=shortener', 'cf-ipcountry': 'IN', 'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' },
      { referer: 'https://google.com/ news', 'cf-ipcountry': 'IN', 'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' },
      { referer: 'https://news.ycombinator.com/item?id=99', 'cf-ipcountry': 'US', 'user-agent': 'Mozilla/5.0 Firefox/132.0' },
      { 'x-country': 'DE', 'user-agent': 'curl/8.7.1' }, // direct referrer
    ];
    for (const headers of visits) {
      const vr = await fetch(`${BASE}/${created.slug}`, { redirect: 'manual', headers });
      if (vr.status !== 302) check('redirect returned 302', false, `got ${vr.status}`);
    }
    await sleep(80); // let non-blocking pipeline land in Redis

    const pendingTotal = await redis.get(`clicks:total:${created.id}`);
    const pendingDims = await redis.hgetall(`clicks:dim:${created.id}`);
    const today = new Date().toISOString().slice(0, 10);

    check('Redis INCR recorded pending total clicks = 4', pendingTotal === '4', `got ${pendingTotal}`);
    check('Redis HINCRBY recorded day, referrer, country, and user-agent buckets',
      pendingDims[`day:${today}`] === '4' &&
      pendingDims['ref:google.com'] === '2' &&
      pendingDims['ref:news.ycombinator.com'] === '1' &&
      pendingDims['ref:(direct)'] === '1' &&
      pendingDims['country:IN'] === '2' &&
      pendingDims['country:US'] === '1' &&
      pendingDims['country:DE'] === '1' &&
      pendingDims['ua:Chrome'] === '2' &&
      pendingDims['ua:Firefox'] === '1' &&
      pendingDims['ua:CLI'] === '1',
      JSON.stringify(pendingDims));

    // Before flush, Postgres still has 0 clicks!
    const preStats = await (await fetch(`${BASE}/links/${created.id}/stats`, {
      headers: { 'x-user-id': userA },
    })).json();
    check('Before batch flush, Postgres stats are 0 (proves DB was NOT hit on redirect)',
      preStats.totalClicks === 0, `totalClicks=${preStats.totalClicks}`);

    // 5) Wait for the periodic flush job to drain Redis -> Postgres.
    await sleep(1800);
    const afterFlushRedisTotal = await redis.get(`clicks:total:${created.id}`);
    check('Batch flush job drained Redis counter keys', afterFlushRedisTotal === null);

    const postStats = await (await fetch(`${BASE}/links/${created.id}/stats`, {
      headers: { 'x-user-id': userA },
    })).json();
    check('GET /links/:id/stats reads flushed totalClicks = 4 from Postgres',
      postStats.totalClicks === 4, `got ${postStats.totalClicks}`);
    check('GET /links/:id/stats returns daily, referrer, country, and userAgent breakdowns',
      postStats.last30Days.some((d) => d.day === today && d.clicks === 4) &&
      postStats.topReferrers[0]?.referrer === 'google.com' && postStats.topReferrers[0]?.clicks === 2 &&
      postStats.topCountries[0]?.country === 'IN' && postStats.topCountries[0]?.clicks === 2 &&
      postStats.topUserAgents[0]?.userAgent === 'Chrome' && postStats.topUserAgents[0]?.clicks === 2,
      JSON.stringify(postStats));

    // 6) Per-IP redirect rate limit (8/min): 4 already used above; 4 more succeed, 9th returns 429 + Retry-After.
    let lastStatus = 0;
    let retryHdr = null;
    for (let i = 0; i < 5; i++) {
      const rr = await fetch(`${BASE}/${created.slug}`, { redirect: 'manual' });
      lastStatus = rr.status;
      retryHdr = rr.headers.get('retry-after');
    }
    check('GET /:slug enforces per-IP rate limit with 429 + Retry-After',
      lastStatus === 429 && Number(retryHdr) >= 1,
      `status=${lastStatus}, Retry-After=${retryHdr}`);
  } finally {
    server.kill();
    redis.disconnect();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
