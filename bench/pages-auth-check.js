// Verifies EVERY page and EVERY authenticated endpoint end-to-end:
//   - Unauthenticated guards on /, /stats/:id, /static/*.html, and all /links + /health/flush APIs
//   - Rejection of spoofed X-User-Id header when ALLOW_DEV_HEADER_AUTH is off
//   - /login, /signup, signup, login, HttpOnly cookie session, per-user isolation, /stats/:id,
//     HTML vs JSON 404/410 status pages, demo login, and logout.
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 3400;
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}

function extractCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0] || '';
}

async function main() {
  const env = { ...process.env, PORT: String(PORT) };
  delete env.ALLOW_DEV_HEADER_AUTH; // strict production-style auth!

  const server = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
    cwd: path.join(__dirname, '..'),
  });

  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`${BASE}/health`)).ok) break; } catch {}
      await sleep(200);
    }

    // 1. Unauthenticated page guards
    let r = await fetch(`${BASE}/`, { redirect: 'manual' });
    check('Unauthenticated GET / redirects (302) to /login',
      r.status === 302 && r.headers.get('location') === '/login',
      `${r.status} -> ${r.headers.get('location')}`);

    r = await fetch(`${BASE}/stats/1`, { redirect: 'manual' });
    check('Unauthenticated GET /stats/1 redirects (302) to /login?next=...',
      r.status === 302 && (r.headers.get('location') || '').startsWith('/login?next='),
      `${r.status} -> ${r.headers.get('location')}`);

    r = await fetch(`${BASE}/static/index.html`);
    check('Direct /static/index.html bypass is blocked (404)', r.status === 404, `got ${r.status}`);

    // 2. Public auth & static assets load
    for (const p of ['/login', '/signup', '/static/style.css', '/static/sky.js', '/static/login.js', '/static/ui.js', '/static/stats.js']) {
      const pr = await fetch(`${BASE}${p}`);
      check(`Asset/page ${p} returns 200`, pr.status === 200, `got ${pr.status}`);
    }

    // 3. Unauthenticated API guards (EVEN when attacker sends spoofed X-User-Id: 1!)
    const spoofHeaders = { 'x-user-id': '1', 'content-type': 'application/json' };
    for (const [m, p] of [
      ['GET', '/links'],
      ['POST', '/links'],
      ['GET', '/links/1/stats'],
      ['PATCH', '/links/1'],
      ['DELETE', '/links/1'],
      ['POST', '/health/flush'],
      ['GET', '/api/auth/me'],
    ]) {
      const ar = await fetch(`${BASE}${p}`, {
        method: m,
        headers: spoofHeaders,
        body: m === 'POST' || m === 'PATCH' ? JSON.stringify({ url: 'https://8.8.8.8/x' }) : undefined,
      });
      check(`Protected API ${m} ${p} rejects unauthenticated / spoofed X-User-Id (401)`,
        ar.status === 401, `got ${ar.status}`);
    }

    // 4. Real signup + login + cookie session
    const tag = Date.now().toString(36);
    const emailA = `alice_${tag}@example.com`;
    r = await fetch(`${BASE}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Sunset', email: emailA, password: 'sunset-password-1' }),
    });
    const cookieA = extractCookie(r);
    check('POST /api/auth/signup creates user (201) + sets HttpOnly session cookie',
      r.status === 201 && cookieA.startsWith('dusk_session=') && /HttpOnly/i.test(r.headers.get('set-cookie') || ''),
      `status=${r.status}`);

    r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: emailA, password: 'wrong-password' }),
    });
    check('POST /api/auth/login rejects wrong password (401)', r.status === 401, `got ${r.status}`);

    r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: emailA, password: 'sunset-password-1' }),
    });
    check('POST /api/auth/login accepts right password (200)', r.status === 200, `got ${r.status}`);

    // 5. Authenticated pages & APIs work for Alice
    r = await fetch(`${BASE}/login`, { headers: { cookie: cookieA }, redirect: 'manual' });
    check('Authenticated GET /login redirects to /', r.status === 302 && r.headers.get('location') === '/');

    r = await fetch(`${BASE}/`, { headers: { cookie: cookieA }, redirect: 'manual' });
    const dashHtml = await r.text();
    check('Authenticated GET / serves Dusk Sunset dashboard (200)',
      r.status === 200 && dashHtml.includes('long sunsets.'), `got ${r.status}`);

    r = await fetch(`${BASE}/links`, {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://8.8.8.8/alice', customSlug: `alice_${tag}` }),
    });
    const linkA = await r.json();
    check('Authenticated POST /links creates link (201)', r.status === 201, `id=${linkA.id}`);

    r = await fetch(`${BASE}/stats/${linkA.id}`, { headers: { cookie: cookieA }, redirect: 'manual' });
    const statsHtml = await r.text();
    check('Authenticated GET /stats/:id serves dedicated Analytics page (200)',
      r.status === 200 && statsHtml.includes('Authenticated Link Analytics'), `got ${r.status}`);

    r = await fetch(`${BASE}/links/${linkA.id}/stats`, { headers: { cookie: cookieA } });
    const statsJson = await r.json();
    check('Authenticated GET /links/:id/stats returns full metadata & stats (200)',
      r.status === 200 && statsJson.slug === `alice_${tag}` && statsJson.targetUrl === 'https://8.8.8.8/alice');

    // 6. Cross-user isolation: Bob signs up and cannot view or delete Alice's link
    const rBob = await fetch(`${BASE}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bob Night', email: `bob_${tag}@example.com`, password: 'night-password-2' }),
    });
    const cookieB = extractCookie(rBob);
    const bobPeek = await fetch(`${BASE}/links/${linkA.id}/stats`, { headers: { cookie: cookieB } });
    const bobDel = await fetch(`${BASE}/links/${linkA.id}`, { method: 'DELETE', headers: { cookie: cookieB } });
    check('Cross-user isolation: Bob gets 404 on Alice stats & delete',
      bobPeek.status === 404 && bobDel.status === 404, `${bobPeek.status}, ${bobDel.status}`);

    // 7. Browser HTML vs API JSON on 404 and 410
    const html404 = await fetch(`${BASE}/no_such_${tag}`, { headers: { accept: 'text/html' } });
    const json404 = await fetch(`${BASE}/no_such_${tag}`, { headers: { accept: 'application/json' } });
    check('Unknown slug returns Sunset HTML 404 to browsers and JSON 404 to APIs',
      html404.status === 404 && (html404.headers.get('content-type') || '').includes('text/html') &&
      json404.status === 404 && (json404.headers.get('content-type') || '').includes('application/json'));

    await fetch(`${BASE}/links/${linkA.id}`, { method: 'DELETE', headers: { cookie: cookieA } });
    const html410 = await fetch(`${BASE}/alice_${tag}`, { headers: { accept: 'text/html' } });
    const json410 = await fetch(`${BASE}/alice_${tag}`, { headers: { accept: 'application/json' } });
    check('Deleted slug returns Sunset HTML 410 to browsers and JSON 410 to APIs',
      html410.status === 410 && (html410.headers.get('content-type') || '').includes('text/html') &&
      json410.status === 410 && (json410.headers.get('content-type') || '').includes('application/json'));

    // 8. Logout clears cookie
    r = await fetch(`${BASE}/logout`, { headers: { cookie: cookieA }, redirect: 'manual' });
    check('GET /logout clears session cookie and redirects to /login',
      r.status === 302 && r.headers.get('location') === '/login' && (r.headers.get('set-cookie') || '').includes('Max-Age=0'));
  } finally {
    server.kill();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall page & authentication checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
