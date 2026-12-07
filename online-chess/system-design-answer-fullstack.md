# Online Chess - System Design Answer (Full-Stack Focus)

*A 45-minute interview answer covering the real-time platform around a chess game: the client, the gateways, the game writer, clocks, matchmaking, reconnects and spectators.*

---

## 📋 Opening: Clarifying the Problem

"Before I draw anything I want to pin down what's actually hard here. Move validation is a solved problem: a library like `chess.js` tells me whether a move is legal and whether the game is over. So I'm going to treat chess as a black box and spend the time on the platform around it."

Questions I'd ask:

1. **Real-time, or correspondence?** Real-time: bullet (1 minute) through classical (30 minutes), with increments.
2. **Who owns the clock?** The server. A client that decides when it ran out of time can lie.
3. **Scale?** Let's say 500k concurrent games and 5 million connected sockets at peak, counting lobby browsers and spectators.
4. **Spectators?** Yes, on a delay, because a live feed lets a friend relay moves to a cheating player.
5. **Ratings and matchmaking?** Yes: pools per time control, rating-based pairing, ratings updated after each rated game.

"So the hard problems are: one authoritative state per game, server clocks that are fair to laggy players, what happens when a move and a resignation and a flag fall arrive at the same instant, reconnecting without losing a move, matchmaking that never pairs someone twice, and a spectator channel that can't leak the live position."

---

## 🎯 Requirements

### Functional

