# Online Chess - System Design Answer (Backend Focus)

*A 45-minute interview answer on the server side of a real-time chess platform: authoritative game state, clocks, the writer and its failover, matchmaking, ratings and spectator fan-out.*

---

## 📋 Opening: Scoping the Backend

"Move legality is a library call, so I'll treat `chess.js` as a pure function: position plus move in, new position or 'illegal' out. The backend problems are around it."

What I'd confirm with the interviewer:

1. **Server-authoritative?** Yes. The server's position is the only one that counts, and every move is validated against it.
2. **Clocks?** Server-owned, with increments. The server decides flag falls, not the client.
3. **Scale?** 500k concurrent games, 5M sockets, a move every ~10 s per game: 50k moves/s.
4. **Durability?** No acknowledged move may be lost, even if the server that accepted it dies a millisecond later.
5. **Spectators?** Delayed and read-only. Ratings? Yes, per time-control category.

"The interesting backend questions: where does a game's state live and who's allowed to change it; how do I measure time fairly; what happens when a move, a resignation and a timeout land together; how do I fail over a game without losing a move or charging a player for my outage; and how do I pair players and update ratings exactly once."

---

## 🎯 Requirements

| Type | Requirement |
|------|-------------|
| Functional | Seek in a pool, widening rating range; play; draw offers; resign; abort; every chess ending; reconnect; spectate with delay; archive; ratings |
| Latency | Move p99 < 150 ms within a region |
| Correctness | One result per game; a move applied at most once; ratings applied exactly once |
| Clocks | Server-measured, < 50 ms error per move, flag decided by the server |
| Failover | A game resumes < 10 s after its writer dies, with clocks intact |
| Durability | Acknowledged moves are never lost |

---

## 📐 Capacity

| Quantity | Estimate |
|----------|----------|
| Moves | 50k/s, each one small transaction (update a game row, insert a move row) |
| Move log | ~4B rows/day, ~2 TB/day raw before compaction into per-game blobs |
| Writer memory | ~5 KB per game → ~2.5 GB for 500k games |
| Sockets | 5M at ~30 KB → ~150 GB of gateway memory |
| Pub/sub | 50k events/s, delivered to the 2-3 gateways holding each game's sockets |

"The write path is the pressure point. 50k transactions per second is beyond one PostgreSQL primary, so the design has to shard cleanly by game id. Writer memory is a non-issue."

---

## 🏗️ Service Architecture

```
               ┌──────────────────────────────────────────────┐
  clients ────▶│ Gateways (N): REST + WebSocket                │
               │ session auth at upgrade · RTT per socket ·    │
               │ route commands by game id · fan out events ·  │
               │ hold spectator delay buffers                  │
               └───────┬───────────────────────────▲──────────┘
     POST /internal/   │                           │ SUBSCRIBE game:{id}
     games/:id/commands│                           │
               ┌───────▼───────────┐      ┌────────┴──────────────┐
               │ Game services (M)  │─────▶│ Valkey                 │
               │ writer per game    │ lease│ leases, registry,      │
               │ clocks, timers,    │ pub  │ sessions, channels     │
               │ bots, matchmaking  │      └───────────────────────┘
               └───────┬───────────┘
                       │ fenced transactions
               ┌───────▼─────────────────────────────┐
               │ PostgreSQL (by game id at scale)     │
               └─────────────────────────────────────┘
```

**Gateways hold connections; game services hold games.** "The two scale on different axes. Socket count follows connected people, including spectators and lobby browsers, and is bound by memory and file descriptors. Game state follows active games and is bound by CPU and by needing exactly one owner. Splitting them means a gateway deploy drains connections without moving any game, a writer crash doesn't drop a single socket, and two players of one game can be on different gateways. The price is one internal HTTP hop per command, about a millisecond or two, and a routing layer."

---

## 💾 Data Model

