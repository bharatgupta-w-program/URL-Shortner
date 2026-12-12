# Caching, explained (for someone who doesn't code yet)

## The big idea in one picture
Every time someone clicks a short link (`GET /abc1234`), the server has to find out where `abc1234` points.

- **Before:** ask Postgres (the database) every single time. Postgres is reliable but each question costs a few milliseconds.
- **After:** ask Redis first. Redis keeps data in memory (RAM), so it answers in well under a millisecond.
  Only if Redis doesn't know (a "miss") do we ask Postgres, and then we tell Redis the answer so next time it knows.

That pattern is called **cache-aside**: the cache sits *beside* the database, and the app decides when to use it.

```mermaid
flowchart LR
  A["Click /abc1234"] --> B{"In Redis?"}
  B -- "yes (HIT)" --> D["Redirect 302"]
  B -- "no (MISS)" --> C["Ask Postgres"]
  C --> E["Save answer in Redis with TTL"]
  E --> D
```

## Words you'll see
| Word | Meaning |
|---|---|
| **Cache** | A fast, temporary copy of data. Allowed to be wiped at any time. |
| **Redis** | The program that holds the cache in memory. Runs in Docker on port 6379. |
| **Hit / Miss** | Hit = Redis had the answer. Miss = it didn't, so we asked Postgres. |
| **Hit ratio** | hits ÷ (hits + misses). 0.99 means 99 of 100 clicks never touched the DB for the lookup. |
| **TTL** (time to live) | How many seconds Redis keeps a key before deleting it by itself. |
| **Negative caching** | Also remembering "this slug does NOT exist", so bots hammering fake links don't hit the DB. |
| **Invalidation** | Deleting a cache entry because the real data changed. |
| **p50 / p95 / p99** | Sort all response times. p95 = 95% of requests were faster than this. It shows the "slow tail" that averages hide. |
| **req/s** | Requests handled per second (throughput). |
| **autocannon** | A tool that fires thousands of requests at the server to measure speed. |

## Every file, what it does
| File | New/changed | What it does |
|---|---|---|
| [CACHE_SPEC.md](CACHE_SPEC.md) | new | The plan written *before* coding: what's cached, key name, TTLs, rules, target. Results at the bottom. |
| [docker-compose.yml](docker-compose.yml) | new | Starts Postgres (port 5434) and Redis (port 6379) with one command: `docker compose up -d`. |
| [.env](.env) | new | Settings: where the DB and Redis are, and `CACHE_ENABLED=1/0`. |
| [src/cache.js](src/cache.js) | new | **The cache itself.** `get` (look up), `set` (store with TTL), `invalidate` (delete), hit/miss counters. Every Redis error is caught and treated as a miss. |
| [src/routes/redirect.js](src/routes/redirect.js) | changed | The click handler. Now: ask cache → if miss, ask DB → store in cache → redirect. |
| [src/routes/links.js](src/routes/links.js) | changed | Create/update/delete links. After each DB change it calls `cache.invalidate(slug)`. Added `PATCH /links/:id` (update). |
| [src/app.js](src/app.js) | changed | Added `GET /health/cache` which shows hits, misses, errors, hit ratio. |
| [bench/seed.js](bench/seed.js) | new | Puts 1,000 test links (`bench0000`...`bench0999`) into the DB. |
| [bench/redirect-bench.js](bench/redirect-bench.js) | new | Runs autocannon: 50 users at once for 20 s, prints req/s, p50/p95/p99, hit ratio, saves JSON in `bench/results/`. |
| [bench/cache-check.js](bench/cache-check.js) | new | Automatic proof that every rule works (17 checks), including stopping Redis to test the fallback. |
| [package.json](package.json) | changed | Added libraries `ioredis` (talks to Redis) and `autocannon`, plus shortcut commands. |

## Reading `src/cache.js` line by line (the important parts)
```js
redis = new Redis(REDIS_URL, {
  commandTimeout: 50,         // if Redis takes > 50 ms, give up and use the DB
  enableOfflineQueue: false,  // if Redis is disconnected, fail instantly (don't wait)
  maxRetriesPerRequest: 0,    // don't retry; the DB is our backup
  retryStrategy: ...          // keep reconnecting in the background
});
```
These four settings are what make "Redis down → still works" true. Without them, a dead Redis would make every click hang.

```js
const raw = await redis.get('link:v1:' + slug);   // ask Redis
if (raw === null) { stats.misses++; return null; } // not there = miss
stats.hits++; return JSON.parse(raw);              // there = hit
```
`try { ... } catch { return null }` around it means *any* Redis problem looks like a normal miss.

```js
redis.set(key, JSON.stringify(entry), 'EX', ttl)   // EX = expire after ttl seconds
```
Live links: 3600 s (1 h), but never longer than the link's own expiry. Not-found/deleted: 60 s.

## Commands you can run yourself
```powershell
docker compose up -d          # start Postgres + Redis
npm run seed                  # add 1,000 test links (once)
npm run cache-check           # prove all caching rules work (17 PASS lines)
npm run bench -- baseline cache=0   # benchmark WITHOUT cache
npm run bench -- cached   cache=1   # benchmark WITH cache
npm start                     # run the server on http://localhost:3000
```
Peek inside Redis: `docker exec -it urlshort-redis redis-cli` then `KEYS link:*`, `GET link:v1:bench0001`, `TTL link:v1:bench0001`.
