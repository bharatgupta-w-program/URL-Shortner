const path = require('node:path');
const express = require('express');
const auth = require('./auth');
const authRouter = require('./routes/auth');
const linksRouter = require('./routes/links');
const redirectRouter = require('./routes/redirect');
const cache = require('./cache');
const rateLimiter = require('./rateLimiter');
const clickCounter = require('./clickCounter');
const { wantsHtml, renderStatusHtml } = require('./statusPage');

const app = express();
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

app.set('trust proxy', process.env.TRUST_PROXY === '1'); // only behind Nginx/LB, else req.ip is spoofable
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

// --- Health & Telemetry ---
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/health/cache', (req, res) => {
  const { hits, misses, errors } = cache.stats;
  res.json({ enabled: cache.enabled, hits, misses, errors,
             hitRatio: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null,
             rateLimit: rateLimiter.stats,
             clicks: clickCounter.stats });
});
// Protected manual flush trigger from the authenticated UI.
app.post('/health/flush', auth, async (req, res) => {
  res.json(await clickCounter.flushOnce());
});

// --- Static Assets ('static' is a reserved slug; block direct /static/*.html access) ---
app.use('/static', (req, res, next) => {
  if (/\.html?$/i.test(req.path)) return res.status(404).end();
  next();
}, express.static(PUBLIC_DIR, { index: false }));

// --- Public Auth Pages (/login, /signup, /logout) ---
function sendLoginOrRedirect(req, res) {
  if (auth.getSessionUser(req)) return res.redirect(302, '/');
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
}
app.get('/login', sendLoginOrRedirect);
app.get('/signup', sendLoginOrRedirect);
app.get('/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.redirect(302, '/login');
});

// --- Authenticated HTML Pages (redirect to /login if not signed in) ---
app.get('/', auth.requirePageAuth, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
app.get('/stats/:id', auth.requirePageAuth, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'stats.html'));
});

// --- JSON APIs & Public Short-Link Redirects ---
app.use('/api/auth', authRouter);
app.use('/links', linksRouter);   // every route inside linksRouter is protected by `auth`
app.use('/', redirectRouter);     // GET /:slug public redirect

// --- Fallback 404 for unknown multi-segment routes ---
app.use((req, res) => {
  if (wantsHtml(req)) {
    return res.status(404).type('html').send(renderStatusHtml({
      code: 404,
      title: 'Page not found',
      message: `Nothing lives at "${req.path}".`,
      skyProgress: '0.72',
    }));
  }
  res.status(404).json({ error: 'not found' });
});

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

module.exports = app;