| Table | Key columns | Indexes / constraints | Notes |
|-------|-------------|-----------------------|-------|
| games | id, white_id, black_id, status, result, end_reason, initial_fen, fen, ply, version, white_ms, black_ms, clock_at, abort_deadline, draw_offer, writer_token, writer_instance, ratings_applied | partial index on active games; check white ≠ black | `version` is the event sequence; clocks valid as of `clock_at` |
| moves | game_id, ply, uci, san, fen_after, client_move_id, think_ms, lag_credit_ms, charged_ms, white_ms, black_ms, server_ts, writer_token | PK (game_id, ply); unique (game_id, client_move_id) | The move log is the game; clocks after each move are stored |
| match_tickets | id, user_id, time_control, rating, status, game_id, matched_range | partial unique (user_id) where waiting; (time_control, created_at) where waiting | One waiting ticket per player |
| ratings | user_id, category, rating, rd, volatility, games_played | PK (user_id, category) | Glicko-2 |
| rating_history | user_id, game_id, rating_before, rating_after | PK (user_id, game_id) | Second guard against double rating |
| writer_events | game_id, instance_id, previous_instance, token, reason, outage_credit_ms | (created_at) | Every acquisition and takeover |

"Everything a game's writer touches lives in two tables keyed by game id. That's deliberate: when I shard by game id, the fenced transaction stays on one shard."

---

## 🔌 API

```
Public (gateway)
POST   /api/v1/seeks                  create a ticket; pair immediately if possible
GET    /api/v1/seeks/mine             current range, next widening, game id once matched
GET    /api/v1/games/:id              snapshot (delayed for non-players while live)
GET    /api/v1/games/live             active games, spectator counts, no positions
GET    /api/v1/users/:username        ratings and history
WS     /ws                            join, move {moveId, ply, uci}, resign, draw, abort, pong

Internal (gateway → game service, shared token / mTLS)
POST   /internal/games/:id/commands   {type, userId (from the session), moveId, ply, uci, lagMs}
POST   /internal/games/:id/claim      load a new game so its abort timer starts
GET    /internal/status               games held by this instance
```

Command replies: `applied {ply, version, clock}`, `duplicate {ply}`, `rejected {reason, state}`, `not_owner {owner}`, `lease_busy`, `error`. "A rejection always carries the writer's current state, so a stale client can resync without another round trip."

---

## 🔧 Deep Dive 1: The Writer, Its Lease and Fencing

**One serialized writer per game.** Each game is an in-memory object inside exactly one game-service process. All its commands, including the writer's own timers for flag fall, the abort deadline and house-bot moves, go through one promise chain. A command is stamped with its arrival time before it waits, so queueing inside the writer is never charged to a clock.

The pipeline per command:

1. **Decide**: a pure function of state, command and arrival time. No I/O, no mutation.
2. **Persist**: one transaction. The game-row update is guarded by `writer_token = mine AND version = expected AND status = active`; the move insert and, on an ending, the result and the ratings commit with it.
3. **Apply** to memory, **publish** the event, **re-arm** timers. Never before the commit.

**Routing.** The lease is a Valkey key per game: `SET NX` with a 3-second expiry, holder string `instanceId|nonce`, renewed every second by one Lua compare-and-expire call per 200 games. The gateway reads the lease and posts the command to that instance. With no lease, it picks the preferred instance by rendezvous hashing over live instances (each instance heartbeats a key with the same expiry), and that instance claims the game. If the target says `not_owner` or `lease_busy`, or is unreachable, the gateway retries for up to 12 seconds. Every game service also sweeps active games without a lease each second, so a game nobody is touching still gets a writer after a crash.

**Claiming** is one transaction: lock the game row, increment `writer_token`, replay the move log through `chess.js` (threefold repetition needs history, so I rebuild by replay, never from a FEN), checkpoint the clocks, bump the version, insert a `writer_events` row, then publish a `writer` event.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Lease for routing + fencing token in every write | A paused writer can't corrupt; PostgreSQL is the authority | Lease plumbing; a few seconds' pause per failover |
| ❌ Lease alone | Fewer moving parts | A writer frozen past its lease wakes and overwrites its successor |
| ❌ No owner; optimistic version check | No routing | Nobody owns the flag timer; two instances race to end the game |
| ❌ Static consistent hashing, no lease | No coordination store | During a membership change two instances believe they own a game |

**Why this works.** "Chess has an event with no request: the flag. One process must hold the timer, and a lease gives exactly one holder, almost always. The fencing token turns 'almost always' into 'always' for anything that reaches the database. A writer paused by GC, a container freeze or a laptop sleep wakes believing it owns the game; its next update matches zero rows, it gets a fenced error, drops the game, and its renewal fails too because the nonce no longer matches."

