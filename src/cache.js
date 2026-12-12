// Redis cache for the redirect path (cache-aside). See CACHE_SPEC.md for the rules.
//
// Golden rule of this file: Redis is an OPTIMISATION, never a dependency.
// Every function here swallows Redis errors and behaves like a cache miss,
// so if Redis is down the app just falls back to Postgres.
const Redis = require('ioredis');

const ENABLED = process.env.CACHE_ENABLED !== '0';

const KEY_PREFIX = 'link:v1:';       // bump v1 -> v2 if the cached JSON shape changes
const TTL_OK_SEC = 60 * 60;          // live links: 1 hour
const TTL_NEGATIVE_SEC = 60;         // unknown / deleted / expired: 60 s (short, so new links show up fast)

// Hit/miss counters, exposed at GET /health/cache so the benchmark can compute the hit ratio.
const stats = { hits: 0, misses: 0, errors: 0 };

let redis = null;
if (ENABLED) {
  redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
    commandTimeout: 50,         // a slow Redis must not slow redirects: give up after 50 ms
    enableOfflineQueue: false,  // while disconnected, fail commands instantly instead of queueing them
    maxRetriesPerRequest: 0,    // don't retry a failed command; just fall back to the DB
    connectTimeout: 1000,
    // Keep trying to reconnect in the background, waiting a bit longer each time (max 2 s).
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
  // Without an 'error' listener, Node would crash the process on a Redis error.
  redis.on('error', (e) => logError('connection', e));
}

// Log at most one Redis error every 10 s, so an outage doesn't flood the console.
let lastLog = 0;
function logError(where, e) {
  stats.errors++;
  const now = Date.now();
  if (now - lastLog > 10_000) {
    lastLog = now;
    console.error(`[cache] redis ${where} error (falling back to DB): ${e.message}`);
  }
}

const keyFor = (slug) => KEY_PREFIX + slug;

/**
 * Look up a slug in Redis.
 * Returns the cached object ({s:'ok'|'nf'|'gone', ...}) on a hit, or null on a miss / error / disabled.
 */
async function get(slug) {
  if (!redis) return null;
  try {
    const raw = await redis.get(keyFor(slug));
    if (raw === null) { stats.misses++; return null; }
    stats.hits++;
    return JSON.parse(raw);
  } catch (e) {
    stats.misses++;            // an error counts as a miss: we had to go to the DB
    logError('get', e);
    return null;
  }
}

/**
 * Turn a Postgres row (or undefined) into the small object we cache. One shape for both
 * "came from DB" and "came from Redis", so the redirect code has a single code path.
 *   no row              -> {s:'nf'}                    (not found -> 404)
 *   deleted or expired  -> {s:'gone'}                  (-> 410)
 *   live link           -> {s:'ok', id, url, exp}      (-> 302)
 */
function entryFromRow(row) {
  if (!row) return { s: 'nf' };
  if (row.deleted_at || (row.expires_at && row.expires_at <= new Date())) return { s: 'gone' };
  return {
    s: 'ok',
    id: row.id,
    url: row.target_url,
    exp: row.expires_at ? row.expires_at.toISOString() : null,
  };
}

/**
 * Store an entry. Fire-and-forget: the caller does NOT await this,
 * so writing to the cache never delays the redirect.
 */
function set(slug, entry) {
  if (!redis) return;
  let ttl = entry.s === 'ok' ? TTL_OK_SEC : TTL_NEGATIVE_SEC;
  if (entry.exp) {
    // Cap the TTL so the cache entry dies no later than the link itself.
    const secondsLeft = Math.floor((Date.parse(entry.exp) - Date.now()) / 1000);
    ttl = Math.max(1, Math.min(ttl, secondsLeft));
  }
  // 'EX', ttl = set with an expiry in seconds. Redis deletes the key automatically after that.
  redis.set(keyFor(slug), JSON.stringify(entry), 'EX', ttl)
    .catch((e) => logError('set', e));
}

/**
 * Remove a slug from the cache. Called after a link is created, updated or deleted,
 * so the next redirect reloads fresh data from Postgres.
 * Awaited by the caller, but never throws: if Redis is down, the entry dies by TTL anyway.
 */
async function invalidate(slug) {
  if (!redis) return;
  try {
    await redis.del(keyFor(slug));
  } catch (e) {
    logError('invalidate', e);
  }
}

module.exports = { get, set, invalidate, entryFromRow, stats, enabled: ENABLED, keyFor };
