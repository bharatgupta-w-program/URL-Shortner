// Non-blocking Redis click counters (INCR + HINCRBY) + 30-second batch flush to Postgres.
// See ABUSE_AND_CLICKS_SPEC.md for key format, normalization, and <= 30 s crash data-loss trade-off.
const pool = require('./db');
const { redis, logRedisError } = require('./redis');

const FLUSH_INTERVAL_MS = parseInt(process.env.CLICK_FLUSH_INTERVAL_MS, 10) || 30_000;
const DIRTY_SET_KEY = 'clicks:dirty';
const BATCH_LIMIT = 500;

const stats = {
  recorded: 0,
  redisErrors: 0,
  flushes: 0,
  flushedClicks: 0,
  flushErrors: 0,
  lastFlushAt: null,
};

// Atomically reads AND deletes a link's pending counters inside Redis,
// so clicks arriving while a flush is running are never lost or double-counted.
const DRAIN_LINK_LUA = `
local total = tonumber(redis.call('GET', KEYS[1]) or '0')
local dims = redis.call('HGETALL', KEYS[2])
redis.call('DEL', KEYS[1], KEYS[2])
return { total, dims }
`;

const totalKey = (linkId) => `clicks:total:${linkId}`;
const dimKey = (linkId) => `clicks:dim:${linkId}`;

function parseReferrer(raw) {
  if (!raw) return '(direct)';
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '').slice(0, 100);
    return host || '(direct)';
  } catch {
    return '(invalid)';
  }
}

function parseCountry(req) {
  // Real deployments sit behind Cloudflare / Vercel / Nginx GeoIP which set one of these headers.
  const raw = req.get('cf-ipcountry') || req.get('x-vercel-ip-country') || req.get('x-country');
  if (!raw) return '(unknown)';
  const code = String(raw).trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') return code;
  return '(unknown)';
}

