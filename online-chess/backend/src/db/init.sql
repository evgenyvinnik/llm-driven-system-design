-- Online chess schema. Every statement is idempotent, so `npm run db:migrate` is safe to rerun.
-- PostgreSQL is the source of truth: a move exists when its row commits.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin      BOOLEAN NOT NULL DEFAULT FALSE,
  -- House bots are played by the game's writer itself (game/bot-policy.ts).
  is_bot        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One Glicko-2 rating per user per category (bullet, blitz, rapid, classical).
CREATE TABLE IF NOT EXISTS ratings (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category     TEXT NOT NULL CHECK (category IN ('bullet', 'blitz', 'rapid', 'classical')),
  rating       DOUBLE PRECISION NOT NULL DEFAULT 1500,
  rd           DOUBLE PRECISION NOT NULL DEFAULT 350,
  volatility   DOUBLE PRECISION NOT NULL DEFAULT 0.06,
  games_played INTEGER NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, category)
);

CREATE TABLE IF NOT EXISTS games (
  id                 TEXT PRIMARY KEY,
  white_id           TEXT NOT NULL REFERENCES users(id),
  black_id           TEXT NOT NULL REFERENCES users(id),
  time_control       TEXT NOT NULL,              -- '3+2' = 3 minutes, 2 s increment
  base_ms            INTEGER NOT NULL CHECK (base_ms > 0),
  increment_ms       INTEGER NOT NULL CHECK (increment_ms >= 0),
  category           TEXT NOT NULL,
  rated              BOOLEAN NOT NULL DEFAULT TRUE,
  source             TEXT NOT NULL DEFAULT 'matchmaking' CHECK (source IN ('matchmaking', 'bot', 'admin', 'seed', 'exhibition')),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished', 'aborted')),
  result             TEXT CHECK (result IN ('1-0', '0-1', '1/2-1/2')),
  end_reason         TEXT,
  initial_fen        TEXT NOT NULL,
  fen                TEXT NOT NULL,
  ply                INTEGER NOT NULL DEFAULT 0,
  -- Bumped by every state change (move, draw offer, writer change, end): the event sequence number.
  version            INTEGER NOT NULL DEFAULT 0,
  -- Remaining time of each side, valid as of clock_at. The side to move's clock runs from clock_at.
  white_ms           INTEGER NOT NULL,
  black_ms           INTEGER NOT NULL,
  clock_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  abort_deadline     TIMESTAMPTZ,
  -- Each side's window for its first move (black's starts at white's first move).
  abort_ms           INTEGER NOT NULL DEFAULT 30000,
  draw_offer         TEXT CHECK (draw_offer IN ('white', 'black')),
  spectator_delay_ms INTEGER NOT NULL DEFAULT 15000,
  bot_think_ms       INTEGER,
  -- Fencing: the writer that last claimed the game. Every writer UPDATE checks writer_token = its own.
  writer_token       BIGINT NOT NULL DEFAULT 0,
  writer_instance    TEXT,
  white_rating       INTEGER,
  black_rating       INTEGER,
  white_rating_diff  INTEGER,
  black_rating_diff  INTEGER,
  -- Set in the transaction that applies ratings, so a retried finish can't rate a game twice.
  ratings_applied    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at           TIMESTAMPTZ,
  CHECK (white_id <> black_id),
  CHECK ((status = 'active') = (result IS NULL AND end_reason IS NULL) OR status = 'aborted')
);

CREATE INDEX IF NOT EXISTS games_active_idx ON games (created_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS games_white_idx ON games (white_id, created_at DESC);
CREATE INDEX IF NOT EXISTS games_black_idx ON games (black_id, created_at DESC);
CREATE INDEX IF NOT EXISTS games_ended_idx ON games (ended_at DESC) WHERE status <> 'active';

-- The move log. A game is rebuilt by replaying it; clocks after each move are stored with it.
CREATE TABLE IF NOT EXISTS moves (
  game_id        TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply            INTEGER NOT NULL CHECK (ply >= 1),
  uci            TEXT NOT NULL,
  san            TEXT NOT NULL,
  fen_after      TEXT NOT NULL,
  by_user_id     TEXT NOT NULL REFERENCES users(id),
  -- Client-generated id: a retried move with the same id is applied at most once.
  client_move_id TEXT NOT NULL,
  -- Server-measured: time since the turn started, lag credit given (<= the cap) and time charged.
  think_ms       INTEGER NOT NULL DEFAULT 0,
  lag_credit_ms  INTEGER NOT NULL DEFAULT 0,
  charged_ms     INTEGER NOT NULL DEFAULT 0,
  white_ms       INTEGER NOT NULL,
  black_ms       INTEGER NOT NULL,
  client_ts      TIMESTAMPTZ,
  server_ts      TIMESTAMPTZ NOT NULL DEFAULT now(),
  writer_token   BIGINT NOT NULL,
  PRIMARY KEY (game_id, ply),
  UNIQUE (game_id, client_move_id)
);

-- Matchmaking tickets. Pairing locks waiting tickets with FOR UPDATE SKIP LOCKED and
-- marks both matched in the transaction that creates the game.
CREATE TABLE IF NOT EXISTS match_tickets (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  time_control  TEXT NOT NULL,
  category      TEXT NOT NULL,
  rating        INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'matched', 'cancelled')),
  game_id       TEXT REFERENCES games(id),
  matched_range INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  matched_at    TIMESTAMPTZ
);

-- A player has at most one waiting ticket.
CREATE UNIQUE INDEX IF NOT EXISTS match_tickets_one_waiting ON match_tickets (user_id) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS match_tickets_queue_idx ON match_tickets (time_control, created_at) WHERE status = 'waiting';

-- One row per player per rated game. The primary key is a second guard against double rating.
CREATE TABLE IF NOT EXISTS rating_history (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id       TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  category      TEXT NOT NULL,
  rating_before DOUBLE PRECISION NOT NULL,
  rating_after  DOUBLE PRECISION NOT NULL,
  rd_after      DOUBLE PRECISION NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_id)
);

CREATE INDEX IF NOT EXISTS rating_history_user_idx ON rating_history (user_id, category, created_at);

-- Every writer claim: initial acquisition or takeover after a lease expired.
CREATE TABLE IF NOT EXISTS writer_events (
  id                BIGSERIAL PRIMARY KEY,
  game_id           TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  instance_id       TEXT NOT NULL,
  previous_instance TEXT,
  token             BIGINT NOT NULL,
  reason            TEXT NOT NULL CHECK (reason IN ('acquire', 'takeover')),
  ply               INTEGER NOT NULL,
  -- Clock credit given back to the side to move for the outage (takeover only).
  outage_credit_ms  INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS writer_events_created_idx ON writer_events (created_at DESC);
CREATE INDEX IF NOT EXISTS writer_events_game_idx ON writer_events (game_id, created_at);