- Seek a game in a pool (1+0, 3+2, 5+3, 10+5, 30+0); the accepted rating range widens while you wait
- Play: drag, click or keyboard moves; draw offers; resign; abort before both sides have moved
- All endings: checkmate, stalemate, threefold repetition, fifty-move rule, insufficient material, resignation, agreement, flag fall (a draw if the opponent can't mate), abort
- Reconnect mid-game with no lost or duplicated moves
- Watch live games with a broadcast delay and a spectator count
- Archive with move-by-move replay; profiles with rating history; an admin view

### Non-Functional

| Requirement | Target |
|-------------|--------|
| Move round trip within a region | p99 < 150 ms |
| Clock error per move | < 50 ms, measured by the server |
| Writer failover | game resumes in < 10 s |
| Acknowledged moves lost | zero |
| Spectator delay | 15 s, enforced server-side |

---

## 📐 Back-of-the-Envelope

| Quantity | Estimate | Consequence |
|----------|----------|-------------|
| Concurrent games | 500k | Writer state ~5 KB each: ~2.5 GB across the fleet, so memory isn't the limit |
| Moves | one per ~10 s per game → 50k/s | 50k small transactions per second: more than one database primary |
| Sockets | 5M (players, lobby, spectators) | ~30 KB each → ~150 GB of gateway memory, around 100 gateway hosts |
| Move log | ~4B moves/day | ~2 TB/day raw; finished games compact into one blob each |
| Events | 50k/s, each to 2-3 gateways | Pub/sub is fine; a viral game's spectators are the exception |

"The numbers tell me where to spend design effort: the database write path and the spectator fan-out, not writer memory."

---

## 🏗️ High-Level Architecture

```
┌───────────────┐      ┌──────────────────────┐
│ Browser (SPA) │─WS──▶│ Gateway A / B / ...  │  sockets, sessions, RTT,
│ board, clocks │◀─────│ REST + WebSocket     │  spectator delay buffers
└───────────────┘      └───┬──────────────▲───┘
                           │ command       │ events (pub/sub)
                           │ by game id    │
                           ▼               │
          ┌────────────────────────────────┴──────┐
          │ Valkey: leases, instance registry,     │
          │ sessions, one channel per game         │
          └────────────────▲──────────────────────┘
                           │ publish after commit
          ┌────────────────┴──────┐   ┌──────────────────────┐
          │ Game service 1         │   │ Game service 2        │
          │ one writer per game    │   │ one writer per game   │
          │ clocks, timers, bots   │   │ matchmaking sweep     │
          └───────────┬───────────┘   └───────────┬──────────┘
                      │  fenced transactions       │
                      ▼                            ▼
          ┌─────────────────────────────────────────────┐
          │ PostgreSQL: games, move log, tickets, ratings│
          └─────────────────────────────────────────────┘
```

"I split the edge into two tiers on purpose. **Gateways hold connections; game services hold games.** Sockets scale with every connected person, including lobby browsers and spectators, and they're bound by memory and file descriptors. Games scale with active play and are bound by CPU and consistency. If sockets lived on the game writer, a gateway deploy would move games, and the two players of one game would have to land on the same box. With the split, Alice can be on gateway A, Bob on gateway B, and the game's writer on either game service. The cost is one internal hop per command and a routing layer, which I'll get to."

---

## 💾 Data Model

| Table | Key columns | Notes |
|-------|-------------|-------|
| games | id, white_id, black_id, status, result, end_reason, fen, ply, version, white_ms, black_ms, clock_at, writer_token, ratings_applied | `version` is the event sequence number; clocks are valid as of `clock_at` |
| moves | (game_id, ply) PK, uci, san, fen_after, client_move_id (unique per game), think_ms, lag_credit_ms, charged_ms, white_ms, black_ms, server_ts | The move log is the game; server-measured times are stored with every move |
| match_tickets | id, user_id, time_control, rating, status, game_id | Partial unique index: one waiting ticket per player |
| ratings | (user_id, category), rating, rd, volatility | Glicko-2 per category |
| rating_history | (user_id, game_id) PK | Second guard against double rating |
| writer_events | game_id, instance_id, previous_instance, token, reason, outage_credit_ms | Every writer claim and takeover |

"PostgreSQL is the source of truth. A move exists when its row commits. The `(game_id, ply)` key makes a gap or a duplicate ply impossible, and the unique client move id makes a retried move impossible to store twice."

---

## 🔌 API and Socket Protocol

```
REST
POST   /api/v1/seeks              seek in a pool (pairs at once if possible)
GET    /api/v1/seeks/mine         ticket, current range, next widening, game id once matched
POST   /api/v1/games/bot          game against a house bot
GET    /api/v1/games/live         live games and spectator counts
GET    /api/v1/games/:id          game + moves (delayed view for non-players while live)
GET    /api/v1/users/:username    ratings and history
GET    /api/v1/admin/overview     writers, failovers, queues

WebSocket /ws
client → join {gameId, role, lastPly} · move {gameId, moveId, ply, uci} · resign · offer/accept/decline draw · abort · pong
server → sync {game, moves since lastPly} · event {version, move?, end?, clock} · ack {moveId, status, state?}
         spectate {move?, end?} (delayed) · spectators {count} · ping {t, rttMs}
```

"Every move carries two things from the client: a **move id** it generated, and the **ply it expects**. The id makes retries safe; the ply makes stale moves detectable. Neither carries a user id: the gateway takes identity from the session cookie when the socket is opened, and the message schema strips any user id field a client adds."

---

## 🖥️ Frontend Architecture

```
┌──────────── Play page ─────────────┐
│ Opponent bar (name, rating, clock) │
│ ┌────────────────────────────────┐ │   ┌─────────── Side panel ────────────┐
│ │ SVG board                      │ │   │ Connection: Live · gw-a · RTT 22ms │
│ │ drag · click · keyboard cursor │ │   │ writer gs-b · reconnected 1×       │
│ │ confirmed position + 1 pending │ │   │ Result banner / draw offer         │
│ └────────────────────────────────┘ │   │ Move list · typed-move input       │
│ My bar (clock interpolated)        │   │ Chaos: drop socket, add latency    │
└────────────────────────────────────┘   └────────────────────────────────────┘
```

- **One store for the live game** (Zustand): the last confirmed snapshot from the server, the move list, the clock as last reported plus the local time it arrived, and at most one *pending* move of mine.
- **The board shows confirmed position + pending move.** The move appears instantly when I drop it, but the server's snapshot is the truth: a rejection removes it and triggers a resync.
- **Clocks are display only.** The server sends both clocks and which side is running; the client counts the running side down from when the update arrived. It never declares a flag fall.
- **Reconnect indicator.** The socket wrapper reconnects with backoff; the board shows "Connection lost, reconnecting… your moves are kept" while it does.
- **Keyboard alternative**: arrow keys move a cursor over the board, Enter picks up and drops, and a text box accepts "Nf3" or "g1f3".
- Spectator view: same board, read-only, with a "Broadcast delay 15 s" badge. Archive: replay with a slider, keyboard arrows and the server's timing for each move.

---

### The move lifecycle on the client

```
          drop piece
 idle ───────────────▶ pending (shown on the board, move id m-17, ply 4)
  ▲                          │
  │ event v8 contains m-17   │ ack rejected (stale, illegal, game over)
  │ or snapshot contains it  ▼
  └────────────── confirmed ◀── resync from last ply ◀── rollback + notice
                             ▲
   socket drops ─▶ reconnect ─┘ (snapshot lacks m-17 at ply 4 → resend same id)
```

"Only one pending move at a time keeps the client simple: the board is always either the server's position or the server's position plus one move I made. Without premoves that's all a player can have in flight anyway."

---

## 🔧 Deep Dive 1: One Serialized Writer per Game

"The central decision: every game has exactly one writer at a time, a single in-memory object inside one game-service process, and every command for that game goes through one queue in arrival order: moves, resignations, draw offers, and the writer's own timers."

Processing a command is **decide → persist → apply → publish**:

1. **Decide** is a pure function of the state, the command and its arrival time. That's what makes the race rules unit-testable over every interleaving.
2. **Persist** is one PostgreSQL transaction: update the game row (guarded by the writer's token and the expected version), insert the move, and if the game ended, the result and the rating update.
3. Only after commit do I **apply** to memory and **publish** the event. A decision that fails to persist is never applied.

**Finding the writer.** A lease in Valkey (`SET NX` with a 3-second expiry, renewed every second) says who *should* write. The gateway reads the lease to route a command; if there's no lease, it sends the command to the game's preferred instance by rendezvous hashing over live instances, which claims it. Each game service also sweeps for active games with no lease, so a game nobody is touching (waiting on a flag fall) still gets a writer after a crash.

**Fencing.** The claim transaction increments `writer_token` on the game row, and every later write includes `WHERE writer_token = mine`. A writer paused past its lease, by a GC pause, a container freeze or a laptop sleep, wakes up believing it still owns the game. Its first write touches zero rows; it learns it was fenced and drops the game.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Single writer + lease + fencing token | One ordering rule; timers have one owner; decisions in memory | Lease machinery; a few seconds' pause for one game on failover |
| ❌ Any instance, optimistic version check on the row | No routing | Nobody owns the flag-fall timer; two instances race to flag |
| ❌ Lease alone, no token | Simpler | A paused writer wakes and overwrites its successor |

**Why the single writer works here.** Chess has an event with no request behind it: a flag fall. Someone has to hold a timer for every game, and if two processes hold it, both try to end the game. A single writer owns the timers, decides a move against a resignation against a flag fall with one rule, and keeps the `chess.js` history warm, which threefold repetition needs.

**Why optimistic concurrency fails.** It serializes writes, but not decisions that depend on time. Two instances each holding a timer for the same game would both decide "white flagged"; one write wins on the version check, but the loser has already told its clients something. And every command would need a read before the write.

**What I give up.** When a writer dies, that one game is unavailable until the lease expires (3 seconds locally, 5-10 in production) and another instance rebuilds it from the move log. Moves sent during the outage wait at the gateway, which keeps retrying; they're delayed, not lost.

---

## 🔧 Deep Dive 2: Clocks, Lag and Simultaneous Actions

**Server-measured time.** The writer measures, on a monotonic clock, from the moment the turn started (the commit of the previous move) to the moment this move *arrived* at the writer. It stamps arrival before the command waits in the queue, so a slow database commit for an earlier command isn't charged to anyone. No clock runs before ply 2; each side's first move has a 30-second abort window instead.

**Lag compensation with a cap.** The gateway pings each socket every 2 seconds and keeps a smoothed round-trip time. With each move it sends half of it as `lagMs`, and the writer credits `min(lagMs, 300 ms, elapsed)`.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Server time, credit ≤ 300 ms of measured lag | Fair to distant players; cheating gain bounded | Gateway must measure RTT; a cap to defend |
| ❌ Trust client timestamps | Perfectly fair for honest clients | A modified client reports any think time |
| ❌ Server time, no compensation | Simple | A player 150 ms away loses most of a minute over a bullet game |

"The cap is the defence. A client that slows its pongs to look laggy gains at most 300 ms per move, which is what an honest mobile connection gets anyway. Honest one-way latencies are 20-80 ms on the same continent and 150-250 ms on mobile, so the cap costs honest players nothing. In the live test, a client with 1.5 s of added latency was credited exactly 300 ms per move, and at 100 ms it was credited 118 ms."

**Flag fall is detected by the server.** The flag timer fires at `remaining + 300 ms`, because a move already in flight could still earn up to the cap. A move whose charged time reaches the remaining time flags on arrival. So the timer and a late move always agree.

**Simultaneous actions.** Commands are decided in arrival order, and a deadline is a virtual event at its time. A resignation that arrives after white's flag fell finds the game already lost on time, even if the timer hasn't run yet. Exactly one command ends the game; everything after gets `game_over` and the final state.

"I tested that by firing a move, a resignation and a flag fall at the same instant from two gateways, 24 times. Every round ended with one consistent result, the same in the database and on both clients, and the outcomes varied: sometimes the move landed then the resignation, sometimes the resignation won, sometimes the flag. That variety is how I know the races really overlapped."

**Failover keeps clocks right.** The clocks are stored with every move. On takeover, the side to move is charged only for the time the old writer was demonstrably alive after the last move (each instance writes its last renewal time), not for the outage. In the live test, white's turn spanned a 2.6-second outage and she was charged 209 ms.

**What I give up.** The 300 ms is a policy number I have to defend, and a precise scheme (a refilling lag quota) would be fairer at the margins. And a long host pause is subtle: monotonic time doesn't advance while a laptop sleeps, so no player is charged, but leases lapse and writers must re-claim their games on wake.

---

## 🔧 Deep Dive 3: Reconnecting Without Losing or Duplicating a Move

"Valkey pub/sub is at-most-once. A gateway that reconnects to Valkey misses messages, and a phone that switches networks misses everything for a few seconds. Rather than make the fan-out durable, I make catching up cheap."

1. Every event carries the game's **version**. A client that sees version 9 after version 7 knows it missed one.
2. On a gap, or on reconnect, the client sends `join` with its **last ply**. The gateway subscribes to the game channel *first*, then reads the snapshot from PostgreSQL, sends the moves after that ply plus the current state, then replays anything that arrived meanwhile, skipping versions the snapshot already had.
3. The client holds at most one **pending move**. After a reconnect, if the snapshot doesn't contain it and the position is still at its ply, the client resends it **with the same move id**. The writer remembers every move id (rebuilt from the log after a failover) and answers a known id with `duplicate`, even after the game ended.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Pub/sub + versions + snapshot resync | Cheap fan-out; one source of truth | A missed event costs a snapshot read |
| ❌ Durable per-game stream (Kafka, Streams) | Replay from an offset | Another stateful system per game; still need snapshots for new joiners |
| ❌ Server pushes full state every event | No gaps possible | Bandwidth grows with game length |

"In the browser test, Bob's socket was dropped server-side mid-game. His board showed the reconnect indicator, he reconnected, played Nc6 by typing it, and the game ended in mate with exactly seven moves on both screens and in the database. In the scripted test, Bob sent a move and his socket was killed before the ack. On reconnect his resend came back `duplicate` and the move is in the log once."

**What I give up**: the client has to be a little clever (versions, one pending move, resend logic), and an event lost right before a long think stays invisible until the next event or the client's next resync.

---

## 🎲 Matchmaking and Ratings

- One queue per time control, stored as waiting rows. A ticket's acceptable range starts at ±100 and widens by 50 every few seconds, up to ±600; the lobby shows the current range and when it next widens. Two tickets pair only if **each** is inside the other's range, so a long-waiting player can't drag a fresh one into a lopsided game.
- **Pairing is one transaction**: lock the waiting tickets with `SKIP LOCKED`, pick pairs oldest-first by closest rating, create each game and mark both tickets matched. Two sweepers plus pair-on-seek can run at once; a ticket one transaction has locked is invisible to the others.
- "My live test found a real race: a player seeking twice at once through two gateways could end up in two games, because the 'already playing?' check ran before the ticket insert, and the insert is what waits for a concurrent pairing of the old ticket. Moving the check after the insert fixed it."
- **Glicko-2** over Elo, because each rating carries a deviation: a new player's rating moves fast and settles as games accumulate. Ratings are applied in the same transaction that finishes the game, guarded by a `ratings_applied` flag, so a retried finish or a takeover can't rate a game twice.

---

## 👁️ Spectators

- Spectators share the game's pub/sub channel, but the gateway releases each move to a spectator socket only at **commit time + 15 s**. Their snapshot is the position as of 15 seconds ago, with draw offers and the result withheld until the delay passes.
- The delay is enforced **on the server**, for the socket and for every REST read (game, archive, live list). A client-side delay would be trivially bypassed by reading the socket.
- Spectator sockets are read-only: a move from a watch-only socket is rejected at the gateway, and the writer separately checks the player.
- At large audiences, per-socket timers are what break: a million spectators means a million timers per move. The fix is one delay queue per game per gateway, then a broadcast tier that holds the delay once per region and publishes delayed segments a CDN can cache, because every spectator sees the same delayed stream.

---

## 🏁 Game Endings and Edge Rules

| Ending | Who detects it | Notes |
|--------|----------------|-------|
| Checkmate, stalemate, insufficient material | Writer, via `chess.js`, after each move | Ends in the same transaction as the move |
| Threefold repetition, fifty-move rule | Writer, after each move | Automatic, no claim: simpler online UI than FIDE's claim protocol |
| Resignation, draw agreement | Writer, from a command | A move by the offered player declines an offer |
| Flag fall | Writer's own timer, or a move that arrives too late | Draw if the opponent has only a king or king + one minor piece |
| Abort | Writer's timer at the first-move deadline, or a player before ply 2 | Unrated; resigning before ply 2 is also an abort |

"The flag-fall material rule is the USCF-style approximation. FIDE says a player who runs out of time loses unless the opponent can't mate 'by any series of legal moves', which also counts helpmates such as knight against pawn. Getting that exactly right needs a small search; I'd call out the difference rather than pretend it's exact."

**House bots.** For demos and load tests there are random and greedy bots. A house bot's moves are made by the game's writer itself, through the same queue as a person's move, so a bot game exercises exactly the same path. The load script instead plays bots over WebSockets through both gateways, the way a person would.

---

## 📈 Scaling Path

| What breaks | When | Fix |
|-------------|------|-----|
| Database commits (one per move) | Tens of thousands of moves per second | Shard by game id; game row, move log and fencing token stay on one shard |
| Rating update in the finishing transaction | Once ratings live in a separate, user-keyed database | Outbox from the game shard, applied idempotently by game id |
| Per-game leases | Hundreds of thousands of games per region | Lease partitions of games instead (4,096 partitions), cutting renewals by 1000x |
| Spectator timers on a viral game | Hundreds of thousands of viewers | Per-game delay queue per gateway, then a broadcast tier + CDN |
| Matchmaking table scans | Very large pools | One in-memory matchmaker per pool and rating band, the same single-writer pattern |

"The evidence for the first row is in the load test: at 400 moves per second against one laptop database, the median move acknowledgement was 23 ms and the writer's time was almost all commit. Everything else in the path is in-memory work measured in microseconds."

---

## ✅ Design Review Checklist

1. **Source of truth and a successful write.** PostgreSQL's move log and game row. A move succeeds when its fenced transaction commits; it's acknowledged and published only after that.
2. **A client retries after losing the response.** Same move id → `duplicate`. Resign and draw actions are state transitions; a retry after the end gets `game_over` with the final state.
3. **A server fails between steps.** Before commit: nothing happened; the gateway retries to the next writer. After commit, before publish: the successor's claim publishes a higher version, clients see the gap and resync. Pairing and ratings each commit with the step they depend on.
4. **Ordering.** A total order per game from the single writer's version numbers, deadlines included. Nothing across games.
5. **Access with caches and async paths.** Pub/sub delivers everything to gateways; the gateway decides per socket what a role may see. Commands carry the session's identity.
6. **What breaks first.** The database primary's commit rate: one transaction per move, and locally the writer's time is almost all commit (p50 ack 23 ms at 400 moves/s on one laptop database). At 50k moves/s I shard by game id; the game row, move log and token live together, so the fenced transaction stays on one shard.

---

## 🔄 Execution Traces

### Success: a move across two gateways

1. Alice (gateway A) drags g1→f3 at ply 4; her board shows it as pending; the client sends move id m-17, ply 4.
2. Gateway A attaches her user id from the session and `lagMs = 18`, reads the lease: game service B.
3. Writer B stamps arrival and decides: new id, her turn, ply matches, 4.2 s elapsed minus 18 ms credit is under her remaining time, legal, no ending.
4. One transaction updates the game row (version 7 → 8, guarded by token 3) and inserts the move. Commit.
5. Writer B publishes event v8 and re-arms Black's flag timer. Gateway A acks Alice; gateways A and B both push v8. Carol, spectating, sees the move 15 seconds later.

### Failure: the writer dies mid-game

1. Writer B commits Bob's move at t = 0.3 s and is SIGKILLed at t = 1.3 s. Its last lease renewal was at t = 0.0.
2. Alice moves at 1.35 s. Gateway A's request is refused; it keeps retrying every 250 ms.
3. At about 3 s the lease expires. The preferred live instance, game service A, takes the lease and claims the game: token 3 → 4, replays the move log, and charges White nothing for the outage, since the last renewal predates the last move.
4. Alice's move is applied about 2.5 s after she sent it. Both clients see the writer-change event and then her move. Nothing was lost or duplicated, and Black's clock is untouched.
5. Had B only been frozen, its first write after waking would have been refused by the token check.

---

## 🧪 How I'd Prove It Works

"Unit tests cover the decision function, but the claims in this design are about processes and networks, so I'd test them against the running system: two gateways, two game services, a real database."

| Claim | Test | Result in the local build |
|-------|------|---------------------------|
| Stale and illegal moves are rejected with the state | Send a move for an old ply and an illegal move | Both rejected with the current ply and position |
| A move id is applied once | Send one id three times at once through both gateways | One `applied`, two `duplicate`, one row |
| One result per race | Move + resignation + flag fall at the same instant, 24 times | 24/24 consistent, three different orderings seen |
| Lag credit is capped | Add 1.5 s and 100 ms of latency to one client | Credited 300 ms and 118 ms |
| Failover keeps position and clocks | SIGKILL the writer mid-game, then move | Applied after ~2.5 s by the other instance; nothing lost; outage not charged |
| A paused writer can't write | SIGSTOP the writer, let the other take over, resume it | Woken writer never wrote and dropped the game |
| No double pairing | 24 players seek at once, some twice | 12 games, every player seated once |
| Spectators are delayed and read-only | Watch with a 3 s delay; try to move | Move seen ~3.0 s after commit; spectator moves rejected |

"The load script then plays 60 bot games at once across both gateways and both writers: 5,121 moves, p99 acknowledgement 126 ms, games split 31/29 between the writers."

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Game state | Single serialized writer | Optimistic row versions | Timers need one owner |
| Split brain | Fencing token in every write | Lease expiry alone | Paused writers wake up wrong |
| Clocks | Server time + 300 ms lag cap | Client timestamps | Clients can't be trusted with time |
| Fan-out | Pub/sub + versions + resync | Durable stream per game | Catching up is cheap |
| Tiers | Gateways apart from game services | Sockets on the writer | Different scaling axes |
| Matchmaking | DB tickets, SKIP LOCKED pairing | In-memory queue | Atomic pairing at this scale |
| Ratings | Glicko-2 in the finishing transaction | Elo; async job | Deviation; exactly once |
| Spectator delay | Server-side, every read path | Client-side | Can't be bypassed |

---

## ❓ Likely Follow-up Questions

**"Why not put the game state in Redis and skip the writer?"** Because the clock needs an owner. Redis can hold the position, but something still has to fire the flag at the right moment, and that something is a writer. Once there's a writer, keeping state in its memory and the log in PostgreSQL is simpler than splitting it three ways.

**"What happens if the two players' gateways disagree about what happened?"** They can't: gateways never decide anything. Both relay the writer's events, which carry versions, and a client that sees a gap resyncs from the database.

**"How do you stop a spectator from relaying moves to a player?"** The 15-second server-side delay. It doesn't stop someone sitting next to the player, which is why serious events add venue rules and longer delays.

**"What if a player's laptop clock is wrong?"** Nothing changes: no client timestamp is trusted. Client timestamps are stored for debugging only.

**"How would premoves work?"** A premove is a move the client queues before its turn. The writer would accept it as a conditional move and play it the moment the opponent's move commits, charging zero think time, since the player didn't think on their own clock.

---

## 🚀 What I'd Build Next

- Per-partition leases instead of per-game leases once a game service holds tens of thousands of games
- A broadcast tier with CDN segments for top games
- A lag quota instead of a flat cap, and premoves (which interact with lag compensation: a premove should be charged zero)
- Engine-based anti-cheat, which is the other half of fairness in online chess
