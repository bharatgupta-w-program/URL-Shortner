// End-to-end check of every caching rule in CACHE_SPEC.md.
// Run: npm run cache-check     (needs docker compose up -d; it will STOP and RESTART the Redis container)
//
// Each step prints PASS/FAIL. It starts its own server on port 3200.
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const Redis = require('ioredis');

const PORT = 3200;
const BASE = `http://localhost:${PORT}`;
const USER = { 'x-user-id': '99', 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}

// redirect: 'manual' = don't follow the 302, so we can see the status and Location header.
const visit = (slug) => fetch(`${BASE}/${slug}`, { redirect: 'manual' });
const api = (method, p, body) => fetch(BASE + p, { method, headers: USER, body: body && JSON.stringify(body) });

async function main() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
  const server = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env: { ...process.env, PORT: String(PORT), CACHE_ENABLED: '1', ALLOW_DEV_HEADER_AUTH: '1' },
    stdio: ['ignore', 'inherit', 'inherit'], cwd: path.join(__dirname, '..'),
  });
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) break; } catch {} await sleep(200); }

    const slug = 'chk' + Date.now().toString(36);   // unique slug per run
    const key = `link:v1:${slug}`;

    // 1. Negative caching: unknown slug -> 404, and a short-TTL {"s":"nf"} entry appears.
    let r = await visit(slug);
    await sleep(50); // cache write is fire-and-forget; give it a moment
    let ttl = await redis.ttl(key);
    check('unknown slug returns 404', r.status === 404, `got ${r.status}`);
    check('unknown slug is negatively cached (~60 s TTL)',
      (await redis.get(key)) === '{"s":"nf"}' && ttl > 0 && ttl <= 60, `ttl=${ttl}`);

    // 2. Creating the link must wipe the negative entry, so it works immediately.
    r = await api('POST', '/links', { url: 'https://8.8.8.8/first', customSlug: slug });
    const link = await r.json();
    check('create link', r.status === 201, `got ${r.status}`);
    check('create removed the negative cache entry', (await redis.exists(key)) === 0);

    // 3. Miss then hit.
    r = await visit(slug);
    await sleep(50);
    ttl = await redis.ttl(key);
    check('first visit redirects (miss -> DB)', r.status === 302 && r.headers.get('location') === 'https://8.8.8.8/first');
    check('link is cached with ~1 h TTL', ttl > 3500 && ttl <= 3600, `ttl=${ttl}`);
    const before = await (await fetch(BASE + '/health/cache')).json();
    r = await visit(slug);
    const after = await (await fetch(BASE + '/health/cache')).json();
    check('second visit is a cache HIT', after.hits === before.hits + 1 && r.status === 302);

    // 4. Update invalidates.
    r = await api('PATCH', `/links/${link.id}`, { url: 'https://8.8.8.8/second' });
    check('update link', r.status === 200, `got ${r.status}`);
    check('update deleted the cache entry', (await redis.exists(key)) === 0);
    r = await visit(slug);
    check('next visit uses the NEW url', r.headers.get('location') === 'https://8.8.8.8/second');

    // 5. Expiry caps the TTL.
    const soon = new Date(Date.now() + 30_000).toISOString();
    await api('PATCH', `/links/${link.id}`, { expiresAt: soon });
    await visit(slug);
    await sleep(50);
    ttl = await redis.ttl(key);
    check('TTL is capped at expires_at (<= 30 s)', ttl > 0 && ttl <= 30, `ttl=${ttl}`);
    await api('PATCH', `/links/${link.id}`, { expiresAt: null });

    // 6. Delete invalidates -> 410.
    await visit(slug);                          // make sure it's cached
    r = await api('DELETE', `/links/${link.id}`);
    check('delete link', r.status === 204, `got ${r.status}`);
    r = await visit(slug);
    check('after delete, visit returns 410 (not the cached redirect)', r.status === 410, `got ${r.status}`);

    // 7. Redis down -> fall back to Postgres, redirects keep working.
    console.log('      stopping Redis container ...');
    execFileSync('docker', ['stop', 'urlshort-redis'], { stdio: 'ignore' });
    await sleep(500);
    const t0 = Date.now();
    r = await visit('bench0001');
    const ms = Date.now() - t0;
    check('Redis DOWN: redirect still works via Postgres', r.status === 302, `got ${r.status}, ${ms} ms`);
    check('Redis DOWN: request did not hang (< 200 ms)', ms < 200, `${ms} ms`);
    const stats = await (await fetch(BASE + '/health/cache')).json();
    check('Redis DOWN: errors are counted', stats.errors > 0, `errors=${stats.errors}`);

    console.log('      starting Redis container again ...');
    execFileSync('docker', ['start', 'urlshort-redis'], { stdio: 'ignore' });
    await sleep(3000);                          // client reconnects on its own (retryStrategy)
    await visit('bench0002');
    await sleep(50);
    const h1 = (await (await fetch(BASE + '/health/cache')).json()).hits;
    await visit('bench0002');
    const h2 = (await (await fetch(BASE + '/health/cache')).json()).hits;
    check('Redis BACK: cache works again after reconnect', h2 === h1 + 1);
  } finally {
    server.kill();
    redis.disconnect();
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
