// Redis rate limiters: Fixed Window (implemented first) and Sliding Window Counter.
// See ABUSE_AND_CLICKS_SPEC.md for why Sliding Window Counter is the default.
//
// Both return: { allowed: boolean, limit: number, remaining: number, retryAfter: number }
// On any Redis failure we FAIL OPEN (allowed: true) so an outage never blocks real users.
const { redis, logRedisError } = require('./redis');

const stats = { allowed: 0, blocked: 0, errors: 0 };

// Lua scripts run atomically inside Redis (no race between check, INCR, and EXPIRE).
const FIXED_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return n
`;

// Sliding window counter: checks weighted previous-window count + current-window count
// BEFORE incrementing, so blocked spam requests never inflate the counter.
const SLIDING_LUA = `
local prev = tonumber(redis.call('GET', KEYS[1]) or '0')
local curr = tonumber(redis.call('GET', KEYS[2]) or '0')
local prevWeight = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])

if (prev * prevWeight + curr + 1) > limit then
  return { 0, prev, curr }
end

curr = redis.call('INCR', KEYS[2])
if curr == 1 then
  redis.call('EXPIRE', KEYS[2], ttl)
end
return { 1, prev, curr }
`;

/**
 * 1) Fixed Window rate limiter.
 * Counts requests per clock bucket (e.g. 14:00:00..14:00:59).
 * Simple, 1 Redis key, but allows up to 2x limit across a bucket boundary.
 */
async function fixedWindow({ scope, id, limit, windowSec, nowMs = Date.now() }) {
  const winMs = windowSec * 1000;
  const bucket = Math.floor(nowMs / winMs);
  const key = `rl:fw:${scope}:${id}:${bucket}`;

  try {
    const count = await redis.eval(FIXED_LUA, 1, key, windowSec + 1);
    if (count <= limit) {
      stats.allowed++;
      return { allowed: true, limit, remaining: limit - count, retryAfter: 0 };
    }
    stats.blocked++;
    const msLeftInBucket = winMs - (nowMs - bucket * winMs);
    const retryAfter = Math.max(1, Math.ceil(msLeftInBucket / 1000));
    return { allowed: false, limit, remaining: 0, retryAfter };
  } catch (e) {
    stats.errors++;
    logRedisError('rateLimit-fixed', e);
    return { allowed: true, limit, remaining: 1, retryAfter: 0 }; // fail open
  }
}

/**
 * 2) Sliding Window Counter rate limiter (default).
 * Approximates a true rolling window using two counters (previous + current bucket):
 *   effective = prevCount * (1 - elapsedFraction) + currCount
 * Stops the 2x boundary burst using O(1) memory (just 2 integers per user/IP).
 */
async function slidingWindow({ scope, id, limit, windowSec, nowMs = Date.now() }) {
  const winMs = windowSec * 1000;
  const currBucket = Math.floor(nowMs / winMs);
  const prevBucket = currBucket - 1;
  const elapsed = (nowMs - currBucket * winMs) / winMs; // 0 <= elapsed < 1
  const prevWeight = 1 - elapsed;

  const prevKey = `rl:sw:${scope}:${id}:${prevBucket}`;
  const currKey = `rl:sw:${scope}:${id}:${currBucket}`;
  // Key must survive its own window PLUS the next window where it acts as prevKey.
  const ttl = windowSec * 2 + 2;

  try {
    const [ok, prev, curr] = await redis.eval(
      SLIDING_LUA, 2, prevKey, currKey, String(prevWeight), String(limit), String(ttl)
    );

    if (ok === 1) {
      stats.allowed++;
      const effective = prev * prevWeight + curr;
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, Math.floor(limit - effective)),
        retryAfter: 0,
      };
    }

    stats.blocked++;
    // Compute how many seconds until (prev * futureWeight + curr + 1) <= limit.
    let waitSec;
    if (curr < limit && prev > 0) {
      const targetWeight = (limit - 1 - curr) / prev; // weight where 1 slot frees up
      waitSec = ((1 - targetWeight) - elapsed) * windowSec;
    } else {
      // curr itself hit the limit: wait out this bucket + enough of the next bucket.
      const extraFraction = curr > 0 ? 1 - (limit - 1) / curr : 0;
      waitSec = ((1 - elapsed) + extraFraction) * windowSec;
    }
    const retryAfter = Math.max(1, Math.min(windowSec, Math.ceil(waitSec)));
    return { allowed: false, limit, remaining: 0, retryAfter };
  } catch (e) {
    stats.errors++;
    logRedisError('rateLimit-sliding', e);
    return { allowed: true, limit, remaining: 1, retryAfter: 0 }; // fail open
  }
}

/**
 * Express middleware builder.
 * Sets X-RateLimit-Limit / X-RateLimit-Remaining on every reply,
 * and returns 429 + Retry-After when over the limit.
 */
function createRateLimiter({ scope, limit, windowSec, keyFn, algo }) {
  return async function rateLimitMiddleware(req, res, next) {
    if (process.env.RL_ENABLED === '0') return next();

    const chosen = (algo || process.env.RL_ALGO || 'sliding') === 'fixed'
      ? fixedWindow
      : slidingWindow;

    const id = keyFn(req) || 'anon';
    const result = await chosen({ scope, id, limit, windowSec });

    res.set('X-RateLimit-Limit', String(result.limit));
    res.set('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfter));
      return res.status(429).json({
        error: 'too many requests',
        retryAfter: result.retryAfter,
      });
    }
    next();
  };
}

// Pre-configured middlewares matching ABUSE_AND_CLICKS_SPEC.md:
// 1) Per-IP on GET /:slug
const redirectLimiter = createRateLimiter({
  scope: 'redir',
  limit: parseInt(process.env.RL_REDIRECT_LIMIT, 10) || 120,
  windowSec: parseInt(process.env.RL_REDIRECT_WINDOW_SEC, 10) || 60,
  keyFn: (req) => req.ip,
});

// 2) Per-user on POST /links (runs AFTER auth middleware sets req.userId)
const createLinkLimiter = createRateLimiter({
  scope: 'create',
  limit: parseInt(process.env.RL_CREATE_LIMIT, 10) || 10,
  windowSec: parseInt(process.env.RL_CREATE_WINDOW_SEC, 10) || 60,
  keyFn: (req) => req.userId,
});

module.exports = {
  fixedWindow,
  slidingWindow,
  createRateLimiter,
  redirectLimiter,
  createLinkLimiter,
  stats,
};
