const express = require('express');
const pool = require('../db');
const cache = require('../cache');
const { redirectLimiter } = require('../rateLimiter');
const clickCounter = require('../clickCounter');
const { isValidSlugFormat } = require('../slug');
const { wantsHtml, renderStatusHtml } = require('../statusPage');

const router = express.Router();
// Diagnostic switch for benchmarks ONLY: CLICK_LOGGING=0 skips click counting,
// so we can isolate pure lookup speed if desired. Default: on.
const CLICK_LOGGING = process.env.CLICK_LOGGING !== '0';

// GET /:slug  (rate-limited per IP before touching cache or DB)
router.get('/:slug', redirectLimiter, async (req, res, next) => {
  try {
    const { slug } = req.params;
    if (!isValidSlugFormat(slug)) {
      if (wantsHtml(req)) {
        return res.status(404).type('html').send(renderStatusHtml({
          code: 404,
          title: 'Short link not found',
          message: `No short link matches "/${slug}". Check the URL for typos or create a new one.`,
          skyProgress: '0.68',
        }));
      }
      return res.status(404).json({ error: 'not found' });
    }

    // CACHE-ASIDE, step 1: ask Redis first. null = miss (or Redis down / cache disabled).
    let entry = await cache.get(slug);

    if (!entry) {
      // Step 2 (miss): single indexed lookup via the UNIQUE(slug) index.
      const { rows } = await pool.query(
        'SELECT id, target_url, expires_at, deleted_at FROM links WHERE slug = $1',
        [slug]
      );
      entry = cache.entryFromRow(rows[0]);
      // Step 3: remember the answer, INCLUDING "not found" (negative caching).
      cache.set(slug, entry);
    }

    if (entry.s === 'nf') {
      if (wantsHtml(req)) {
        return res.status(404).type('html').send(renderStatusHtml({
          code: 404,
          title: 'Short link not found',
          message: `The link "/${slug}" doesn't exist yet.`,
          skyProgress: '0.68',
        }));
      }
      return res.status(404).json({ error: 'not found' });
    }
    // Re-check expiry even on a cache hit, so a cached link can never outlive expires_at.
    if (entry.s === 'gone' || (entry.exp && Date.parse(entry.exp) <= Date.now())) {
      if (wantsHtml(req)) {
        return res.status(410).type('html').send(renderStatusHtml({
          code: 410,
          title: 'This sun has already set',
          message: `The short link "/${slug}" has expired or was deleted by its owner.`,
          skyProgress: '0.92',
        }));
      }
      return res.status(410).json({ error: 'link is no longer available' });
    }

    // Fire-and-forget Redis INCR + HINCRBY (flushed to Postgres every 30 s).
    // No Postgres write happens on the redirect path anymore!
    if (CLICK_LOGGING) clickCounter.recordClick(entry.id, req);

    // 302, not 301: browsers cache 301 permanently, so repeat clicks would skip us
    // (no analytics) and expiry/deletion would not take effect for them.
    res.set('Cache-Control', 'no-store');
    res.redirect(302, entry.url);
  } catch (e) { next(e); }
});

module.exports = router;