**Why the alternatives fail.** "Lease expiry alone is the classic bug: expiry is decided by the lease store's clock, and the paused process doesn't know time passed. Optimistic concurrency without an owner serializes writes but not time-driven decisions: two timers both decide 'white flagged', one write wins, and the loser may already have told its clients."

**What I give up.** "A dead writer's games are unavailable for up to the lease time plus a sweep, 3-4 seconds locally and 5-10 in production. Moves sent meanwhile wait at the gateway; the live test applied one 2.5 seconds after the writer was SIGKILLed. And I depend on Valkey for routing: if it's down, commands can't be routed and writers stop after their lease, though no move is lost."

**Verified.** SIGKILL mid-game: the other instance took over, token 3 → 4, the six-move log intact, the move sent during the outage applied once. SIGSTOP: the other instance took over; when the frozen writer resumed, it never wrote and dropped the game on its next renewal.

---

### What a writer holds in memory

| Field | Source on claim | Used for |
|-------|-----------------|----------|
| `chess.js` instance with full history | Replay of the move log | Legality, endings, repetition |
| ply, version, status, result | Game row | Stale-ply checks, event numbering |
| white_ms, black_ms, turn start (monotonic) | Game row + clock checkpoint | Charging moves, flag timer |
| draw offer | Game row | Accept/decline rules |
| abort deadline and window | Game row | First-move timer |
| move ids already applied | Move log | Duplicate detection, even after the end |
| fencing token | Claim transaction | Guard on every write |

### The routing loop, step by step

1. Read the game's lease holder from Valkey.
2. Target that instance if it's live; otherwise the preferred live instance by rendezvous hash.
3. Post the command. `applied`, `duplicate`, `rejected` or `error` goes straight back to the socket.
4. `not_owner` with an owner hint: retry at once, aimed at that owner.
5. `lease_busy`: an old lease is still expiring, so wait 200 ms and retry.
6. Connection refused or timed out: refresh the instance registry, wait 250 ms, retry.
7. After 12 seconds, give up with `writer_unavailable`; the client keeps its pending move and resends it after a resync.

"Retrying is safe because the only non-idempotent-looking command, a move, carries its id. A resignation retried after it was applied finds the game over and says so."

---

## 🔧 Deep Dive 2: Clocks and Simultaneous Actions

**What gets measured.** On a monotonic clock, from the commit of the previous move (when the opponent could first see it) to the arrival of this move at the writer. No clock runs before ply 2; the first move on each side has a 30-second abort window instead, and white's first move starts black's.

**Lag compensation.** The gateway sends `{ping, t}` every 2 seconds, measures the pong's round trip, keeps an exponential average and forwards half of it as `lagMs` with each move. The writer credits `min(lagMs, 300 ms, elapsed)` and charges the rest, then adds the increment.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Server-measured, credit ≤ 300 ms of gateway-measured lag | Fair to distant players; a cheat gains ≤ 300 ms/move | RTT measurement per socket; a policy number to defend |
| ❌ Client-reported think time | Exactly fair for honest clients | Trivially forged |
| ❌ No compensation | Simplest | 150 ms one-way costs a bullet player most of a minute |
| ❌ Lag quota that refills per move | Fairer at the margins | Harder to reason about and test |

"300 ms covers honest connections: 20-80 ms within a continent, 100-150 ms across one, 150-250 ms on mobile. A client that slows its pongs to look laggy gains at most what an honest phone gets. The live test added 1.5 s of latency to one client: every move was credited exactly 300 ms, and with 100 ms added it was credited 118 ms."

**Flag fall.** The writer's timer fires at `remaining + 300 ms`, because a move already in flight could still earn up to the cap. A move whose charged time reaches the remaining time flags on arrival. Both paths compute the same thing, so they can't disagree. If the flagging player's opponent has only a king, or a king and one minor piece, the result is a draw.

**Simultaneous actions.** "The rule is: commands are decided in arrival order at the writer, and every deadline is a virtual event at its own time." So:

- move, then resignation: the move counts, then black resigns;
- resignation first: the move is rejected with `game_over`;
- a resignation arriving after white's flag fell: white lost on time, even if the timer callback hasn't run yet, because the decision function checks pending deadlines before anything else.

