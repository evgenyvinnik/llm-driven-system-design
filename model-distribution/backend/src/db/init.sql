-- Model distribution schema. Every statement is idempotent so `npm run db:migrate` can rerun.
--
-- Sources of truth:
--   releases.manifest + signature  the signed manifest (self-verifying; hosts trust only the signature)
--   host disks                     which chunks a host really has (the tracker's view is rebuilt from them)
--   rollouts / rollout_hosts       the intent and progress of an activation
--   host disks (state.json)        what each host is actually serving; the controller reconciles to it

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('release_engineer', 'viewer', 'admin')),
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The fleet registry. The seed creates one row per simulated host; the tracker
-- keeps url, liveness and the activation pointers fresh from heartbeats.
CREATE TABLE IF NOT EXISTS hosts (
  id               TEXT PRIMARY KEY,
  rack             TEXT NOT NULL,
  url              TEXT,
  status           TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'live', 'lost')),
  current_version  TEXT,
  previous_version TEXT,
  cap_mibps        DOUBLE PRECISION,
  last_seen_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS releases (
  id          TEXT PRIMARY KEY,
  version     TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL DEFAULT 'release' CHECK (kind IN ('release', 'experiment')),
  artifact    TEXT NOT NULL,
  file_size   BIGINT NOT NULL,
  chunk_size  INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  root_hash   TEXT NOT NULL,
  manifest    JSONB NOT NULL,
  key_id      TEXT NOT NULL,
  signature   TEXT NOT NULL,
  health_fault_rate DOUBLE PRECISION,
  notes       TEXT,
  created_by  TEXT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS releases_created_idx ON releases (created_at DESC);

CREATE TABLE IF NOT EXISTS experiments (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('strategy', 'seeding')),
  params       JSONB NOT NULL,
  trials       JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  current_trial INTEGER NOT NULL DEFAULT 0,
  results      JSONB NOT NULL DEFAULT '[]'::jsonb,
  error        TEXT,
  created_by   TEXT REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS distributions (
  id                TEXT PRIMARY KEY,
  release_id        TEXT NOT NULL REFERENCES releases(id),
  version           TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('release', 'experiment')),
  strategy          TEXT NOT NULL CHECK (strategy IN ('rarest-first', 'tree', 'origin-only')),
  seeding           TEXT NOT NULL CHECK (seeding IN ('broad', 'few-fast')),
  seeds             TEXT[] NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  -- Network settings when it started, so its bounds are computed against what it actually had.
  params            JSONB NOT NULL,
  -- Test hook: a forged envelope served instead of the release's (admin only).
  manifest_override JSONB,
  experiment_id     TEXT REFERENCES experiments(id),
  trial_index       INTEGER,
  idempotency_key   TEXT UNIQUE,
  summary           JSONB,
  final_snapshot    JSONB,
  created_by        TEXT REFERENCES users(id),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS distributions_status_idx ON distributions (status, started_at DESC);
CREATE INDEX IF NOT EXISTS distributions_version_idx ON distributions (version, started_at DESC);
-- One distribution at a time, so measured runs don't share links; enforced here, not just checked.
CREATE UNIQUE INDEX IF NOT EXISTS distributions_one_running ON distributions ((true)) WHERE status = 'running';

-- A host's state for one version, as the host last reported it.
CREATE TABLE IF NOT EXISTS host_versions (
  host_id     TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  version     TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('downloading', 'verified', 'staged', 'active', 'rejected', 'evicted')),
  chunks_have INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (host_id, version)
);

-- One row per chunk fetch attempt: host, chunk and source peer. The id is the
-- host's transfer id, so a have-message resent after a lost response is a no-op.
CREATE TABLE IF NOT EXISTS transfers (
  id              TEXT PRIMARY KEY,
  distribution_id TEXT NOT NULL REFERENCES distributions(id) ON DELETE CASCADE,
  host_id         TEXT NOT NULL,
  chunk_index     INTEGER NOT NULL,
  source          TEXT NOT NULL,
  source_rack     TEXT NOT NULL,
  dest_rack       TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('ok', 'corrupt', 'error')),
  reason          TEXT,
  started_at      TIMESTAMPTZ NOT NULL,
  finished_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS transfers_dist_idx ON transfers (distribution_id, finished_at);
CREATE INDEX IF NOT EXISTS transfers_host_idx ON transfers (distribution_id, host_id, chunk_index);

-- Corrupt-chunk strikes; the tracker rebuilds bans from these after a restart.
CREATE TABLE IF NOT EXISTS peer_strikes (
  distribution_id TEXT NOT NULL REFERENCES distributions(id) ON DELETE CASCADE,
  source          TEXT NOT NULL,
  reporter        TEXT NOT NULL,
  chunk_index     INTEGER NOT NULL,
  reason          TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (distribution_id, source, reporter, chunk_index)
);

CREATE TABLE IF NOT EXISTS rollouts (
  id                       TEXT PRIMARY KEY,
  release_id               TEXT NOT NULL REFERENCES releases(id),
  version                  TEXT NOT NULL,
  status                   TEXT NOT NULL CHECK (status IN ('running', 'awaiting_promotion', 'paused', 'halted', 'rolling_back', 'rolled_back', 'completed', 'cancelled')),
  current_wave             INTEGER NOT NULL DEFAULT 0,
  waves                    JSONB NOT NULL,
  policy                   JSONB NOT NULL,
  wave_completed_at        TIMESTAMPTZ,
  blocked                  TEXT,
  max_unavailable_observed INTEGER NOT NULL DEFAULT 0,
  halted_reason            TEXT,
  idempotency_key          TEXT UNIQUE,
  created_by               TEXT REFERENCES users(id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at              TIMESTAMPTZ
);
-- One rollout in flight at a time: two people clicking "start" get the same one.
CREATE UNIQUE INDEX IF NOT EXISTS rollouts_one_active ON rollouts ((true))
  WHERE status IN ('running', 'awaiting_promotion', 'paused', 'halted', 'rolling_back');

CREATE TABLE IF NOT EXISTS rollout_hosts (
  rollout_id       TEXT NOT NULL REFERENCES rollouts(id) ON DELETE CASCADE,
  host_id          TEXT NOT NULL,
  wave             INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'activating', 'healthy', 'failed', 'skipped', 'rolling_back', 'rolled_back')),
  from_version     TEXT,
  activated_at     TIMESTAMPTZ,
  healthy_streak   INTEGER NOT NULL DEFAULT 0,
  unhealthy_streak INTEGER NOT NULL DEFAULT 0,
  reason           TEXT,
  last_probe       JSONB,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (rollout_id, host_id)
);

-- The event log behind every timeline in the UI.
CREATE TABLE IF NOT EXISTS events (
  id              BIGSERIAL PRIMARY KEY,
  at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind            TEXT NOT NULL,
  source          TEXT NOT NULL,
  distribution_id TEXT,
  rollout_id      TEXT,
  host_id         TEXT,
  detail          JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_at_idx ON events (at DESC);
CREATE INDEX IF NOT EXISTS events_dist_idx ON events (distribution_id, at DESC);
CREATE INDEX IF NOT EXISTS events_rollout_idx ON events (rollout_id, at DESC);
