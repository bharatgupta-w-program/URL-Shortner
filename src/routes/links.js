const express = require('express');
const pool = require('../db');
const auth = require('../auth');
const cache = require('../cache');
const { createLinkLimiter } = require('../rateLimiter');
const { randomSlug, isValidSlugFormat, isReserved } = require('../slug');
const { validateTargetUrl, ValidationError } = require('../urlValidator');

const router = express.Router();
const MAX_RETRIES = 5;
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const SELF_HOST = new URL(BASE_URL).hostname;

const isUniqueViolation = (e) => e.code === '23505' && e.constraint === 'links_slug_key';

async function insertLink({ slug, targetUrl, userId, expiresAt }) {
  const { rows } = await pool.query(
    `INSERT INTO links (slug, target_url, user_id, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id, slug, target_url, user_id, created_at, expires_at`,
    [slug, targetUrl, userId, expiresAt]
  );
  // CACHE: someone may have visited this slug before it existed, leaving a
  // negative "not found" entry in Redis. Wipe it so the new link works immediately.
  await cache.invalidate(slug);
  return rows[0];
}

const present = (l) => ({
  id: l.id, slug: l.slug, shortUrl: `${BASE_URL}/${l.slug}`,
  targetUrl: l.target_url, createdAt: l.created_at, expiresAt: l.expires_at,
});

// POST /links  { url, customSlug?, expiresAt? }
// auth runs first (sets req.userId), then createLinkLimiter enforces per-user limit.
router.post('/', auth, createLinkLimiter, async (req, res, next) => {
  try {
    const { url, customSlug, expiresAt } = req.body || {};
    const targetUrl = await validateTargetUrl(url, { selfHost: SELF_HOST });

    let expires = null;
    if (expiresAt != null) {
      expires = new Date(expiresAt);
      if (Number.isNaN(expires.getTime()) || expires <= new Date()) {
        return res.status(400).json({ error: 'expiresAt must be a future ISO date' });
      }
    }

    if (customSlug != null) {
      if (!isValidSlugFormat(customSlug)) {
        return res.status(400).json({ error: 'customSlug must be 3-32 chars of A-Z a-z 0-9 _ -' });
      }
      if (isReserved(customSlug)) {
        return res.status(400).json({ error: 'customSlug is reserved' });
      }
      try {
        const link = await insertLink({ slug: customSlug, targetUrl, userId: req.userId, expiresAt: expires });
        return res.status(201).json(present(link));
      } catch (e) {
        if (isUniqueViolation(e)) return res.status(409).json({ error: 'slug already taken' });
        throw e;
      }
    }

    // Random slug: let the UNIQUE index arbitrate; retry on collision.
    // (No SELECT-then-INSERT: that has a race between the check and the insert.)
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const link = await insertLink({ slug: randomSlug(), targetUrl, userId: req.userId, expiresAt: expires });
        return res.status(201).json(present(link));
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
      }
    }
    return res.status(503).json({ error: 'could not allocate a slug, try again' });
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    next(e);
  }
});