"I unit-test every permutation of move, resignation and timer at three arrival times, and the live test fired all three from two gateways 24 times: every round produced exactly one end event per client and the same result in the database, with three different orderings observed."

**Clocks across failover.** The clocks after each move are stored on the move row and on the game row with `clock_at`. The claim charges the side to move only for the time the old writer was demonstrably alive after `clock_at`; the old instance writes its last renewal time every second. The outage itself is credited back and recorded in `writer_events`. Uncertainty is one renewal interval, resolved in the player's favour.

**Host pauses.** Monotonic time on macOS doesn't advance during sleep, so no player is charged for a laptop sleep. Leases lapse, though: writers wake, find their renewal refused, and re-claim with a new token. I saw this locally as same-instance "takeovers" when the Docker VM's clock jumped. Abort deadlines are wall-clock, so an unstarted game can abort right after a wake.

---

## 🔧 Deep Dive 3: Matchmaking and Exactly-Once Ratings

**Range widening.** A ticket's range is `min(600, 100 + 50 × floor(wait / step))`, with a 5-second step locally and 10 seconds in production. Two tickets pair only if the rating gap is within the *smaller* of their ranges, so a long-waiting player can't pull a fresh one into a mismatch.

**Atomic pairing.**

1. Begin; select the pool's waiting tickets oldest-first with `FOR UPDATE SKIP LOCKED`.
2. Choose pairs oldest-first, each taking the closest-rated compatible partner.
3. For each pair, insert the game and update both tickets to matched, checking that exactly two rows changed.
4. Commit.

Both game services sweep every second and the gateway pairs immediately after a seek. "A ticket locked by one transaction is invisible to the others, so a ticket can be in one pair only, and the game exists if and only if both tickets say matched."

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Tickets in PostgreSQL, SKIP LOCKED pairing | Atomic with game creation; any number of sweepers | Polling; table scans at very large pools |
| ❌ In-memory queue on one matchmaker | Fast, no polling | Needs its own failover; crash loses the queue |
| ❌ Valkey sorted set + Lua | Fast and atomic in Valkey | Game creation in PostgreSQL is a second step that can fail halfway |

**A race the live test found.** "One player seeking twice at the same instant through two gateways ended up in two games. The 'already in a matched game?' check ran before the ticket insert. A concurrent pairing had already locked and matched the old ticket but not committed; my insert waited on the unique index for that pairing to commit, then succeeded, while my check had already passed. Moving the check after the insert fixed it, because the insert is exactly what waits for the concurrent pairing. I added an integration test that seeks twice per player while pairing runs."

**Ratings.** Glicko-2, one game per rating period, per category. "Over Elo because each rating carries a deviation: new players converge quickly, and matchmaking could widen the search for uncertain ratings." The update runs inside the transaction that finishes the game:

1. `UPDATE games SET ratings_applied = true WHERE id = ? AND status = 'finished' AND rated AND NOT ratings_applied`; zero rows means already rated, so stop.
2. Lock both rating rows in user-id order, so two simultaneous games for the same player can't deadlock or lose an update.
3. Compute both new ratings from the pre-game values, update, insert two history rows (whose primary key is a second guard), store the diffs on the game.

"A retried finish, a second writer after failover, or an admin re-run all hit the guard. The live test re-ran the rating step three times concurrently on a finished game and resigned one game three times through both gateways: ratings moved once, two history rows each."

---

## 📡 Fan-out, Reconnect and Spectators

- The writer publishes each event on the game's Valkey channel after commit. A gateway subscribes once per game with local sockets.
- Pub/sub is at-most-once. Every event carries `version`; a client seeing a gap, or reconnecting, sends `join` with its last ply. The gateway subscribes *before* reading the snapshot, sends moves after that ply plus the state, then replays buffered events newer than the snapshot. Moves carry client ids, so a resent move is answered `duplicate`.
- If a writer dies after committing but before publishing, its successor's claim publishes a `writer` event with a higher version, the gap triggers a resync, and the missing move arrives.
- **Spectators** share the channel, but the gateway releases moves and the result to a watch socket only at commit time + the game's delay (15 s by default). Their snapshot is the position as of `now − delay`, with draw offers and the result withheld. REST reads apply the same rule, the archive withholds games that ended inside the delay, and the live list shows no position. Watch sockets are read-only at the gateway, and the writer checks the player regardless.
- Each gateway writes its local spectator count to a per-game hash every 2 s; stale entries from a dead gateway stop counting after three intervals.
- **At large audiences** the per-socket release timers break first. Next step: one delay queue per game per gateway. After that: a broadcast tier with one subscriber per region holding the delay once, publishing delayed segments that a CDN caches, since every spectator sees the same delayed stream.

