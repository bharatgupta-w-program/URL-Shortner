# Rate Limiting & Redis Click Counting, Explained (Plain English)

## 1. What changed on a click (`GET /:slug`)?

Before today, every single click had to write a row into **Postgres** (`INSERT INTO clicks ...`). Under heavy traffic (thousands of clicks per second), Postgres got overwhelmed by those writes.

Now, **Postgres is not touched at all during a normal click**:

```mermaid
flowchart LR
  A["Visitor clicks /abc1234"] --> B{"Rate Limiter in Redis\n(<= 120 clicks/min for this IP?)"}
  B -- "Over limit" --> X["429 Too Many Requests\n+ Retry-After header"]
  B -- "Allowed" --> C["Lookup target URL\n(Redis cache -> Postgres fallback)"]
  C --> D["Send 302 Redirect immediately"]
  C -. "Background (non-blocking)" .-> E["Redis INCR + HINCRBY\n(+1 total, day, referrer, country, browser)"]
  E -. "Every 30 seconds" .-> F["Batch Flush Job\nsaves totals to Postgres in 2 queries"]
```

---

## 2. Fixed Window vs. Sliding Window Rate Limiting

Both live in [src/rateLimiter.js](src/rateLimiter.js) so you can compare them side by side:

### Fixed Window (`fixedWindow`)
- Splits time into rigid 1-minute clock blocks: `2:00:00–2:00:59`, `2:01:00–2:01:59`, etc.
- **The loophole:** If the limit is 10 per minute, a spammer can send **10 requests at `2:00:59`** and **10 more at `2:01:00`** — that's **20 requests in 1 second**, because the counter reset on the new minute!

### Sliding Window Counter (`slidingWindow` — our active default)
- Looks at **both** the previous minute's bucket and the current minute's bucket, blending them based on how far into the current minute we are:
  - Example: 15 seconds into the new minute (`25%` through), `75%` of the last 60 seconds still came from the previous minute:
    $$\text{effective count} = (\text{previous minute} \times 0.75) + \text{current minute}$$
- **Why this wins:** Closes the 2x boundary loophole while storing only **two numbers** per user/IP in Redis.
- **429 + `Retry-After`:** When blocked, the server replies with status `429` ("Too Many Requests") and header `Retry-After: <seconds>` telling the client exactly how long to wait.
- **Fail-open safety:** If Redis crashes, `try/catch` allows requests through rather than locking everyone out of your website.

---

## 3. How `INCR` and `HINCRBY` Count Clicks in Redis

All click counting lives in [src/clickCounter.js](src/clickCounter.js). When someone clicks link `#42`:

1. **`INCR clicks:total:42`** — adds `+1` to link 42's waiting total.
2. **`HINCRBY clicks:dim:42 <category> 1`** — adds `+1` inside link 42's breakdown mini-table (`Hash`):
   - `day:2026-12-12` → `+1` (UTC date)
   - `ref:google.com` → `+1` (which website sent them, or `(direct)`)
   - `country:IN` → `+1` (from proxy headers like Cloudflare's `CF-IPCountry`, or `(unknown)` locally)
   - `ua:Chrome` → `+1` (browser family: `Chrome`, `Firefox`, `Safari`, `Edge`, `Bot`, `CLI`, `Other`)
3. **`SADD clicks:dirty 42`** — puts `42` into a "to-do list" (`Set`) so the 30-second job knows which links got new clicks without scanning all of Redis.

---

## 4. How the 30-Second Batch Flush Works

Every **30 seconds** (`startFlushWorker` in [src/server.js](src/server.js)):
1. Grabs dirty link IDs from `clicks:dirty` (`SPOP`).
2. Atomically reads **and** deletes their waiting counters in Redis using a tiny Lua script (so a click arriving mid-flush is never lost or double-counted).
3. Writes **all** links' totals into Postgres `links.total_clicks` and `click_stats` using just **2 SQL queries** inside a transaction.
4. When the link owner calls `GET /links/:id/stats` ([src/routes/links.js](src/routes/links.js)), it reads straight from Postgres (`totalClicks`, `last30Days`, `topReferrers`, `topCountries`, `topUserAgents`).

**What if Redis dies suddenly?** At most the last **30 seconds** of un-flushed click counts are lost; every short link and all older stats in Postgres are completely safe.

---

## 5. Every New or Updated File

| File | Role |
|---|---|
| [ABUSE_AND_CLICKS_SPEC.md](ABUSE_AND_CLICKS_SPEC.md) | The spec written before coding (limits, algorithm, click data, 30 s flush, acceptable data loss). |
| [schema.sql](schema.sql) | Added `links.total_clicks` column and `click_stats (link_id, kind, bucket, clicks)` table. |
| [src/redis.js](src/redis.js) | Shared fast-fail Redis connection (`50 ms` timeout) for rate limiting and click counters. |
| [src/rateLimiter.js](src/rateLimiter.js) | `fixedWindow`, `slidingWindow`, and Express middlewares (`redirectLimiter`, `createLinkLimiter`). |
| [src/clickCounter.js](src/clickCounter.js) | `recordClick` (`INCR` + `HINCRBY` pipeline) and `flushOnce` / `startFlushWorker` (30 s batch upsert to Postgres). |
| [src/routes/redirect.js](src/routes/redirect.js) | Added `redirectLimiter` (per-IP) and replaced `INSERT INTO clicks` with `clickCounter.recordClick(...)`. |
| [src/routes/links.js](src/routes/links.js) | Added `createLinkLimiter` (per-user on `POST /links`) and updated `GET /links/:id/stats` to read `click_stats`. |
| [src/server.js](src/server.js) | Starts the 30 s flush worker on boot and runs a final flush on shutdown (`Ctrl+C`). |
| [tests/clickCounter.test.js](tests/clickCounter.test.js) | Unit tests for referrer, country, and browser User-Agent normalization. |
| [bench/abuse-and-clicks-check.js](bench/abuse-and-clicks-check.js) | End-to-end proof of Fixed vs Sliding window, `429` + `Retry-After`, Redis `INCR`/`HINCRBY`, and DB flush. |
