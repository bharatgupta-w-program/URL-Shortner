# Rate Limiting & Redis Click Buffering: SPEC (written before code)

## Goal
1. **Protect the shortener from abuse** with Redis rate limiters returning `429 Too Many Requests` + `Retry-After`.
2. **Remove Postgres from the redirect write path**: count clicks in Redis with `INCR` / `HINCRBY` (fire-and-forget) and flush aggregated counters to Postgres every **30 seconds**.

Recall from `CACHE_SPEC.md`: caching got the read path to `10,514 req/s` (`p95 = 11.2 ms`), while the full app stayed stuck at `3,101 req/s` (`p95 = 19.0 ms`) because every redirect ran `INSERT INTO clicks` in Postgres. Replacing that per-click DB write with Redis counters removes the bottleneck.

---

## 1. Rate Limits

| Route | Scope (keyed by) | Limit | Window | Redis key | When exceeded |
|---|---|---|---|---|---|
| `GET /:slug` (redirect) | Client IP (`req.ip`) | **120** req | **60 s** | `rl:redir:{ip}:{bucket}` | `429` + `Retry-After: <sec>` |
| `POST /links` (create link) | Authenticated user (`req.userId`) | **10** req | **60 s** | `rl:create:{userId}:{bucket}` | `429` + `Retry-After: <sec>` |

*(Limits and windows are configurable via `.env` so tests can verify with small numbers without sending hundreds of requests.)*

### Algorithm choice: Fixed Window -> Sliding Window Counter
We implement **both** in `src/rateLimiter.js` (`fixedWindow` first, then `slidingWindow`, selectable via `RL_ALGO=fixed|sliding`, default `sliding`):

1. **Fixed Window (`fixedWindow`)**
   - Bucket = `floor(now / windowSec)`. One counter per bucket (`INCR` + `EXPIRE`).
   - **Pros:** 1 Redis key, tiny, fast.
   - **Flaw (boundary burst):** A client can send 10 requests at `00:59` and 10 more at `01:00` — **20 requests in 2 seconds** (2x the limit).

2. **Sliding Window Counter (`slidingWindow` — chosen default)**
   - Uses two fixed-window buckets (`prev` and `curr`) and weights the previous bucket by how much of the rolling window still overlaps it:
     $$\text{effective} = \text{prevCount} \times (1 - \text{elapsedFraction}) + \text{currCount}$$
   - Checked and incremented atomically in Redis via Lua (`EVAL`) so concurrent requests cannot race and **blocked requests do not inflate `currCount`** (otherwise an attacker spamming blocked requests would lock out the next window too).
   - **Why Sliding Window Counter instead of Sliding Window Log (`ZSET`):** `ZSET` stores a timestamp per request ($O(\text{limit})$ memory per IP), whereas Sliding Window Counter uses just **2 integers per IP** ($O(1)$ memory and $O(1)$ CPU) while stopping the boundary burst.

### Response headers
- Every rate-limited response sets `X-RateLimit-Limit` and `X-RateLimit-Remaining`.
- Blocked responses return HTTP **`429`** with **`Retry-After: <integer seconds >= 1>`** and JSON `{ "error": "too many requests", "retryAfter": <sec> }`.

### When Redis is down
- **Fail-open:** If Redis errors or times out (`50 ms`), allow the request through and log at most once every 10 s. Availability of redirects wins over strict rate enforcement during a cache outage.

---

## 2. Click Counting in Redis (`INCR` + `HINCRBY`)

### Click data recorded (all 4 dimensions, normalized to bounded cardinality)
Raw strings (like full User-Agent or full referrer URLs with query tokens) would create millions of unique hash fields and blow up Redis RAM. We normalize before counting:

