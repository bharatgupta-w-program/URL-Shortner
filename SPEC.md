# Project 2 — URL Shortener + Click Analytics: SPEC (written before prompting)

## Stack (my choices)
- Node.js 20+ / Express: already my strongest backend stack, so review time goes on design, not syntax.
- PostgreSQL + `pg` (raw SQL, no ORM): I need to *see* the unique index, the partial index and the queries.
- Built-ins only for slugs/validation (`crypto`, `URL`, `net`, `dns`): fewer dependencies to trust.
- `node:test` for tests. Auth is a stub header for now; swap in JWT later.

## Endpoints
| Method | Path | Auth | Success | Errors |
|---|---|---|---|---|
| POST | /links `{url, customSlug?, expiresAt?}` | yes | 201 `{id, slug, shortUrl, ...}` | 400 invalid, 409 slug taken, 503 no slug allocated |
| GET | /:slug | no | 302 to target | 404 unknown, 410 expired/deleted |
| GET | /links/:id/stats | yes (owner) | 200 total, last 30 days, top referrers | 404 (also for other users' links) |
| GET | /links | yes | 200 my links, newest first, keyset pagination | |
| DELETE | /links/:id | yes (owner) | 204 soft delete | 404 |

## Slug rules
- Generated: 7 chars, base62 (0-9A-Za-z), from `crypto.randomInt` (uniform). 62^7 ≈ 3.5e12.
- Why random, not hash or counter: a hash of the URL makes the same URL collide across users and
  needs a salt anyway; a counter is guessable (enumeration of every link). Random is unguessable and simple.
- Collisions: UNIQUE(slug) in the DB is the source of truth. INSERT, and on error 23505 retry (max 5).
  No SELECT-then-INSERT (race condition).
- Custom slugs: 3-32 chars `[A-Za-z0-9_-]`, case-sensitive, not in the reserved list
  (links, api, health, admin, ...). Taken means 409, never silently altered.

## Redirect: 302, not 301
301 is cached by browsers "forever", so repeat clicks never reach my server (analytics undercount)
and expiry/deletion can't take effect for those browsers. 302 + `Cache-Control: no-store` keeps me in the loop.
Trade-off: slightly more load and no SEO link-equity transfer. Fine for this product.

## Edge cases
| Case | Behaviour |
|---|---|
| Unknown / malformed slug | 404 |
| Expired (`expires_at <= now`) | 410 Gone |
| Deleted | 410 Gone (soft delete keeps click history) |
| Invalid URL / too long (>2048) / has credentials | 400 |
| Scheme not http/https (javascript:, data:, file:) | 400 (allow-list) |
| Private/loopback/link-local/metadata IP, localhost, .local, hostnames resolving to private IPs | 400 |
| Self-loop (target host == BASE_URL host) | 400 |
| `expiresAt` in the past | 400 |

Known limit: DNS is checked at creation only (DNS rebinding could change it later). Mitigation: re-check at redirect or
fetch through an egress proxy if this ever fetches targets server-side. A redirector doesn't fetch, so risk is low.

## Indexes
- `links(slug)` UNIQUE: collision guard + the hot redirect lookup.
- `links(user_id, created_at DESC, id DESC) WHERE deleted_at IS NULL`: per-user listing, partial so deleted rows don't bloat it.
- `clicks(link_id, clicked_at)`: stats queries.

## Analytics
Insert into `clicks` fire-and-forget after resolving the link (never block/fail the redirect). Store referrer,
user-agent, salted SHA-256 of IP (no raw IPs).