function parseUserAgent(raw) {
  // Bucket into families so millions of minor browser versions don't blow up Redis memory.
  // Order matters: Edge UA contains "Chrome", and Chrome UA contains "Safari".
  if (!raw) return '(none)';
  if (/bot|crawl|spider|slurp|headless/i.test(raw)) return 'Bot';
  if (/curl|wget|httpie|postman|insomnia|autocannon|node/i.test(raw)) return 'CLI';
  if (/edg\//i.test(raw)) return 'Edge';
  if (/opr\/|opera/i.test(raw)) return 'Opera';
  if (/chrome\/|crios\//i.test(raw)) return 'Chrome';
  if (/firefox\/|fxios\//i.test(raw)) return 'Firefox';
  if (/safari\//i.test(raw)) return 'Safari';
  return 'Other';
}

function extractClickDimensions(req, nowMs = Date.now()) {
  return {
    day: new Date(nowMs).toISOString().slice(0, 10), // UTC 'YYYY-MM-DD'
    ref: parseReferrer(req.get('referer')),
    country: parseCountry(req),
    ua: parseUserAgent(req.get('user-agent')),
  };
}

/**
 * Record 1 click in Redis using INCR + HINCRBY in a single fire-and-forget pipeline.
 * Never awaited on GET /:slug so redirect latency does not wait on analytics.
 */
function recordClick(linkId, req, nowMs = Date.now()) {
  const { day, ref, country, ua } = extractClickDimensions(req, nowMs);
  const id = String(linkId);

  redis.pipeline()
    .incr(totalKey(id))
    .hincrby(dimKey(id), `day:${day}`, 1)
    .hincrby(dimKey(id), `ref:${ref}`, 1)
    .hincrby(dimKey(id), `country:${country}`, 1)
    .hincrby(dimKey(id), `ua:${ua}`, 1)
    .sadd(DIRTY_SET_KEY, id)
    .exec()
    .then((results) => {
      // ioredis pipeline resolves to [[err, reply], ...]; check if any command failed.
      const err = results && results.find(([e]) => e);
      if (err) {
        stats.redisErrors++;
        logRedisError('click-pipeline', err[0]);
      } else {
        stats.recorded++;
      }
    })
    .catch((e) => {
      stats.redisErrors++;
      logRedisError('click-record', e);
    });
}

// If Postgres fails after we drained Redis, put the counts back so a DB blip doesn't lose them.
async function restoreToRedis(drained) {
  try {
    const pipe = redis.pipeline();
    for (const item of drained) {
      if (item.total > 0) pipe.incrby(totalKey(item.linkId), item.total);
      for (const [field, delta] of item.dims) {
        pipe.hincrby(dimKey(item.linkId), field, delta);
      }
      pipe.sadd(DIRTY_SET_KEY, String(item.linkId));
    }
    await pipe.exec();
  } catch (e) {
    logRedisError('click-restore', e);
  }
}

let flushing = false;

/**
 * Drains up to BATCH_LIMIT dirty links from Redis and writes all accumulated counters
 * to Postgres in 2 batched SQL queries (one UPDATE on links, one UPSERT on click_stats).
 */
async function flushOnce() {
  if (flushing) return { flushedLinks: 0, flushedClicks: 0 };
  flushing = true;

  let drained = [];
  try {
    const rawIds = await redis.spop(DIRTY_SET_KEY, BATCH_LIMIT);
    const linkIds = [...new Set((rawIds || []).filter((x) => /^\d+$/.test(x)))];
    if (!linkIds.length) return { flushedLinks: 0, flushedClicks: 0 };

    // Drain every dirty link atomically via pipeline of Lua scripts.
    const pipe = redis.pipeline();
    for (const id of linkIds) {
      pipe.eval(DRAIN_LINK_LUA, 2, totalKey(id), dimKey(id));
    }
    const replies = await pipe.exec();

    const totalIds = [];
    const totalDeltas = [];
    const dimIds = [];
    const dimKinds = [];
    const dimBuckets = [];
    const dimDeltas = [];
    let batchClicks = 0;

    for (let i = 0; i < linkIds.length; i++) {
      const [err, val] = replies[i];
      if (err || !val) continue;
      const total = Number(val[0]) || 0;
      const flat = val[1] || []; // [field1, count1, field2, count2, ...]
      const dims = [];

      for (let j = 0; j < flat.length; j += 2) {
        const field = String(flat[j]);
        const delta = Number(flat[j + 1]) || 0;
        if (delta <= 0) continue;
        const colon = field.indexOf(':');
        if (colon === -1) continue;
        const kind = field.slice(0, colon);
        const bucket = field.slice(colon + 1);
        dims.push([field, delta]);
        dimIds.push(linkIds[i]);
        dimKinds.push(kind);
        dimBuckets.push(bucket);
        dimDeltas.push(delta);
      }

      if (total > 0) {
        totalIds.push(linkIds[i]);
        totalDeltas.push(total);
        batchClicks += total;
      }
      if (total > 0 || dims.length > 0) {
        drained.push({ linkId: linkIds[i], total, dims });
      }
    }

    if (!drained.length) return { flushedLinks: 0, flushedClicks: 0 };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (totalIds.length) {
        await client.query(
          `UPDATE links AS l
              SET total_clicks = l.total_clicks + u.delta
             FROM UNNEST($1::bigint[], $2::bigint[]) AS u(id, delta)
            WHERE l.id = u.id`,
          [totalIds, totalDeltas]
        );
      }

      if (dimIds.length) {
        await client.query(
          `INSERT INTO click_stats (link_id, kind, bucket, clicks)
           SELECT u.link_id, u.kind, u.bucket, u.delta
             FROM UNNEST($1::bigint[], $2::text[], $3::text[], $4::bigint[])
               AS u(link_id, kind, bucket, delta)
             JOIN links l ON l.id = u.link_id
           ON CONFLICT (link_id, kind, bucket)
           DO UPDATE SET clicks = click_stats.clicks + EXCLUDED.clicks`,
          [dimIds, dimKinds, dimBuckets, dimDeltas]
        );
      }

      await client.query('COMMIT');
    } catch (dbErr) {
      await client.query('ROLLBACK').catch(() => {});
      await restoreToRedis(drained);
      throw dbErr;
    } finally {
      client.release();
    }

    stats.flushes++;
    stats.flushedClicks += batchClicks;
    stats.lastFlushAt = new Date().toISOString();
    return { flushedLinks: drained.length, flushedClicks: batchClicks };
  } catch (e) {
    stats.flushErrors++;
    logRedisError('click-flush', e);
    return { flushedLinks: 0, flushedClicks: 0, error: e.message };
  } finally {
    flushing = false;
  }
}

let flushTimer = null;

function startFlushWorker(intervalMs = FLUSH_INTERVAL_MS) {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    flushOnce();
  }, intervalMs);
  // unref() lets short-lived scripts and tests exit without waiting for the timer.
  flushTimer.unref();
}

async function stopFlushWorker() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await flushOnce();
}

module.exports = {
  recordClick,
  flushOnce,
  startFlushWorker,
  stopFlushWorker,
  extractClickDimensions,
  parseReferrer,
  parseCountry,
  parseUserAgent,
  stats,
  FLUSH_INTERVAL_MS,
};