---

## 🤖 Bots and Aborts

- **House bots** (random or greedy legal moves, no engine) are played by the game's writer: when it's a bot's turn, the writer schedules a move through its own queue, so bot games take the same path as human games, including persistence, events and failover.
- **The load script** plays bots the other way, as WebSocket clients through both gateways, so it measures the whole path a person's move takes.
- **Abort**: if the side to move hasn't made its first move by the deadline, the writer's timer ends the game as aborted, unrated. A player can also abort, or resign, before ply 2, which aborts too. The live test checked both: no move at all, and white moved but black didn't.

---

## 📊 Observability

| Signal | Why it matters |
|--------|----------------|
| Writer command time by type and outcome | Mostly commit time; the first thing to rise when the database struggles |
| Lease events: acquire, takeover, lost, fenced, release | Takeovers without crashes mean pauses or clock jumps |
| Games per writer | Rendezvous hashing should keep this even |
| Gateway routing attempts by outcome | `lease_busy` and `unreachable` spikes are failovers in progress |
| Gateway command round trip | What players feel, including reroutes |
| Pairings per pool, queue sizes, longest wait | Matchmaking health; widening that hits the cap means a thin pool |
| Game ends by reason | A rise in `timeout` after a deploy can mean a clock bug |

"The admin view reads the same data: instances with their game counts, the takeover log from `writer_events` with the outage credit given, and queue sizes."

---

## ❓ Follow-up Questions

**"Why HTTP between gateway and game service and not a message queue?"** A command needs a reply (applied, rejected with state) within milliseconds, and the routing target changes during failover. A queue would add a hop and still need correlation for the reply. At larger scale I'd switch to persistent gRPC streams between each gateway and each game service.

**"Can the database alone be the writer?"** It can serialize writes, but it can't fire a flag timer. Something must own time per game.

**"What if the fencing token check is forgotten on one write path?"** Then that path can corrupt a game. That's why every write in the repository goes through one function that includes the token and the expected version, and the integration test checks a stale token is refused.

**"How big can one game service get?"** Memory is small per game; the limits are timer count and commit throughput. I'd cap games per instance and let rendezvous hashing spread new games.

---

## 🛡️ Failure Handling

| Failure | What happens |
|---------|--------------|
| Writer crashes before commit | Nothing applied; gateway retries to the next writer with the same move id |
| Writer crashes after commit, before publish | Successor's `writer` event exposes the gap; clients resync |
| Writer paused past its lease | Fenced on its first write; drops the game |
| Gateway dies | Clients reconnect anywhere and resync from their last ply |
| Valkey down | No routing, no renewals; writers stop after the lease; nothing lost; resume on recovery |
| PostgreSQL slow | Writer queue backs up; arrival stamps keep clocks fair; failed commits not applied |
| Pub/sub message lost | Version gap → snapshot |

---

## 🧪 Evidence from the Running System

| Claim | Live check (two gateways, two game services) | Result |
|-------|----------------------------------------------|--------|
| Stale and illegal moves rejected with state | Move for ply 1 at ply 2; illegal move | Both rejected, state at ply 2 attached |
| A move id applies once | One id sent three times at once via both gateways | 1 applied, 2 duplicate, 1 row |
| Server-side flag | 2 s clock, no client action | Flagged ~2.3 s after the clock started |
| Flag vs bare minor piece | K+R flags against K+N | Draw |
| One result per race | Move + resign + flag, 24 rounds | 24/24 consistent |
| Lag cap | 1.5 s and 100 ms of added latency | Credited 300 ms and 118 ms |
| Failover | SIGKILL, then SIGSTOP of the writer | Takeover, nothing lost, stale writer fenced |
| Pairing | 24 players seek at once, some twice | 12 games, everyone seated once |
| Ratings | Re-run ×3, resign ×3 | Rated once |

