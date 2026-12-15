-- Run: npm run migrate   (needs DATABASE_URL)

CREATE TABLE IF NOT EXISTS links (
  id          BIGSERIAL PRIMARY KEY,
  slug        TEXT        NOT NULL,
  target_url  TEXT        NOT NULL,
  user_id     BIGINT      NOT NULL,            -- stub auth; add FK to users when you build auth
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ,                     -- NULL = never expires
  deleted_at  TIMESTAMPTZ,                     -- soft delete, keeps click history
  CONSTRAINT links_slug_key UNIQUE (slug),     -- the collision guard AND the redirect lookup index
  CONSTRAINT links_slug_format CHECK (slug ~ '^[A-Za-z0-9_-]{3,32}$')
);

-- Per-user listing: "my newest links", live ones only. Partial index stays small.
CREATE INDEX IF NOT EXISTS links_user_created_idx
  ON links (user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS clicks (
  id          BIGSERIAL PRIMARY KEY,
  link_id     BIGINT      NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  clicked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  referrer    TEXT,
  user_agent  TEXT,
  ip_hash     TEXT                              -- salted SHA-256, never the raw IP
);

-- Stats queries: WHERE link_id = $1 [AND clicked_at >= ...]
CREATE INDEX IF NOT EXISTS clicks_link_time_idx ON clicks (link_id, clicked_at);

-- === Session 3: Aggregated counters flushed from Redis every 30 s ===
-- Total clicks lives directly on the link row (updated from Redis INCR clicks:total:{id}).
ALTER TABLE links ADD COLUMN IF NOT EXISTS total_clicks BIGINT NOT NULL DEFAULT 0;

-- Breakdown counters (updated from Redis HINCRBY clicks:dim:{id} <kind>:<bucket> 1).
-- kind is one of:
--   'day'     -> UTC date 'YYYY-MM-DD'
--   'ref'     -> referrer hostname (e.g. 'google.com') or '(direct)'
--   'country' -> 2-letter ISO code (e.g. 'IN', 'US') or '(unknown)'
--   'ua'      -> browser/client family ('Chrome', 'Firefox', 'Safari', 'Edge', 'Bot', 'CLI', 'Other')
CREATE TABLE IF NOT EXISTS click_stats (
  link_id  BIGINT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  kind     TEXT   NOT NULL CHECK (kind IN ('day', 'ref', 'country', 'ua')),
  bucket   TEXT   NOT NULL,
  clicks   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (link_id, kind, bucket)
);

-- === Authenticated Users ===
CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,
  email         TEXT        NOT NULL UNIQUE,
  password_hash TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
