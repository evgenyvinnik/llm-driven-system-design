# Online Chess (Rookery) - Architecture

## System Overview

Rookery is a real-time chess platform: players seek opponents in time-control pools, play with server-run clocks, reconnect without losing moves, and other people watch on a delayed broadcast. The rules of chess are the easy part (`chess.js` validates moves). The design problem is everything around a game: which server holds the authoritative state, how clocks are measured and who decides a flag fall, what happens when a move, a resignation and a timeout arrive at the same instant, how a dropped client catches up, and how matchmaking and spectating scale.

Learning goals:

- One serialized writer per game, located by a lease and protected by a fencing token
- Server-measured clocks with bounded lag compensation, and server-side flag detection
- Gateways that hold connections, separate from game services that hold games
- Snapshot-plus-event-stream reconnect with version numbers and idempotent moves
- Atomic matchmaking with a widening rating window, and ratings applied exactly once
- A read-only, delayed spectator fan-out over pub/sub

## Requirements

### Functional Requirements

1. Sign in; seek a game in a pool (1+0, 3+2, 5+3, 10+5, 30+0); play a house bot
2. Play a game: drag, click or keyboard moves; offer, accept or decline a draw; resign; abort before both sides have moved
3. Every chess ending: checkmate, stalemate, threefold repetition, fifty-move rule, insufficient material, resignation, agreement, flag fall (a draw if the opponent can't mate), abort when a first move isn't made in time
4. Clocks with increments, run and enforced by the server
5. Reconnect mid-game without losing or duplicating a move
6. Watch any live game with a broadcast delay; see spectator counts
7. Browse finished games and replay them move by move; see rating history
8. Admin: games per writer, failovers, queue sizes, chaos tools

### Non-Functional Requirements

| Requirement | Target (production) | Why |
|-------------|---------------------|-----|
| Move round trip (client → writer → both clients) | p99 < 150 ms within a region | Bullet chess is unplayable above ~200 ms of added delay |
| Clock accuracy | Server error < 50 ms per move | A clock decides games; it must be the server's |
| Writer failover | Game resumes < 10 s after a writer dies | A few seconds is tolerable; losing a game is not |
| Durability | No acknowledged move is ever lost | The move log is the game |
| Availability | 99.95% for play, lower for archive/profile | Play is the product |
| Concurrency | 500k concurrent games, 5M connected sockets | Large online chess sites run in this range at peak |
| Spectators | 1M viewers on a single top game | World-championship broadcasts |

## Capacity Estimation

### Production Scale (assumptions)

- 500k concurrent games, a move every ~10 s per game on average: **50k moves/s**, each a small transaction (one row update, one row insert): ~100 bytes of move data, ~500 bytes with indexes and WAL.
- 5M sockets (players, lobby browsers, spectators). At ~30 KB of memory per idle WebSocket in a Node process, ~150 GB of gateway memory: on the order of 100 gateway hosts.
- Writer state per game: a `chess.js` instance plus clocks, a few KB. 500k games fit in ~5 GB across the game-service fleet; CPU (move generation, timers) and PostgreSQL commits dominate, not memory.
- Move log growth: 50k moves/s × 86,400 s ≈ 4.3B moves/day ≈ 2 TB/day raw. Finished games move to cold storage (a compact PGN-like blob per game) after a retention window.
- Pub/sub: one channel per game. 50k events/s published, each delivered to 2-3 gateway subscribers typically, and to every gateway with a spectator of that game.

### Local Development Scale

Two gateways, two game services, one PostgreSQL, one Valkey on a laptop. The load script plays 60 concurrent bot games across both gateways and both writers: 5,121 moves in 12.8 s (400 moves/s), move-ack latency p50 23 ms, p90 52 ms, p99 126 ms, max 331 ms, games split 31/29 between the writers. The writer's time is dominated by its PostgreSQL commit.

## High-Level Architecture

```
                         ┌───────────────────────────┐
  browsers, apps ───────▶│  L4/L7 load balancer       │  (sticky only for the WebSocket's lifetime)
                         └─────┬──────────────┬──────┘
                               │              │
                 ┌─────────────▼──┐      ┌────▼───────────┐
                 │  Gateway A      │ ...  │  Gateway N      │   hold sockets, sessions, RTT,
                 │  REST + WS      │      │  REST + WS      │   spectator delay buffers
                 └──┬─────────┬────┘      └──┬─────────┬────┘
        commands    │         │ subscribe    │         │
      (by game id)  │         ▼              │         ▼
                    │   ┌──────────────────────────────────┐
                    │   │  Valkey: leases, instance registry│
                    │   │  sessions, pub/sub game channels  │
                    │   └──────────────────────────────────┘
                    ▼                    ▲ publish (after commit)
        ┌───────────────────┐   ┌────────┴──────────┐
        │ Game service 1     │   │ Game service M     │   one serialized writer per game,
        │ writers + timers   │   │ writers + timers   │   clocks, bots, matchmaking sweep
        └─────────┬─────────┘   └─────────┬─────────┘
                  │ fenced transactions    │
                  ▼                        ▼
        ┌────────────────────────────────────────────┐
        │ PostgreSQL (sharded by game id at scale)    │  move log, games, tickets, ratings
        └────────────────────────────────────────────┘
                  │ finished games
                  ▼
        ┌──────────────────────┐        ┌─────────────────────────────┐
        │ Archive store (blobs) │        │ Broadcast tier + CDN         │  delayed spectator
        └──────────────────────┘        │ (large audiences, see below) │  segments
                                        └─────────────────────────────┘
```

**Why the gateway is a separate tier.** Gateways hold connections; game services hold games. The two scale on different axes: sockets grow with every connected person (players, lobby browsers, spectators) and are memory- and file-descriptor-bound, while game state grows with active games and is CPU- and consistency-bound. Separating them means a gateway deploy (which drains connections) never moves a game, a crashed writer never drops a socket, and the two players of one game can sit on different gateways. The cost is one internal hop per command (about 1-2 ms locally) and the routing machinery below.

## Core Components

### The serialized writer

Every game has exactly one writer at a time: a `GameWriter` object inside one game-service process (`backend/src/game-service/writer.ts`). All commands for the game go through one promise chain: moves, resignations, draw offers, aborts, and the writer's own timers (flag fall, abort deadline, house-bot moves). Each command is stamped with its arrival time *before* it waits in the chain, so queueing inside the writer is never charged to a player.

Processing one command is: **decide → persist → apply → publish → re-arm timers**.

- *Decide* is a pure function (`game/engine.ts`) of the state, the command and its arrival time. It never mutates anything, which is what makes the race rules unit-testable.
- *Persist* is one fenced PostgreSQL transaction: the game row update (guarded by the writer's token and the expected version), the move row, and, if the game ended, the result and the rating update.
- Only after the commit does the writer *apply* the decision to memory and *publish* the event. A decision that fails to persist is not applied, so memory never runs ahead of the database.

### Routing a game to its writer: lease plus fencing token

```
lease:game:{id} = "{instanceId}|{nonce}"   SET NX PX 3000, renewed every 1 s (Lua compare-and-expire)
games.writer_token                          incremented by the claim transaction; every write checks it
```

The lease in Valkey decides who *should* write. The fencing token in PostgreSQL decides whose writes are *accepted*. A writer that was paused past its lease (GC pause, SIGSTOP, a laptop sleep) still believes it owns the game; when it wakes, its next `UPDATE ... WHERE writer_token = $mine` touches zero rows, it learns it was fenced, and it drops the game. Its renewal also fails, because the holder string includes a per-acquisition nonce. PostgreSQL is the fencing authority, so even if Valkey lost every key, a second writer could not corrupt a game.

Gateways find the writer by reading the lease. If there is none, they send the command to the game's *preferred* instance: rendezvous hashing over the live instances in the registry (`gs:instances` + `gs:live:{id}` heartbeat keys). That instance acquires the lease and claims the game. Each game service also sweeps active games with no lease every second and claims those it prefers, so a game with no traffic (waiting on a flag fall) still gets a writer after a crash.

### Claiming a game and rebuilding it

The claim transaction (`game-service/repo.ts`):

1. `SELECT ... FOR UPDATE` the game row; bump `writer_token`.
2. Read the move log and replay it through `chess.js` (repetition detection needs the full history, which is why the position is rebuilt by replay, not loaded from a FEN).
3. Checkpoint the clock (below), bump `version`, record a `writer_events` row (`acquire` or `takeover`).
4. Commit; publish a `writer` event so clients pick up the new clock and see the version advance.

### Clocks

- The writer measures elapsed time with a monotonic clock, from the moment the turn started (the commit of the previous move) to the moment the move *arrived* at the writer.
- No clock runs before ply 2. Each side's first move has an abort window instead (30 s); white's first move starts black's window.
- **Lag compensation.** The gateway measures each socket's round-trip time with app-level ping/pong (an EWMA updated every 2 s) and sends half of it as `lagMs` with each move. The writer credits `min(lagMs, 300 ms, elapsed)`. The cap is the defence: a client that delays its pongs to look laggy gains at most 300 ms per move. 300 ms covers the one-way latency of nearly every honest connection (same continent 20-80 ms, intercontinental 100-150 ms, mobile 150-250 ms), so honest players lose nothing and a cheat gains no more than an honest slow connection gets.
- **Flag fall** is detected by the server. The flag timer fires at `remaining + cap`, because a move already in flight could still be credited up to the cap. A move whose charged time reaches the remaining time flags on arrival, so the timer and a late move always agree. Clients only interpolate the display between server updates.
- **Increment** is added after each move once the mover's clock was running.
- **Failover.** The game row stores both clocks as of `clock_at`, written with every move. On takeover, the side to move is charged only for the time the old writer was demonstrably alive after that (its instance heartbeat `gs:alive:{id}` records each renewal), not for the outage. The uncertainty is one renewal interval, resolved in the player's favour. In the live test, white's turn spanned a 2.6 s outage and was charged 209 ms.
- **A long host pause.** Monotonic time on macOS does not advance during sleep, so no player is charged for a laptop sleep. Leases do lapse: on wake, writers find their renewals refused, drop their games, and re-claim them with a fresh token (the admin view shows these as takeovers by the same instance). Abort deadlines are wall-clock, so an unstarted game may abort right after a wake.

### Simultaneous actions

Commands are decided in arrival order at the writer, and a deadline (flag fall at `remaining + cap`, or the abort deadline) is a virtual event at its time. So a resignation that arrives after white's flag fell finds the game already lost on time, even if the flag timer hasn't run yet. Exactly one command ends the game; every later one is rejected with `game_over` and the final state. In the live test, 24 rounds of a move, a resignation and a flag fall fired at the same instant from two gateways ended in one consistent result each time (6 move-then-resignation, 6-10 resignation, 8-12 timeout across runs).

### Game rules and endings

`chess.js` validates moves and detects checkmate, stalemate, insufficient material, threefold repetition and the fifty-move rule. Repetition and fifty-move draws are automatic (no claim needed), a simplification for an online UI. On a flag fall, the game is a draw if the opponent has only a king, or a king and one minor piece (`rules.ts`, `canCheckmate`). That is the USCF-style rule most sites use; FIDE's wording ("any series of legal moves") also counts helpmates like K+N against K+pawn, which needs a search.

### Gateways and the socket protocol

- Identity is taken from the session cookie at upgrade. Messages are parsed with a zod schema that strips unknown fields, so a forged `userId` never reaches the writer; the gateway adds the session's user id to every command it forwards. Browsers' `Origin` is checked at upgrade.
- `join {gameId, role, lastPly}` subscribes the socket to the game's Valkey channel *first*, then reads the snapshot from PostgreSQL, sends it, and replays any events that arrived meanwhile, skipping versions the snapshot already had. A player gets the moves after `lastPly`; a spectator gets the delayed view.
- Commands from one socket for one game are chained, so a player's own actions keep their order.
- Chaos hooks: artificial latency per user (both directions, order preserved; every gateway applies it) and server-side socket drops broadcast to all gateways.

### Reconnecting

Every event carries the game's `version`. A client that sees a gap (version > last + 1) or reconnects sends `join` with its last ply; the gateway returns the missing moves and the current state. The client keeps at most one pending move; after a reconnect, if the snapshot doesn't contain it and the position is still at its ply, the client resends it with the same move id. The writer answers a known move id with `duplicate`, even after the game ended, so a move is applied at most once.

### Matchmaking

Tickets live in `match_tickets` (one waiting ticket per player, enforced by a partial unique index). A ticket's acceptable range widens in steps while it waits: ±100, then +50 every 5 s locally (every 10 s in production), up to ±600. Two tickets pair only if each is inside the other's range, so a player who has waited long can't drag a fresh one into a lopsided game.

Pairing is one transaction: lock the queue's waiting tickets with `FOR UPDATE SKIP LOCKED`, choose pairs oldest-first by closest rating, create each game and mark both tickets matched. Both game services sweep every second and the gateway also pairs immediately after a seek; a ticket locked by one sweeper is invisible to the others, so no ticket is matched twice. A player with a matchmaking game in progress can't seek again: the check runs *after* the ticket insert, because the insert is what waits for a concurrent pairing of the player's old ticket (the live test found the race when the check ran first).

### Ratings

Glicko-2 per category (bullet, blitz, rapid, classical), one game per rating period, as most online chess sites run it. Chosen over Elo because each rating carries a deviation: a new player's rating moves quickly and settles as games accumulate, and matchmaking could widen the search for uncertain ratings. Ratings are applied in the same transaction that finishes the game, guarded by `UPDATE games SET ratings_applied = true WHERE ... AND NOT ratings_applied`. A retried finish, a new writer after a failover or an admin "reapply" all hit the guard. `rating_history (user_id, game_id)` is a second guard, and both rating rows are locked in user-id order so two games ending at once for the same player can't deadlock or lose an update.

### Spectators

Spectators share the game's pub/sub channel, but the gateway releases each move and the result to a spectator socket only at `commit time + delay` (15 s by default; per game). The snapshot a spectator gets is the position as of `now − delay`, with draw offers and an unannounced result withheld. The delay is enforced on the server for both the socket and REST (`GET /games/:id`, the archive and the live list), so reading the protocol can't get around it. Spectator sockets are read-only: a move from a socket that joined to watch is rejected at the gateway, and the writer separately rejects anyone who isn't a player. Each gateway publishes its local count to a Valkey hash every 2 s; counts from a gateway that stops reporting expire after three intervals.

**At large spectator counts** the per-socket timer becomes the problem: 1M spectators of one game means 1M timers per move. The fix is a per-game delay queue per gateway (one timer per move, then a loop over that game's spectator sockets), and beyond that a broadcast tier: one subscriber per region consumes the game channel, holds the delay buffer once, and publishes delayed segments that a CDN caches (everyone sees the same delayed stream, which is what makes it cacheable). Counts become approximate (per-region counters or HyperLogLog), and the live list stops updating per spectator.

## Database Schema

The full schema is `backend/src/db/init.sql`. The tables that carry the design:

```sql
CREATE TABLE games (
  id TEXT PRIMARY KEY,
  white_id TEXT NOT NULL REFERENCES users(id),
  black_id TEXT NOT NULL REFERENCES users(id),
  time_control TEXT NOT NULL, base_ms INTEGER NOT NULL, increment_ms INTEGER NOT NULL, category TEXT NOT NULL,
  rated BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished', 'aborted')),
  result TEXT CHECK (result IN ('1-0', '0-1', '1/2-1/2')), end_reason TEXT,
  initial_fen TEXT NOT NULL, fen TEXT NOT NULL,
  ply INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,          -- event sequence number
  white_ms INTEGER NOT NULL, black_ms INTEGER NOT NULL,
  clock_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- clocks are valid as of this instant
  abort_deadline TIMESTAMPTZ, abort_ms INTEGER NOT NULL DEFAULT 30000,
  draw_offer TEXT CHECK (draw_offer IN ('white', 'black')),
  spectator_delay_ms INTEGER NOT NULL DEFAULT 15000,
  writer_token BIGINT NOT NULL DEFAULT 0,      -- fencing token
  writer_instance TEXT,
  ratings_applied BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), ended_at TIMESTAMPTZ
);
CREATE INDEX games_active_idx ON games (created_at) WHERE status = 'active';

CREATE TABLE moves (
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply INTEGER NOT NULL CHECK (ply >= 1),
  uci TEXT NOT NULL, san TEXT NOT NULL, fen_after TEXT NOT NULL,
  by_user_id TEXT NOT NULL REFERENCES users(id),
  client_move_id TEXT NOT NULL,
  think_ms INTEGER NOT NULL, lag_credit_ms INTEGER NOT NULL, charged_ms INTEGER NOT NULL,
  white_ms INTEGER NOT NULL, black_ms INTEGER NOT NULL,   -- clocks after this move
  server_ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  writer_token BIGINT NOT NULL,
  PRIMARY KEY (game_id, ply),
  UNIQUE (game_id, client_move_id)
);

CREATE TABLE match_tickets (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  time_control TEXT NOT NULL, category TEXT NOT NULL, rating INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'matched', 'cancelled')),
  game_id TEXT REFERENCES games(id), matched_range INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), matched_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX match_tickets_one_waiting ON match_tickets (user_id) WHERE status = 'waiting';

CREATE TABLE rating_history (
  user_id TEXT NOT NULL, game_id TEXT NOT NULL, category TEXT NOT NULL,
  rating_before DOUBLE PRECISION NOT NULL, rating_after DOUBLE PRECISION NOT NULL, rd_after DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_id)
);

CREATE TABLE writer_events (   -- every claim: initial acquisition or takeover
  id BIGSERIAL PRIMARY KEY, game_id TEXT NOT NULL, instance_id TEXT NOT NULL, previous_instance TEXT,
  token BIGINT NOT NULL, reason TEXT NOT NULL CHECK (reason IN ('acquire', 'takeover')),
  ply INTEGER NOT NULL, outage_credit_ms INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

`users` and `ratings (user_id, category, rating, rd, volatility, games_played)` complete the schema. The `(game_id, ply)` primary key makes a gap or a duplicate ply impossible; `(game_id, client_move_id)` makes a retried move impossible to store twice.

## API Design

```
POST   /api/v1/auth/login | /logout | /register      GET /api/v1/auth/me
GET    /api/v1/time-controls
POST   /api/v1/seeks {timeControl}                   → ticket (pairs at once if possible)
GET    /api/v1/seeks/mine                            → ticket with current range, next widening, gameId once matched
DELETE /api/v1/seeks/mine
GET    /api/v1/seeks/queues                          → waiting count and longest wait per pool
POST   /api/v1/games/bot {timeControl, bot}          → unrated game against a house bot
GET    /api/v1/games/live                            → active games with spectator counts (no position)
GET    /api/v1/games/mine/active
GET    /api/v1/games?user=                           → archive (games ended inside the delay are withheld from non-players)
GET    /api/v1/games/:id                             → game + moves; delayed view for non-players while live
GET    /api/v1/users/:username                       → ratings, rating history, record
POST   /api/v1/chaos/latency {ms} | /chaos/drop      (self; admins may target anyone)
GET    /api/v1/admin/overview                        → instances, games per writer, failovers, queues, gateways
POST   /api/v1/admin/games                           → test game: custom clocks, FEN, delay, abort window
POST   /api/v1/admin/instances/:id/crash             → chaos: kill a game service
POST   /api/v1/admin/games/:id/reapply-ratings       → re-run the rating step (a no-op when already applied)

WS /ws  client → server: join {gameId, role: play|watch, lastPly}, leave, move {gameId, moveId, ply, uci},
                         resign, offer_draw, accept_draw, decline_draw, abort, pong {t}
        server → client: hello, ping {t, rttMs}, sync {game, moves, sincePly}, event {version, kind, move?, end?, clock},
                         spectate {move?, end?, clock}, ack {moveId, status, reason, state?}, spectators {count}, resync, error

Internal (gateway → game service, shared token):
POST /internal/games/:id/commands   POST /internal/games/:id/claim   GET /internal/status   POST /internal/chaos/crash
```

A rejected command's ack carries the writer's current state (`fen`, `ply`, `version`, `clock`, `status`), so a stale client can resync immediately.

## Key Design Decisions

### 1. One serialized writer per game, not optimistic concurrency on the row

The alternative is to let any game-service instance handle any command and serialize at the database with `UPDATE ... WHERE version = $expected`. It would work for moves, but not for clocks: a flag fall has no request that triggers it, so *something* must hold a timer for every game, and two holders would race to flag. A single writer also orders a move against a resignation against a flag fall by one rule (arrival order, with deadlines as virtual events), decides in memory without a read per command, and keeps `chess.js` history warm for repetition detection. The cost is the lease and failover machinery and a few seconds of unavailability for one game when its writer dies.

### 2. Valkey lease plus PostgreSQL fencing token, not the lease alone

A lease alone is unsafe: a writer paused for longer than the lease (a stop-the-world GC, a container freeze, a laptop sleep) wakes up still believing it owns the game and writes over its successor. With the token checked inside every write transaction, the stale writer's first write fails and it drops the game. The live test froze a writer with SIGSTOP, let the other instance take over, then resumed it: the woken writer never wrote and gave the game up on its next renewal. Valkey only allocates leases; if it lost them all, two writers could exist briefly, but only one could commit.

### 3. Server-measured clocks with a capped lag credit, not client timestamps

Client timestamps would let a modified client report any think time it likes. Server measurement without compensation punishes distant players in bullet, where 150 ms per move adds up to most of a minute. The gateway's RTT measurement with a 300 ms cap gives honest players their latency back and bounds what a cheat can gain to what an honest slow connection gets. A more precise scheme (a lag *quota* that refills per move) is possible; the cap is simpler to reason about and to test.

### 4. Snapshot plus versioned events, not replaying a durable event stream

Valkey pub/sub is at-most-once: a gateway that reconnects to Valkey misses messages. Instead of making the fan-out durable (Kafka or Valkey Streams per game), every event carries the game's version and every client knows how to resync from PostgreSQL. A missed event costs one snapshot read. This keeps the fan-out cheap and stateless, and PostgreSQL stays the only source of truth.

### 5. PostgreSQL for matchmaking tickets, not an in-memory queue

`FOR UPDATE SKIP LOCKED` plus creating the game in the same transaction makes "no player is matched twice" a database guarantee, with any number of sweepers. At this scale the queue is small. At very large scale the matchmaker becomes a single in-memory writer per pool (the same pattern as a game writer), with the database only recording results.

## Consistency and Idempotency

| Operation | Mechanism | Retry behaviour |
|-----------|-----------|-----------------|
| Move | Client move id; writer map rebuilt from the move log; `UNIQUE (game_id, client_move_id)` | Retried id → `duplicate` with its ply, even after the game ended |
| Stale move | Move carries the ply it expects | `stale_ply` + current state; client resyncs |
| Resign / draw / abort | State transitions on the single writer | A retry after the end → `game_over` + final state |
| Writer write | `WHERE writer_token = $mine AND version = $expected AND status = 'active'` | Zero rows → fenced → writer drops the game |
| Pairing | One transaction locks tickets `SKIP LOCKED`, creates the game, marks both | A ticket can be in one pair only |
| Ratings | `ratings_applied` guard in the finishing transaction; history primary key | Re-runs return `applied: false` |
| Event delivery | Version numbers; snapshot on gap or reconnect | Missing events are refetched, duplicates skipped |

## Security / Auth

- Session cookie (httpOnly, SameSite=Lax) with the user in Valkey; bcrypt passwords; a login attempt limit per username; bots can't sign in.
- WebSocket identity from the cookie at upgrade, `Origin` checked; message schemas strip unknown fields.
- Gateway → game service calls carry a shared internal token (production: mTLS inside the cluster); game services are not reachable from clients.
- The writer checks that the commanding user is a player; the gateway rejects commands from watch-only sockets.
- The spectator delay is applied on the server for every read path (socket, game REST, archive, live list).
- Admin routes require the admin flag; chaos on another user requires admin.

### Design Review Checklist

1. **Source of truth, and when a write succeeds.** PostgreSQL: the `moves` log and the `games` row. A move is successful when its fenced transaction commits; only then is it acknowledged and published.
2. **A client retries after losing the response.** Moves carry client ids: the retry gets `duplicate`. The gateway retries routing with the same id across a failover. Resign and draw actions are idempotent state transitions.
3. **A server fails between two steps.** Writer dies before commit: nothing happened; the gateway's retry reaches the next writer. After commit but before publishing: the successor's claim publishes a `writer` event with a higher version, clients see the gap and resync. Pairing and rating each happen in one transaction with the step they depend on.
4. **Required ordering.** A total order per game (the writer's version numbers), with deadlines as virtual events. Nothing needs ordering across games. Spectators need ply order only.
5. **Access when caches and asynchronous paths are involved.** Pub/sub delivers everything to gateways; the gateway decides per socket what a role may see (spectators: delayed moves and results only). REST reads apply the same delay rule. Commands carry the session's identity, never the client's.
6. **What breaks first at scale, and the evidence.** The PostgreSQL primary's commit rate: one transaction per move, and the writer's command time locally is almost all commit (p50 ack 23 ms at 400 moves/s on one laptop database). At 50k moves/s that needs sharding by game id. Next, per-socket spectator timers on a viral game, then the per-game lease count (renewals are batched per instance, one Lua call per 200 games per second).

## Observability

Prometheus metrics on every process (`/metrics`): writer command time by type and outcome (`chess_writer_command_seconds`), lease events (acquire, takeover, lost, fenced, release), games owned, game ends by reason, pairings per pool, gateway sockets, routing attempts by outcome, and gateway command round trip including reroutes. Pino JSON logs carry the service name (gw-a, gs-b). Health endpoints on every process; the admin view reads the registry, the leases and `writer_events`.

## Failure Handling

### Successful execution trace: a move across two gateways

1. Alice (socket on gw-a) drags g1→f3 at ply 4. The client shows it as pending and sends `move {moveId: m-17, ply: 4, uci: g1f3}`.
2. gw-a parses the message, drops any extra fields, attaches `userId = u_alice` from the session and `lagMs = 18` (half its RTT estimate), and reads `lease:game:g1` → `gs-b`.
3. gw-a posts the command to gs-b. The writer stamps its arrival time and queues it.
4. Decide: not a known move id; game active; alice is white; ply 4 matches; it's white's turn; elapsed 4,210 ms, credit 18 ms, charged 4,192 ms, below her remaining time; `chess.js` accepts g1f3; no ending.
5. Persist: one transaction updates `games` (fen, ply 5, version 8, clocks, `clock_at`) where `writer_token = 3 AND version = 7`, and inserts the move. Commit.
6. Apply in memory; publish `event v8` on `chess:game:g1`; re-arm black's flag timer at black's remaining + 300 ms.
7. gs-b replies `applied`; gw-a acks alice. gw-a and gw-b both receive event v8; alice's pending move is confirmed, bob's board updates. Carol, watching on gw-b, receives the move 15 s after the commit.

### Failed execution trace: the writer is killed mid-game

1. gs-b holds game g1. It last renewed its lease at t = 0.0 s; bob's move committed at t = 0.3 s; gs-b is SIGKILLed at t = 1.3 s.
2. At t = 1.35 s alice sends her move. gw-a posts to gs-b: connection refused. gw-a refreshes the registry (gs-b still looks live until its heartbeat key expires) and retries every 250 ms.
3. At t ≈ 3.0 s gs-b's live key and lease expire. gw-a now routes to the preferred live instance, gs-a; gs-a's `SET NX` succeeds.
4. gs-a's claim transaction locks the game, bumps `writer_token` 3 → 4, replays the 6-ply move log, and checkpoints the clock: gs-b's last renewal (t = 0.0) is before the last move, so white is charged nothing for the outage; the credit is recorded in `writer_events`. It publishes `writer` event v8.
5. gs-a applies alice's move (charged ~200 ms) and acks it about 2.5 s after she sent it. Both clients see v8 then v9; nothing was lost or duplicated, and black's clock is untouched.
6. The supervisor restarts gs-b 8 s later as a new instance id. Had gs-b only been frozen, its first write after waking would have been refused by the token check.

### Follow-ups

- *What if Valkey goes down?* Sessions and leases are unavailable: new commands can't be routed, and writers can't renew, so they stop writing after the lease time. No move is lost; play resumes when Valkey returns and writers re-claim with fresh tokens.
- *What if PostgreSQL is slow?* The writer's chain backs up; commands keep their arrival stamps, so the delay isn't charged to clocks. A failed commit is not applied and the client retries with the same id.
- *What if a gateway dies?* Its sockets drop; clients reconnect to any gateway and resync from their last ply. Games continue on their writers.

### Other failures

| Failure | Behaviour |
|---------|-----------|
| Pub/sub message lost | Version gap on the next event → client resyncs |
| Client offline with a pending move | Resent with the same id after the reconnect's sync |
| Writer paused (GC, SIGSTOP, sleep) | Fenced on wake; drops the game; no stale write |
| Host clock jump in the Valkey VM | All leases lapse at once; writers re-claim (seen locally as same-instance takeovers) |
| Both sides idle at the abort deadline | Writer timer aborts the game; unrated |

## Scalability Considerations

- **Gateways** scale horizontally by connection count; routing is by game id through the lease, so any gateway serves any game.
- **Game services** scale horizontally; rendezvous hashing spreads new games and only moves the games of an instance that joins or leaves. At very large game counts, replace per-game leases with per-partition leases (games hashed into, say, 4,096 partitions; an instance leases partitions), cutting lease operations by three orders of magnitude.
- **PostgreSQL** is sharded by game id (the move log, game row and writer token all live together, so the fenced transaction stays single-shard). Ratings and tickets live in a separate user-keyed database; finishing a game then needs an outbox from the game shard to the rating service, applied idempotently by game id.
- **Spectators** move to a per-game delay buffer per gateway, then to a regional broadcast tier and CDN segments.
- **Matchmaking** becomes one in-memory writer per pool and rating band.

## Trade-offs Summary

| Decision | Chosen | Alternative | Rationale |
|----------|--------|-------------|-----------|
| Game concurrency | One serialized writer per game | Optimistic version check per command | Timers (flag, abort) need one holder; one ordering rule |
| Writer routing | Valkey lease + rendezvous hashing | Static consistent hashing | Leases handle crashes and membership changes explicitly |
| Split-brain protection | Fencing token checked in every transaction | Lease expiry alone | A paused writer wakes up wrong; the database refuses it |
| Clock measurement | Server monotonic time, credit ≤ 300 ms of measured lag | Client timestamps | Clients can't be trusted with time |
| Event fan-out | Valkey pub/sub + versions + snapshot resync | Kafka/Streams per game | At-most-once is fine when clients can resync cheaply |
| Tiering | Gateways separate from game services | Sockets on the writer | Different scaling axes; deploys and crashes stay contained |
| Matchmaking store | PostgreSQL tickets, SKIP LOCKED pairing | In-memory queue | Atomic pairing for free at this scale |
| Ratings | Glicko-2, applied in the finishing transaction | Elo; async rating job | Deviation for new players; exactly-once via one transaction |
| Draw rules | Automatic threefold and fifty-move | Claim-based (FIDE) | Simpler online UI; claims add a protocol step |
| Spectator delay | Enforced by the gateway and REST | Client-side delay | A client-side delay is trivially bypassed |

## Implementation Notes

The production design above runs locally as two gateways, two game services under a supervisor, PostgreSQL and Valkey (`docker-compose.yml`).

### Production-grade patterns actually implemented

- **Fenced writer transactions** (`backend/src/game-service/repo.ts`). Every write is guarded; a stale writer gets a `FencedError` and drops the game:

  ```sql
  UPDATE games SET fen = $4, ply = $5, version = version + 1, ...
  WHERE id = $1 AND writer_token = $2 AND version = $3 AND status = 'active'
  ```

- **Leases with nonce holders and batched renewal** (`game-service/lease.ts`): `SET NX PX`, a Lua compare-and-expire over up to 200 keys per call, compare-and-delete release, and an in-memory implementation with an injectable clock for unit tests.
- **A pure decision function** (`game/engine.ts`) with the race rules unit-tested over every interleaving of a move, a resignation and a flag fall.
- **Server clocks and lag credit** (`game/clock.ts`), including the failover credit computed from the old instance's last renewal.
- **Idempotent moves end to end**: client move ids, the writer's in-memory map rebuilt from the log, the unique constraint, and the client's resend after reconnect (`frontend/src/stores/live-game.ts`).
- **Atomic matchmaking** (`matchmaking/store.ts`) and **exactly-once ratings** (`ratings/apply.ts`).
- **Prometheus metrics** (`shared/metrics.ts`), **Pino logs**, health endpoints, and an admin view built on the same registry and `writer_events`.

### What was simplified or substituted

- One PostgreSQL instance instead of game-id shards; ratings in the same database, so finishing a game and rating it is one local transaction instead of an outbox.
- Lease 3 s and renewal 1 s (production 5-10 s) so failover is visible in a demo.
- Session cookies instead of OAuth; a shared token instead of mTLS between tiers.
- House bots are random or greedy legal moves, played by the writer itself; there is no engine.
- Spectator delay buffers are per socket on the gateway; there is no broadcast tier.
- Draws by repetition and fifty-move rule are automatic; the flag-fall material rule is the USCF-style approximation.

### What was omitted

CDN and broadcast tier, multi-region, Kubernetes, sharding, anti-cheat (engine detection), premoves, tournaments, correspondence chess, chat, and cold storage of finished games.