In all, 69 checks pass; the load script adds the latency percentiles quoted below.

---

## ✅ Design Review Checklist

1. **Source of truth; when a write succeeds.** PostgreSQL. A move succeeds when its fenced transaction commits; acks and events follow the commit.
2. **Retry after a lost response.** Same move id → `duplicate` with its ply. Resign and draw actions are idempotent transitions; a late retry gets `game_over` and the final state.
3. **Failure between two steps.** Covered above: commit is the line. Pairing commits with game creation; ratings commit with the finish.
4. **Ordering required.** Per-game total order from the writer's versions, with deadlines as events. Nothing across games.
5. **Access enforcement with caches and async paths.** Identity is bound at the WebSocket upgrade from the session; the gateway decides per socket what a role sees; the delay applies to every read path; the writer re-checks the player.
6. **What breaks first, and the evidence.** The primary's commit rate. In the load test, 60 concurrent games through two gateways and two writers ran at 400 moves/s with move-ack p50 23 ms, p90 52 ms, p99 126 ms against one laptop PostgreSQL, and the writer's per-command time is dominated by the commit. Sharding by game id is the first scaling step.

---

## 🔄 Execution Traces

### Success: a move on a healthy writer

1. Gateway A receives `move {moveId m-17, ply 4, uci g1f3}` from Alice's socket, attaches `userId` from the session and `lagMs 18`.
2. The lease names game service B; gateway A posts the command.
3. Writer B stamps arrival, then decides: unknown id; active; Alice is white; ply 4 = 4; white to move; 4,210 ms elapsed, 18 ms credited, 4,192 charged, under her remaining; legal; no ending.
4. Transaction: game row (version 7 → 8 where token 3 and version 7), move row. Commit.
5. Apply, publish v8, re-arm Black's flag timer. Reply `applied`; gateway A acks Alice; gateways A and B push v8; Carol's spectator socket gets it 15 s later.

### Failure: writer killed mid-game

1. Writer B commits Bob's move at t = 0.3 s; last lease renewal was t = 0.0; B is SIGKILLed at t = 1.3 s.
2. Alice's move reaches gateway A at 1.35 s. The POST to B is refused; gateway A refreshes the registry and retries every 250 ms.
3. About 3 s in, B's heartbeat key and lease expire. Gateway A routes to the preferred live instance, A, which acquires the lease.
4. A's claim: lock the row, token 3 → 4, replay six moves, charge White zero for the outage (B's last renewal predates the move), write `writer_events`, publish `writer` v8.
5. A applies Alice's move (v9) about 2.5 s after she sent it. Black's clock is untouched; the log has seven contiguous plies.

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Rationale |
|----------|----------|---------------|-----------|
| Concurrency | Single writer per game | Optimistic versions, no owner | Flag timers need exactly one owner |
| Split brain | Fencing token in every write | Lease expiry alone | Paused processes wake up wrong |
| Clock source | Server monotonic time | Client timestamps | Clients can't be trusted with time |
| Lag | Credit ≤ 300 ms of measured RTT/2 | None, or a quota | Fair and bounded; simple to test |
| Fan-out | Pub/sub + versions + snapshot | Durable stream per game | Resync is cheap; one source of truth |
| Matchmaking | PostgreSQL tickets, SKIP LOCKED | Valkey queue + Lua | Atomic with creating the game |
| Ratings | Glicko-2 in the finishing transaction | Elo; async job | Deviation; exactly once by construction |
| Spectator delay | Gateway + REST, server-side | Client-side | Can't be bypassed |

---

## 🚀 Scaling Path

1. **Shard PostgreSQL by game id.** The fenced transaction stays single-shard. Ratings move to a user-keyed store fed by an outbox from each game shard, applied idempotently by game id.
2. **Partition leases.** Hash games into 4,096 partitions and lease partitions, not games, once instances hold tens of thousands of games.
3. **Broadcast tier** for large audiences, with CDN-cached delayed segments.
4. **In-memory matchmaker per pool and rating band**, with the same single-writer and fencing pattern as games.
5. **Archive compaction**: finished games become one compact blob each in object storage; the move table keeps only live and recent games.