// GET /links  ?limit=20&before=<id>   (keyset pagination, newest first)
router.get('/', auth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const before = /^\d+$/.test(req.query.before || '') ? req.query.before : null;
    const { rows } = await pool.query(
      `SELECT id, slug, target_url, created_at, expires_at
         FROM links
        WHERE user_id = $1 AND deleted_at IS NULL
          AND ($2::bigint IS NULL OR id < $2::bigint)
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [req.userId, before, limit]
    );
    res.json({ items: rows.map(present), nextBefore: rows.length === limit ? rows[rows.length - 1].id : null });
  } catch (e) { next(e); }
});

// GET /links/:id/stats  (reads Postgres counters flushed from Redis every 30 s)
router.get('/:id/stats', auth, async (req, res, next) => {
  try {
    if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: 'not found' });
    const link = await pool.query(
      'SELECT id, slug, target_url, created_at, expires_at, total_clicks FROM links WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
      [req.params.id, req.userId]
    );
    // 404 (not 403) for other people's links: don't reveal that the id exists.
    if (!link.rows[0]) return res.status(404).json({ error: 'not found' });

    const cutoffDay = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const [daily, referrers, countries, userAgents] = await Promise.all([
      pool.query(
        `SELECT bucket AS day, clicks::int
           FROM click_stats
          WHERE link_id = $1 AND kind = 'day' AND bucket >= $2
          ORDER BY bucket`,
        [req.params.id, cutoffDay]
      ),
      pool.query(
        `SELECT bucket AS referrer, clicks::int
           FROM click_stats
          WHERE link_id = $1 AND kind = 'ref'
          ORDER BY clicks DESC, bucket ASC LIMIT 10`,
        [req.params.id]
      ),
      pool.query(
        `SELECT bucket AS country, clicks::int
           FROM click_stats
          WHERE link_id = $1 AND kind = 'country'
          ORDER BY clicks DESC, bucket ASC LIMIT 10`,
        [req.params.id]
      ),
      pool.query(
        `SELECT bucket AS "userAgent", clicks::int
           FROM click_stats
          WHERE link_id = $1 AND kind = 'ua'
          ORDER BY clicks DESC, bucket ASC LIMIT 10`,
        [req.params.id]
      ),
    ]);

    const row = link.rows[0];
    res.json({
      linkId: row.id,
      slug: row.slug,
      shortUrl: `${BASE_URL}/${row.slug}`,
      targetUrl: row.target_url,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      totalClicks: Number(row.total_clicks),
      last30Days: daily.rows,
      topReferrers: referrers.rows,
      topCountries: countries.rows,
      topUserAgents: userAgents.rows,
    });
  } catch (e) { next(e); }
});

// PATCH /links/:id  { url?, expiresAt? }   (expiresAt: null removes the expiry)
router.patch('/:id', auth, async (req, res, next) => {
  try {
    if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: 'not found' });
    const body = req.body || {};
    const hasUrl = body.url !== undefined;
    const hasExpires = body.expiresAt !== undefined;
    if (!hasUrl && !hasExpires) return res.status(400).json({ error: 'nothing to update (url, expiresAt)' });

    const targetUrl = hasUrl ? await validateTargetUrl(body.url, { selfHost: SELF_HOST }) : null;
    let expires = null;
    if (hasExpires && body.expiresAt !== null) {
      expires = new Date(body.expiresAt);
      if (Number.isNaN(expires.getTime()) || expires <= new Date()) {
        return res.status(400).json({ error: 'expiresAt must be a future ISO date or null' });
      }
    }

    // 1) Write to Postgres (the source of truth) FIRST.
    const { rows } = await pool.query(
      `UPDATE links
          SET target_url = CASE WHEN $3 THEN $4 ELSE target_url END,
              expires_at = CASE WHEN $5 THEN $6::timestamptz ELSE expires_at END
        WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
        RETURNING id, slug, target_url, created_at, expires_at`,
      [req.params.id, req.userId, hasUrl, targetUrl, hasExpires, expires]
    );
    if (!rows[0]) return res.status(404).json({ error: 'not found' });

    // 2) THEN delete the cache entry. The next click reloads the new data from Postgres.
    // (Delete, not overwrite: simpler, and it can never write a wrong value into the cache.)
    await cache.invalidate(rows[0].slug);
    res.json(present(rows[0]));
  } catch (e) {
    if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
    next(e);
  }
});

// DELETE /links/:id  (soft delete: redirect returns 410, click history is kept)
router.delete('/:id', auth, async (req, res, next) => {
  try {
    if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: 'not found' });
    const { rows } = await pool.query(
      'UPDATE links SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING slug',
      [req.params.id, req.userId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    // DB first, then drop the cached link so the next click gets 410 instead of a redirect.
    await cache.invalidate(rows[0].slug);
    res.status(204).end();
  } catch (e) { next(e); }
});

module.exports = router;
