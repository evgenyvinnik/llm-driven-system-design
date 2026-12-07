# Design Online Chess (Rookery)

## Codebase Stats

| Metric | Value |
|--------|-------|
| Total SLOC | 9,636 |
| Source Files | 143 |
| .ts | 6,308 |
| .tsx | 1,584 |
| .md | 1,248 |
| .json | 180 |
| .sql | 135 |

## Overview

Real-time chess with server-authoritative games, server clocks, matchmaking, reconnecting clients and delayed spectators. It answers ROADMAP [#15](../ROADMAP.md#15-online-chess). Chess rules come from `chess.js`; the work here is the platform around a game. The product is called **Rookery**; the name, look and pieces (Unicode glyphs on a plum-and-ivory board) are this project's own.

The interesting parts:

- **One serialized writer per game.** Every command for a game, and the writer's own timers, go through one queue inside one game-service process. The writer decides (a pure function), persists in one fenced transaction, and only then applies and publishes.
- **Lease plus fencing token.** A Valkey lease (`SET NX PX`, renewed every second) routes a game to its writer across **two game-service instances**. Every write checks `games.writer_token`, so a writer frozen past its lease (SIGSTOP, GC, a laptop sleep) is refused when it wakes. Kill a writer mid-game and the other instance rebuilds the game from the PostgreSQL move log.
- **Server clocks with capped lag compensation.** The writer measures think time on a monotonic clock; the gateway measures each socket's round trip and the writer credits at most 300 ms of it per move. The server detects flag falls (a draw when the opponent can't mate). Clocks survive a failover: the outage is credited back.
- **Simultaneous actions.** A move, a resignation and a flag fall arriving together produce exactly one result: arrival order at the writer, with deadlines as virtual events.
- **Gateways separate from game services.** Two WebSocket gateways hold connections and identity (from the session cookie, never the message); the writer can be on either game service. Alice on gateway A, Bob on gateway B.
- **Reconnect from a snapshot plus events.** Versioned events; a gap or reconnect fetches moves after the client's last ply; a pending move is resent with the same id and applied at most once.
- **Matchmaking** per time control, with a rating range that widens while you wait (shown live in the lobby), pairing in one `SKIP LOCKED` transaction, and **Glicko-2** ratings applied exactly once in the transaction that finishes the game.
- **Spectators** on a read-only fan-out over Valkey pub/sub, with a 15-second broadcast delay enforced by the gateway and every REST read, and live spectator counts.

![A live game mid-play](./screenshots/04-game-live-alice.png)

