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
