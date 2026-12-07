# Online Chess (Rookery) - Development with Claude

## Project Context

**Prompt.** Real-time games with move validation, clocks, matchmaking, reconnecting clients and spectators ([ROADMAP entry 15](../ROADMAP.md#15-online-chess)).

**Signal.** OpenAI (community attribution).

**The trap.** Spending the time on chess rules. `chess.js` validates moves and detects endings; the design problem is the real-time platform around a game: authoritative state, clocks, races, reconnects, matchmaking and spectators.

**Originality.** The product name (Rookery), the plum-and-ivory board, the layout and the pieces (Unicode glyphs, coloured by fill) are this project's own; nothing imitates an existing chess site.

The design is in [architecture.md](./architecture.md). This file records how it was built, what changed when it ran, and what's still open.

## Architecture at a Glance (what actually runs)

| Process | Default port | Entry point | Notes |
|---------|--------------|-------------|-------|
| Gateway gw-a | 3000 | `backend/src/gateway/index.ts` | REST + `/ws`; holds sockets, no game state |
| Gateway gw-b | 3001 | same | Second gateway; the frontend proxies `/ws-b` to it |
| Supervisor | none | `backend/src/game-service/supervisor.ts` | Spawns gs-a and gs-b as `node --import tsx` (child pid = listener pid); restarts a dead one after 8 s |
| Game services gs-a, gs-b | 3100, 3101 | `backend/src/game-service/index.ts` | Writers, timers, house bots, matchmaking sweep; internal HTTP + `/metrics` |
| Frontend | 5173 | `frontend/` | `VITE_PORT`, `API_TARGET`, `API_TARGET_B` |
| PostgreSQL 16 | 5432 | `backend/src/db/init.sql` | Source of truth |
| Valkey 7 | 6379 | | Sessions, leases, registry, pub/sub; service named `redis` in compose for the repo scripts |

Compose host ports are overridable (`CHESS_PG_PORT`, `CHESS_VALKEY_PORT`).

## Development Phases

1. **Pure core first.** `game/engine.ts` (decide/apply), `game/clock.ts`, `game/rules.ts`, `matchmaking/range.ts`, `ratings/glicko2.ts`. Keeping the decision pure is what makes "every interleaving of a move, a resignation and a flag fall" a unit test rather than a hope.
2. **Writer, leases, repository.** `game-service/writer.ts` (one promise chain per game), `lease.ts` (Valkey Lua plus an in-memory twin with an injectable clock), `repo.ts` (claim transaction, fenced persist), `host.ts` (acquire, renew, orphan sweep).
3. **Gateways.** Router with retries across failover, the socket server (identity at upgrade, schema-stripped messages, RTT, chaos), pub/sub fan-out with spectator delay buffers, REST routes.
4. **Seed, bot client, load and demo scripts.** The seed plays every move through `chess.js` and every rating through Glicko-2. `bot/client.ts` speaks the browser's protocol and backs the load script, the demo and the live e2e.
5. **Live e2e before the UI** (scratch, not committed): 14 sections, 69 checks against two gateways, two game services, real SIGKILL and SIGSTOP. It found three real bugs (below).
6. **Frontend, real-browser game, docs, screenshots, smoke tests.**

## Key Implementation Decisions (and why)

- **Decide, persist, apply, publish, in that order.** Memory never runs ahead of PostgreSQL; a failed commit is simply not applied, and the client retries with the same move id.
- **Arrival time is stamped before the queue.** A slow commit for one command isn't charged to the next player's clock.
- **PostgreSQL allocates fencing tokens, not Valkey.** The claim transaction does `writer_token + 1` under a row lock. A Valkey `INCR` counter would reset if Valkey lost its data and then every new token would be refused.
- **Flag timer at remaining + lag cap.** Firing at `remaining` would flag a player whose move was in flight and would have been credited.
- **Failover clock credit from the old instance's last renewal**, not from the lease expiry: the renewal is the last moment the old writer is known to have been running the clock. Uncertainty one renewal interval, in the player's favour.
- **Gateway subscribes before reading the snapshot**, buffers, then replays events newer than the snapshot's version. The reverse order loses events committed between the read and the subscribe.
- **House bots are played by the writer**, through its own queue, so a bot game exercises the same path as a human game with no extra process.
- **The spectator delay applies to REST too** (game, archive, live list). Without that, the delay on the socket is decorative.

## Deviations from Repo Defaults

- No session middleware library: sessions are a cookie plus a Valkey key (as in the recent projects), and the same lookup authenticates the WebSocket upgrade.
- The gateway → game-service hop is plain HTTP with a shared token (`INTERNAL_TOKEN`), not a queue: commands need a reply in milliseconds and the target changes during failover.
- Lockfiles are gitignored repo-wide; `@tanstack/router-plugin` is pinned to `~1.168.48` because 1.169+ needs Vite 6.

## Iteration & Repair Log

- **Double pairing under concurrent seeks (found by the e2e).** One player seeking twice at the same instant through two gateways could land in two games. The "already in a matched game?" check ran before the ticket insert; a concurrent pairing had locked and matched the old ticket but not committed; the insert waited on the partial unique index for that commit, then succeeded, while the check had already passed. Fix: check after the insert (the insert is what waits for the pairing), and map a unique violation to `409 SEEK_IN_PROGRESS`. Added an integration test that seeks twice per player while pairing runs.
- **Black's abort window ignored the per-game setting.** The engine used the global 30 s for the window that starts at white's first move. Added `games.abort_ms`.
- **Lag credit stayed at the cap after latency dropped.** The RTT average weighted history at 0.6; after 1.5 s of added latency was removed, three pings later the estimate was still above 600 ms. Changed to 0.5; it settles in about 12 s.
- **Three harness bugs, not product bugs**, worth recording because they looked like product bugs: concurrent `move()` calls on one client socket with the same id resolved from the same ack (looked like a double apply; the database had one row); an `await` before sending made a wait miss its message; and a non-player (even admin) reading a game within 15 s of its end correctly gets the delayed view.
- **Same-instance takeovers.** After start-up both writers lost every lease at the same instant and re-claimed their own games (~100 ms credit). Both processes saw it together, so the likely cause is a clock jump in the Docker VM running Valkey (or a host-wide pause). The design handles it (that's what the token is for); the admin view labels these rows.

## Open Questions

- A refilling lag quota instead of the flat 300 ms cap.
- FIDE's helpmate rule on flag fall (K+N against K+pawn), which needs a search; we use the USCF-style rule.
- Per-partition leases once an instance holds tens of thousands of games.
- Premoves, and how they interact with lag credit (a premove should be charged zero).

## Verification Environment Notes

Run on alternate ports beside other projects: PostgreSQL 5452, Valkey 6399, gateways 3020/3021, game services 3120/3121, frontend 5175.

- **Unit tests**: backend 58 (plus 4 integration tests with `INTEGRATION=1` against the real stack), frontend 10.
- **Live e2e**: 69 checks across 14 sections: illegal and stale moves rejected with state; a duplicate move id applied once through both gateways; a full game across two gateways; server flag fall and the insufficient-material draw; 24 simultaneous move/resign/flag races (24/24 consistent, three orderings observed); lag credit capped (1.5 s added → 300 ms credited; 100 ms → 118 ms); SIGKILL of the writer (move during the outage applied after ~2.5 s by the other instance, nothing lost, white charged 209 ms for a turn spanning a 2.6 s outage); reconnect from snapshot plus events after two drops; range widening and no double pairing for 24 concurrent seekers; ratings once under retried finishes; spectator moves arriving ~3.0 s after commit with a 3 s delay; forged user ids ignored; aborts; SIGSTOP fencing.
- **Load**: 60 games, 120 players, both gateways (every game split across them), 5,121 moves in 12.8 s: ack p50 23.4 ms, p90 52.2 ms, p99 125.9 ms, max 331 ms; writers 31/29; zero rejections.
- **Real browser**: WebKit, two contexts, alice on gw-a and bob on gw-b, drag moves, a server-side socket drop with the reconnect banner, a typed move, Scholar's mate; 12 checks.
- **Screenshots**: 11, after `npm run db:seed` and `npm run demo`, all byte-distinct; generated smoke tests 11/11 in WebKit.
- An open WebSocket keeps the screenshot harness's `networkidle` from settling, so live pages wait out its timeout; that's expected.