| | |
|---|---|
| ![Matchmaking with a widening range](./screenshots/02-lobby-seek-widening.png) | ![Spectating with a 15 s delay](./screenshots/03-spectator-delay.png) |
| ![Replay of a checkmate](./screenshots/06-replay-checkmate.png) | ![Flag fall against a lone knight: a draw](./screenshots/07-replay-flag-insufficient.png) |
| ![Archive](./screenshots/05-archive.png) | ![Rating history](./screenshots/09-profile-ratings.png) |
| ![Bob's view on the other gateway](./screenshots/10-game-live-bob.png) | ![Admin after a failover](./screenshots/11-admin-after-failover.png) |

## Architecture

```
 browser ──WS──▶ gateway gw-a (3000) ─┐                ┌─▶ game service gs-a (3100) ─┐
 browser ──WS──▶ gateway gw-b (3001) ─┤ route by lease │                              ├─▶ PostgreSQL
                                      └───────────────▶└─▶ game service gs-b (3101) ─┘
                 ▲ events (pub/sub)                         │ publish after commit
                 └──────────────── Valkey: sessions, leases, registry, channels ◀────┘
```

See [architecture.md](./architecture.md) for the full design.

## Tech Stack

- **Backend:** Node.js, Express, TypeScript (ESM), `ws`, `chess.js`, pg, ioredis, zod, pino, prom-client
- **Frontend:** React 19, Vite, TanStack Router (file-based), Zustand, Tailwind CSS, `chess.js` for move hints
- **Data:** PostgreSQL 16 (source of truth), Valkey 7 (sessions, leases, registry, pub/sub)

## Getting Started

### Prerequisites

Node.js 20+, and Docker (or native PostgreSQL and Valkey).

### Option 1: Docker Compose (recommended)

```bash
cd online-chess
docker-compose up -d                 # PostgreSQL 5432, Valkey 6379
cd backend
npm install
npm run db:migrate
npm run db:seed                      # users, bots, finished games, a live game, a seek
npm run dev                          # gw-a :3000, gw-b :3001, supervisor with gs-a :3100, gs-b :3101

cd ../frontend
npm install
npm run dev                          # http://localhost:5173
```

`npm run demo` (in `backend/`) then crashes the exhibition game's writer to show a failover and puts Carol into the 10+5 pool. Stop with `docker-compose down` (add `-v` to drop the data).

### Option 2: Native services (no Docker)

```bash
brew install postgresql@16 valkey
brew services start postgresql@16
brew services start valkey
createuser -s chess && psql -d postgres -c "ALTER USER chess PASSWORD 'chess_password'"
createdb -O chess online_chess
pg_isready && valkey-cli ping
```

Then run the backend and frontend steps above.

### Sign in

| User | Password | Role |
|------|----------|------|
| alice | password123 | player (seeded live game against bob) |
| bob | password123 | player |
| carol | password123 | player and spectator (seeded seek) |
| admin | password123 | admin view |

House bots `greedy-bot`, `random-bot` and `wander-bot` are played by the server and can't sign in.

### Environment variables

Every value has a working default; no `.env` is needed.

| Variable | Default | Used by |
|----------|---------|---------|
| `DATABASE_URL` | `postgresql://chess:chess_password@localhost:5432/online_chess` | all |
| `REDIS_URL` | `redis://localhost:6379` | all |
| `PORT` | 3000 (gateway), 3100+ (game service) | all |
| `GATEWAY_NAME` / `INSTANCE_NAME` | `gw-<port>` / `gs-<port>` | gateway / game service |
| `GAME_BASE_PORT`, `GAME_INSTANCES`, `RESTART_DELAY_MS` | 3100, 2, 8000 | supervisor |
| `LEASE_MS`, `LEASE_RENEW_MS` | 3000, 1000 | game service |
| `LAG_CAP_MS`, `ABORT_MS`, `SPECTATOR_DELAY_MS` | 300, 30000, 15000 | game service, gateway |
| `MATCH_BASE_RANGE`, `MATCH_STEP_MS`, `MATCH_STEP_RANGE`, `MATCH_MAX_RANGE` | 100, 5000, 50, 600 | matchmaking |
| `CHESS_PG_PORT`, `CHESS_VALKEY_PORT` | 5432, 6379 | docker-compose host ports |
| `VITE_PORT`, `API_TARGET`, `API_TARGET_B` | 5173, `http://localhost:3000`, `http://localhost:3001` | frontend (`/ws` → A, `/ws-b` → B) |

## Trying It

- **Play across two gateways:** sign in as alice in one browser and bob in another (or a private window) and open the live game from the lobby. Alice's socket defaults to gw-a and Bob's to gw-b; the connection badge shows the gateway, the round trip and which writer holds the game.
- **Drop a connection:** open "Chaos and clock details" and press *Drop my connection*. The board shows the reconnect banner, then catches up with no lost move.
- **Lag compensation:** set *Added latency* to 2000 ms and move: the panel shows "lag credited 300 ms (cap 300 ms)".
- **Failover:** as admin, press *Crash* on the instance holding a game. Within about 3 seconds the other instance takes over; the failover table shows the outage credited back. The supervisor restarts the crashed instance after 8 seconds.
- **Matchmaking:** seek in a pool and watch the accepted range widen every 5 seconds.
- **Spectate:** open the bot exhibition from *Live now*; moves arrive 15 s late.
- **Load:** `npm run load` (in `backend/`; `GAMES=60 MAX_PLIES=100`) plays concurrent bot games across both gateways and both writers and prints move-latency percentiles and games per writer. A local run: 60 games, 5,121 moves, p50 23 ms, p90 52 ms, p99 126 ms, writers 31/29.

## Testing

```bash
cd backend && npm test        # 58 unit tests: engine races, clocks, lag cap, rules, Glicko-2, ratings idempotency,
                              # range widening and pairing, leases and fencing, writer, spectator delay, socket schema, REST
INTEGRATION=1 npm test        # + 4 against real PostgreSQL and Valkey (concurrent pairing, double seeks, fencing, Lua leases)
cd frontend && npm test       # 10: board helpers, clock display, live-game store (resend after reconnect, gap resync)
npm run test:smoke online-chess   # from the repo root, with the stack running
```

## Documents

- [architecture.md](./architecture.md): production design, schema, trade-offs, local implementation notes
- [system-design-answer-fullstack.md](./system-design-answer-fullstack.md), [backend](./system-design-answer-backend.md), [frontend](./system-design-answer-frontend.md): 45-minute interview answers
- [CLAUDE.md](./CLAUDE.md): how it was built and verified
