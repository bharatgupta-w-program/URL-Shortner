# Line-by-line review checklist (tick as you read)

**schema.sql**
- [ ] UNIQUE on slug exists *by constraint name* (`links_slug_key`); the code matches on that name.
- [ ] No second plain index on slug (the UNIQUE one already serves lookups: redundant otherwise).
- [ ] Partial index predicate matches the WHERE in GET /links, so Postgres can use it.
- [ ] clicks FK + index on (link_id, clicked_at).

**slug.js**
- [ ] Uses crypto, not Math.random. No `% 62` on random bytes (modulo bias).
- [ ] Reserved list covers every real top-level route.

**urlValidator.js** (highest risk, read twice)
- [ ] Allow-list of protocols, not a block-list.
- [ ] IPv6 brackets stripped before net.isIP. IPv4-mapped IPv6 handled.
- [ ] `new URL` normalizes `0x7f.1` and `2130706433` to 127.0.0.1 (tests prove it).
- [ ] DNS result checked with `all: true` (any private address rejects).
- [ ] Self-loop compares hostnames, case-insensitively.

**routes/links.js**
- [ ] Retry loop only retries on the slug unique violation, rethrows everything else.
- [ ] Custom slug conflict returns 409, doesn't retry.
- [ ] Every query is parameterized. No string-built SQL.
- [ ] Ownership check on stats/delete; 404 not 403.

**routes/redirect.js**
- [ ] 302 + no-store. 410 vs 404 correct. Click insert is NOT awaited and has `.catch`.
- [ ] req.ip only trustworthy because `trust proxy` is off unless behind your proxy.

**app.js**
- [ ] /links mounted before /:slug. Body size limited. JSON parse error handled.

## Known gaps to decide on (not bugs, scope)
- Auth is a stub header. No rate limiting on POST /links or the redirect. DNS rebinding (see SPEC).
- Clicks table grows forever: later add partitioning or a daily rollup table.
