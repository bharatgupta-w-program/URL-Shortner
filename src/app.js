const express = require('express');
const linksRouter = require('./routes/links');
const redirectRouter = require('./routes/redirect');
const cache = require('./cache');
const rateLimiter = require('./rateLimiter');
const clickCounter = require('./clickCounter');

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === '1'); // only behind Nginx/LB, else req.ip is spoofable
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

app.get('/health', (req, res) => res.json({ ok: true }));
// Cache hit/miss counters since the server started (used by the benchmark for the hit ratio).
app.get('/health/cache', (req, res) => {
  const { hits, misses, errors } = cache.stats;
  res.json({ enabled: cache.enabled, hits, misses, errors,
             hitRatio: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null,
             rateLimit: rateLimiter.stats,
             clicks: clickCounter.stats });
});
app.use('/links', linksRouter);   // before /:slug; 'links' is also a reserved slug
app.use('/', redirectRouter);

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

module.exports = app;
