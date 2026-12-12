# Prompts to give the AI (paste SPEC.md first, every time)

## 1. (20 min) Scaffold
"Here is my spec. Generate a Node/Express + pg project: schema.sql, src/db.js, src/slug.js,
src/urlValidator.js, src/routes/links.js, src/routes/redirect.js, src/app.js. Follow the spec exactly.
Don't add features, libraries or abstractions I didn't list. List every assumption you made."

## 2. (30 min) Slug generation + collisions
"Implement slug generation as random base62 length 7 using crypto.randomInt. Collision handling must rely on the
UNIQUE index and retry on Postgres error 23505 (max 5), never SELECT-then-INSERT. Custom slugs: 3-32 chars,
reserved list, 409 on conflict. Explain why Math.random and modulo bias are wrong here."

## 3. (20 min) Redirect + URL validation
"Write GET /:slug returning 302 with Cache-Control no-store; 404 unknown, 410 expired/deleted; click insert must be
fire-and-forget. Write validateTargetUrl: allow-list http/https only, reject credentials, localhost, private/loopback/
link-local IPv4+IPv6 (incl. 169.254.169.254, IPv4-mapped IPv6, decimal/hex IPs), resolve DNS and reject private results,
block self-loop. Include tests for javascript:, data:, 127.0.0.1, [::1], 0x7f.1."

## 4. (20 min) Indexes
"Given these queries (paste them), propose indexes. Justify each with the query it serves. Which index is redundant?
Show how I'd verify with EXPLAIN ANALYZE."
