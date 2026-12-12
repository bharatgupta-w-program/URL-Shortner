# Redis cache-aside on the redirect path: SPEC (written before code)

## Goal
Learn caching by measuring it. `GET /:slug` is the hot path (every click). Today every click does a
Postgres `SELECT`. Put Redis in front of it using **cache-aside** and measure the difference.

**Target:** p95 redirect latency **under 10 ms** at 50 concurrent connections, on my laptop, with
cache hit ratio **at least 95%** in the steady state.

## Pattern: cache-aside (a.k.a. lazy loading)
The app, not Redis, owns the logic:
1. Look in Redis first.
2. **Hit**: use it, skip the DB.
3. **Miss**: read Postgres, write the answer into Redis with a TTL, then respond.

Redis is never the source of truth. Postgres is. Redis can be wiped at any time and nothing breaks.

## What is cached
| Case | Redis value (JSON) | TTL | Response |
|---|---|---|---|
| Live link | `{"s":"ok","id":42,"url":"https://...","exp":"2027-01-01T00:00:00Z" or null}` | 1 hour, **capped at time left until `expires_at`** | 302 |
| Unknown slug (negative cache) | `{"s":"nf"}` | 60 s | 404 |
| Deleted or expired link | `{"s":"gone"}` | 60 s | 410 |

- `id` is cached because the click insert needs `link_id`.
- `exp` is cached and re-checked on every hit, so even a cached link can never redirect after it expires.

## Key format
`link:v1:{slug}`, e.g. `link:v1:abc1234`
- `link:` namespace, so it's obvious what the key is and it won't clash with other data.
- `v1` version: if I change the JSON shape, I bump to `v2` and old entries are simply ignored and age out.
- Slugs are case-sensitive, so the key uses the slug exactly as given.

## Invalidation rules
| Event | Action |
|---|---|
| Link created (POST /links) | `DEL link:v1:{slug}`: wipe any negative "not found" entry for that slug |
| Link updated (PATCH /links/:id, new url or expiresAt) | write DB first, then `DEL` the key. Next click reloads fresh data |
| Link deleted (DELETE /links/:id) | write DB first, then `DEL` the key. Next click sees 410 |
| Link expires | TTL is capped at `expires_at`, plus `exp` is re-checked on every hit |

Why **delete** instead of **overwrite** the key on update: deleting is simpler and can't write a wrong value.
Known small race: a request that read the old row just before the update could put the old value back after
my `DEL`. Worst case it's stale for one TTL (1 h). Acceptable for this project; fix later with short TTLs or
versioned values if needed.

## When Redis is down or slow
- Redis is an **optimisation, never a dependency**. Any Redis error = treat as a miss, read Postgres, still redirect.
- Commands time out after **50 ms** (`commandTimeout`), and the client does **not** queue commands while
  disconnected (`enableOfflineQueue: false`), so a dead Redis fails fast instead of hanging requests.
- Errors are logged at most once every 10 s, so a Redis outage doesn't flood the logs.
- Writes to the cache after a DB read are fire-and-forget: they never delay the redirect.
- Invalidation failing (Redis down during update/delete) is logged; staleness is bounded by the TTL.

## Measuring
- Tool: `autocannon`, 50 connections, 20 s, against 1,000 seeded slugs picked at random (+ 5% unknown slugs).
- Record: requests/sec, p50, **p95**, p99, error count.
- Hit ratio = hits / (hits + misses), from counters exposed at `GET /health/cache`.
- Compare: baseline (no cache) vs. cached.

## Results (2026-12-08, laptop, 50 connections, 20 s, after a 5 s warm-up)
Raw JSON for every run: `bench/results/`.

| Run | Cache | Click insert | req/s | p50 | **p95** | p99 | Hit ratio |
|---|---|---|---|---|---|---|---|
| A. Baseline (original code) | no | yes | 3,058 | 16.0 ms | **18.5 ms** | 21.5 ms | n/a |
| B. Cached | yes | yes | 3,101 | 6.5 ms | **19.0 ms** | 31.0 ms | 99.86% |
| C. Read path only, no cache | no | no (diagnostic) | 3,672 | 13.6 ms | **21.1 ms** | 37.0 ms | n/a |
| D. Read path only, cached | yes | no (diagnostic) | **10,514** | 3.5 ms | **11.2 ms** | 21.8 ms | 100% |

### What I learned
1. **The cache works**: hit ratio 99.9%, and the typical (p50) request got 2.5x faster (16 → 6.5 ms).
2. **But in the real app (A vs B) p95 and req/s didn't move.** Why: the cache removed the DB *read*, but every
   redirect still does a DB *write* (the click `INSERT`). At ~3,000 clicks/s those inserts queue up in the
   10-connection pg pool. Postgres is still the bottleneck. The few cache misses then wait behind thousands of queued
   inserts (max latency 9.4 s, 3 timeouts, 50 Redis 50 ms timeouts from an overloaded event loop).
3. **Isolating the read path (C vs D) shows the true cache effect:** 3.4x throughput (3,672 → 10,514 req/s),
   p95 21.1 → 11.2 ms. Very close to the 10 ms target, but **target not yet met** (11.2 ms).
4. Hit ratio of 100% in run D is flattering: the warm-up had already loaded all 1,200 slugs. Real traffic with
   new/long-tail links will be lower. Run B's 84 misses came from negative entries and the first touches.
5. Redis-down test (`npm run cache-check`): redirects keep working via Postgres in 8 ms. Fallback verified.

### Next step to hit the target (not built yet, my decision)
Stop doing one `INSERT` per click. Options: buffer clicks in memory and flush one multi-row `INSERT` every
second; or push clicks to a Redis list/stream and let a worker write them. Either should let run B approach run D.