| Dimension | Source | Stored bucket format | Example |
|---|---|---|---|
| **Time** | Server UTC clock | `day:YYYY-MM-DD` | `day:2026-12-12` |
| **Referrer** | `Referer` header hostname | `ref:<host>` or `ref:(direct)` | `ref:google.com` |
| **Country** | `CF-IPCountry` / `X-Vercel-IP-Country` / `X-Country` header (2-letter ISO) | `country:<CC>` or `country:(unknown)` | `country:IN` |
| **User-Agent** | `User-Agent` header parsed into family | `ua:Chrome\|Firefox\|Safari\|Edge\|Bot\|CLI\|Other` | `ua:Chrome` |

### Redis keys written per redirect (1 non-blocking pipeline)
- `INCR clicks:total:{linkId}` — total click delta for `linkId` waiting to flush.
- `HINCRBY clicks:dim:{linkId} day:{YYYY-MM-DD} 1`
- `HINCRBY clicks:dim:{linkId} ref:{referrer} 1`
- `HINCRBY clicks:dim:{linkId} country:{cc} 1`
- `HINCRBY clicks:dim:{linkId} ua:{family} 1`
- `SADD clicks:dirty {linkId}` — index of links with un-flushed clicks (so the flush job never runs `KEYS *`).

The pipeline is **not awaited** on `GET /:slug`: redirect latency never waits on analytics.

---

## 3. Batch Flush Job & Acceptable Data Loss

- **Flush interval:** Every **30 seconds** (`CLICK_FLUSH_INTERVAL_MS=30000`, `.unref()` timer so tests/CLI exit cleanly, plus a final flush on `SIGINT`/`SIGTERM`).
- **Atomic drain (no clicks lost during flush):**
  1. `SPOP clicks:dirty 500` pops dirty `linkId`s.
  2. For each `linkId`, atomically grab-and-reset the counters (`GETDEL clicks:total:{linkId}` and `RENAME clicks:dim:{linkId} clicks:flushing:{linkId}:{nonce}`). Any click arriving 1 ms later starts fresh keys and re-adds `{linkId}` to `clicks:dirty`.
  3. Batch-upsert all totals into `links.total_clicks` and all dimension deltas into `click_stats (link_id, kind, bucket, clicks)` in **2 SQL statements** inside a transaction.
  4. Delete the temporary `clicks:flushing:*` keys after commit. If Postgres fails, merge the counts back into Redis so a brief DB blip doesn't lose clicks.
- **`GET /links/:id/stats`:** Reads directly from Postgres (`links.total_clicks` + `click_stats` for `last30Days`, `topReferrers`, `topCountries`, `topUserAgents`). Stats lag real time by at most **30 seconds**.
- **Acceptable data loss if Redis dies:**
  - Redis runs as an in-memory cache/buffer (`--save "" --appendonly no`).
  - If Redis crashes hard, **at most 30 seconds of un-flushed click counts are lost**. All previously flushed analytics and all short links in Postgres remain intact. For click analytics (unlike billing), <= 30 s of counter loss on an infrastructure crash is an explicit, acceptable trade-off for ~3x redirect throughput.

---

## 4. Measured Results (2026-12-12, 50 concurrent connections, 20 s)

| Stage | Where clicks are written | req/s | p50 | **p95** | p99 | Max | Errors / Timeouts |
|---|---|---|---|---|---|---|---|
| Session 1 baseline (no cache) | Postgres `INSERT` per click | 3,058 | 16.0 ms | 18.5 ms | 21.5 ms | 42.9 ms | 0 |
| Session 2 (Redis cache-aside) | Postgres `INSERT` per click | 3,101 | 6.5 ms | 19.0 ms | 31.0 ms | 9,414.6 ms | 3 timeouts |
| **Session 3 (Redis cache + Redis `INCR`/`HINCRBY` + 30 s flush)** | **Redis pipeline -> 30 s batch upsert** | **7,934** | **5.99 ms** | **8.92 ms** | **11.36 ms** | **31.6 ms** | **0** |

**Outcome:** Removing the per-click Postgres `INSERT` from the redirect path pushed throughput up **2.56x** (`3,101 -> 7,934 req/s`), cut worst-case latency from `9.4 s` to `31.6 ms`, and brought **p95 down to `8.92 ms` — beating the `< 10 ms` target** with full click analytics enabled.

