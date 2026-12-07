-- File cache: PostgreSQL holds identity and authorization, the source of
-- truth for who may read what. Cached bytes and each node's index live on the
-- node's own disk (journal + objects), never here.
-- Idempotent: safe to run on every start.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  tenant        TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A namespace is a prefix of the origin bucket (objects live at <name>/<path>)
-- plus its freshness and stale-serving policy.
CREATE TABLE IF NOT EXISTS namespaces (
  name                   TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  display_name           TEXT NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  -- Serve without asking the origin for this long after it last confirmed the version.
  max_age_seconds        INTEGER NOT NULL DEFAULT 30 CHECK (max_age_seconds >= 0),
  -- During an origin failure, serve a cached version stale by at most this much. 0 = never.
  stale_if_error_seconds INTEGER NOT NULL DEFAULT 0 CHECK (stale_if_error_seconds >= 0),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS namespace_grants (
  id             BIGSERIAL PRIMARY KEY,
  namespace      TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'tenant')),
  principal      TEXT NOT NULL,
  permission     TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read')),
  granted_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (namespace, principal_type, principal)
);
CREATE INDEX IF NOT EXISTS idx_grants_principal ON namespace_grants (principal_type, principal);

-- One row. Every grant or policy change bumps the version in the same
-- transaction; nodes reload when the version they hold is older.
CREATE TABLE IF NOT EXISTS acl_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO acl_state (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS audit_log (
  id         BIGSERIAL PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log (created_at DESC);
