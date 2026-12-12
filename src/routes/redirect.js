const crypto = require('node:crypto');
const express = require('express');
const pool = require('../db');
const cache = require('../cache');
const { isValidSlugFormat } = require('../slug');

const router = express.Router();
const IP_SALT = process.env.IP_SALT || 'dev-only-change-me';
// Diagnostic switch for benchmarks ONLY: CLICK_LOGGING=0 skips the analytics insert,
// so we can measure the read path (cache vs DB) on its own. Default: on.
const CLICK_LOGGING = process.env.CLICK_LOGGING !== '0';

const hashIp = (ip) => crypto.createHash('sha256').update(IP_SALT + (ip || '')).digest('hex');
const clip = (s, n) => (s ? String(s).slice(0, n) : null);

// GET /:slug
router.get('/:slug', async (req, res, next) => {
  try {
    const { slug } = req.params;
    if (!isValidSlugFormat(slug)) return res.status(404).json({ error: 'not found' });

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
      // Not awaited: the user doesn't wait for the cache write.
      cache.set(slug, entry);
    }

    if (entry.s === 'nf') return res.status(404).json({ error: 'not found' });
    // Re-check expiry even on a cache hit, so a cached link can never outlive expires_at.
    if (entry.s === 'gone' || (entry.exp && Date.parse(entry.exp) <= Date.now())) {
      return res.status(410).json({ error: 'link is no longer available' });
    }

    // Fire-and-forget: a slow/failed analytics insert must never block or break the redirect.
    if (CLICK_LOGGING) pool.query(
      'INSERT INTO clicks (link_id, referrer, user_agent, ip_hash) VALUES ($1, $2, $3, $4)',
      [entry.id, clip(req.get('referer'), 500), clip(req.get('user-agent'), 300), hashIp(req.ip)]
    ).catch((e) => console.error('click insert failed', e.message));

    // 302, not 301: browsers cache 301 permanently, so repeat clicks would skip us
    // (no analytics) and expiry/deletion would not take effect for them.
    res.set('Cache-Control', 'no-store');
    res.redirect(302, entry.url);
  } catch (e) { next(e); }
});

module.exports = router;
