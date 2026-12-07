# Online Chess - System Design Answer (Frontend Focus)

*A 45-minute interview answer on the client of a real-time chess platform: the board, the live game state, clocks, reconnecting, the lobby, spectating and replay.*

---

## 📋 Opening: What the Client Is Responsible For

"In online chess the server is the authority: it validates every move, runs the clocks and decides the result. So the client's job is not to be right, it's to *feel* instant while never pretending to be right. That tension shapes everything: optimistic moves that can be rolled back, clocks that tick smoothly but never declare a flag, and a connection that can drop at any moment without losing a move."

Questions I'd ask:

1. **Devices?** Desktop and mobile web; touch drag and mouse drag both matter.
2. **Accessibility?** Yes: a keyboard-only player must be able to play a full game.
3. **Network?** Assume flaky: phones switch networks mid-game, laptops sleep.
4. **Spectating and replay?** Yes: watch live games on a delay; replay finished games move by move.
5. **What does the server give me?** A WebSocket per tab for live games, REST for everything else.

---

## 🎯 Requirements

### Functional

- Lobby: pools by time control with queue counts; a seek that shows the current accepted rating range widening over time; play a house bot; resume my games; list of live games to watch
- Game page: board with drag, click and keyboard moves; clocks; move list; draw offer/accept/decline; resign; abort; connection status
- Spectator page: read-only board with a broadcast-delay badge and spectator count
- Archive and replay; profile with rating history; admin dashboard

### Non-Functional

| Requirement | Target |
|-------------|--------|
| Move feedback | Piece lands in < 16 ms (one frame) after drop, confirmed by the server within ~1 RTT |
| Clock display | Smooth to 0.1 s under 10 s, never ahead of the server by more than one-way latency |
| Reconnect | Automatic, with visible status; no lost or duplicated move |
| Accessibility | Full game playable by keyboard; screen reader announces squares |
| Bundle | < 150 KB gzipped for first load |

---

## 🏗️ Client Architecture

```
┌──────────────────────────────────── Browser tab ────────────────────────────────────┐
│                                                                                        │
│  Routes (TanStack Router, file-based)                                                  │
│  /lobby   /play/$gameId   /watch/$gameId   /archive   /archive/$gameId   /profile/$u   │
│     │            │               │                │                                    │
│     ▼            ▼               ▼                ▼                                    │
│  REST polling   ┌──────────────────────────┐   REST once                               │
│  (seek, queues, │ Live game store (Zustand) │   (game + moves)                          │
│  live list)     │ confirmed snapshot         │                                         │
│                 │ moves[] · version          │                                         │
│                 │ clock + receivedAt         │                                         │
│                 │ pending move (≤ 1)         │                                         │
│                 │ connection status          │                                         │
│                 └────────────┬──────────────┘                                          │
│                              │                                                         │
│                 ┌────────────▼──────────────┐                                          │
│                 │ GameSocket: reconnect +    │──── WebSocket ───▶ gateway A or B        │
│                 │ backoff, answers pings     │                                         │
│                 └────────────────────────────┘                                         │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Zustand for the live game**, because the socket handler, the board, the clocks, the move list and the side panel all read it, and the socket handler writes it outside React.
- **REST with polling for the lobby** (seek status once a second, queue counts every few seconds). A seek is a slow-changing record; a socket for it would add a second protocol for little gain.
- **One socket per tab, per game page.** The server routes by game id, so whichever gateway the socket lands on serves the game. The client picks gateway A or B by a stable hash of the username (switchable in the connection badge), which is how two players in the demo end up on different gateways.

---

### The live game store's shape

| Field | Written by | Read by |
|-------|------------|---------|
| `game` (snapshot: players, status, result, fen, ply, version, draw offer, writer) | sync, events | everything |
| `moves[]` | sync (appends after last ply), events (append next ply) | move list, last-move highlight, replay of my own moves |
| `clock` + `clockAt` | sync, events | the two clock bars (interpolated) |
| `pending` (≤ 1) | my move action; cleared by event, snapshot or rejection | board (drawn on top of the snapshot), input lock |
| `connection`, `attempt`, `reconnects`, `gateway`, `rttMs` | socket wrapper, hello, ping | connection badge, reconnect banner |
| `spectators`, `delayMs` | spectator counts, sync | header, delay badge |
| `notice`, `lastAck` | rejections, takeovers | side panel |

"Components subscribe to slices, so a clock tick re-renders only the clock bars, not the board."

### Component breakdown

| Component | Responsibility |
|-----------|----------------|
| `Board` + `useBoardInput` | SVG board; drag, click and keyboard input; legal-target hints |
| `PieceGlyph` | One piece as a glyph, coloured by side |
| `PlayerBar` | Name, rating, rating change, clock (red under 20 s) |
| `MoveList` | Numbered pairs; clickable in replay; shows the pending move |
| `GameActions` | Draw offer/accept/decline, resign (confirm), abort before ply 2 |
| `ConnectionBadge` | Live/reconnecting, gateway, RTT, writer, reconnect count, gateway switch |
| `ChaosPanel` | Drop my socket, add latency; the server's timing of my last move |
| `SeekPanel` | Current range, bounds, wait, next widening, a range bar |
| `ReplayControls` | First/prev/next/last, slider, position counter |
| `RatingChart` | SVG line per category |

---

## 🔌 What the Client Sends and Receives

```
client → join {gameId, role: play|watch, lastPly}
         move {gameId, moveId, ply, uci}       (moveId: crypto.randomUUID; ply: moves I have)
         resign · offer_draw · accept_draw · decline_draw · abort
         pong {t}                               (answering the gateway's ping at once)

server → sync {game, moves after lastPly}      (snapshot)
         event {version, kind, move?, end?, clock, drawOffer}
         ack {moveId, status, reason?, state?}
         spectate {move?, end?, clock}         (spectators, already delayed)
         spectators {count} · ping {t, rttMs} · resync
```

"The client never sends a user id; the gateway knows who I am from the session cookie on the upgrade. It never sends a time either, except a client timestamp kept for debugging that nothing trusts."

---

## 🔧 Deep Dive 1: Confirmed State Plus One Pending Move

"The board shows exactly one of two things: the server's last confirmed position, or that position plus the one move I just made. Nothing else."

```
            drop piece (legal by local chess.js)
 confirmed ───────────────────────────────▶ confirmed + pending {moveId, ply, uci}
     ▲                                                 │
     │ event with my moveId, or a snapshot containing it│ ack: rejected
     │                                                  ▼
     └──────────────────────────── resync from last ply ◀── drop pending, show why

 socket drops while pending ─▶ reconnect ─▶ snapshot ─▶ my move in it?  yes → confirmed
                                                                         no, still my ply → resend SAME moveId
                                                                         no, ply moved on → drop pending
```

**How it works.**

1. On drop, the client checks legality with `chess.js` (a hint for responsiveness, not an authority), creates a move id, records the pending move and sends it with the ply it's based on.
2. The board renders `confirmed position + pending move`, so the piece lands in the same frame.
3. The server's event for that move (matched by move id) confirms it; a rejection (stale ply, illegal, game over, flagged) removes it, shows the reason, and asks for a snapshot from my last ply.
4. On reconnect, the snapshot decides: if it contains my move, done; if the game is still at my ply, I resend with the *same* id, and the server answers `duplicate` if it already applied it.

**Events are versioned.** Every event carries the game's version. If I see version 9 after version 7, I missed one, so I don't guess: I send `join` with my last ply and apply the moves the server returns. Events at or below my version are ignored, which makes replays after a resync harmless.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Confirmed snapshot + ≤ 1 pending move | Simple invariant; instant feel; trivial rollback | No premoves |
| ❌ Wait for the server before moving the piece | Never wrong | A visible round trip on every move; awful in bullet |
| ❌ Full client-side game state, reconciled later | Supports premove chains | Two sources of truth; rollback of several moves; clock confusion |

**Why this works for chess.** "Without premoves a player can only ever have one move in flight, because the next move isn't theirs. So one pending slot covers every real case, and rollback is 'forget the pending move'."

**Why the alternatives fail.** "Waiting for the ack makes every move feel laggy by a round trip: 100-200 ms on mobile, every move, which bullet players notice. A full optimistic client state makes the client a second authority: when the server rejects or the clock flags, I'd have to unwind an arbitrary local history and the clocks with it."

**What I give up.** Premoves, which strong bullet players expect. They'd extend the pending slot into a queued conditional move that the server plays the moment the opponent's move commits; I'd add them after the core is solid.

---

## 🔧 Deep Dive 2: Clocks That Tick but Never Decide

"The server owns time. It measures each player's think time between authoritative events and credits a capped amount of lag. The client's only job is to make the countdown look continuous between server updates."

**How the display works.**

1. Every snapshot and event carries both clocks and which side is running, valid as of the server's commit.
2. The client stores that with `performance.now()` at the moment it arrived.
3. Every 100 ms the running side shows `reported − (now − receivedAt)`. Under 10 seconds it shows tenths and turns red.
4. When the next event arrives, the display snaps to the server's numbers.

**What the client never does:** declare a flag fall, stop the game at zero, or send a "my time ran out" message. When my displayed clock hits zero, it sits at 0.0 until the server's end event arrives, which it will: the server flags at `remaining + 300 ms` (the lag cap), and a late move is judged by the same rule.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ Interpolate from the last server value, using local monotonic time | Smooth; immune to wrong device clocks | Display can run ahead by the one-way latency |
| ❌ Compute from server timestamps and the device clock | Looks exact when clocks agree | A device clock five seconds off shows nonsense |
| ❌ Client-run clock that reports to the server | Smooth, offline-capable | The client becomes the authority; trivially cheatable |

**Why interpolation from receipt time.** "Using the device's wall clock against server timestamps breaks on any device whose clock is off, which is common. Measuring from when the update arrived, on the monotonic clock, only needs the device to count seconds correctly. The error is the one-way latency, typically tens of milliseconds, and it's corrected on every event."

**What I give up.** The displayed time is slightly optimistic for my opponent and slightly pessimistic for me by the network delay, and it snaps a little on each update. In a bullet game a player might see 0.2 and lose; the server's timing for every move is shown in the chaos panel and in replay (think time, lag credited, time charged), so the decision is explainable.

**Lag compensation from the client's side.** The gateway pings each socket and the client answers at once; the measured round trip is shown in the connection badge. A "chaos" panel lets me add artificial latency to my own socket: with 1.5 s added, each move shows "lag credited 300 ms (cap 300 ms)", making the policy visible.

---

## 🔧 Deep Dive 3: The Board, Input and Accessibility

**Rendering.** The board is a single SVG with an 800×800 view box: 64 squares, highlights for the last move, check and selection, legal-target dots, and pieces drawn as Unicode chess glyphs with a forced text presentation (so no platform swaps in an emoji pawn). An SVG scales cleanly to any size, needs no image assets, and 32 pieces never stress the renderer. The position comes from the FEN, memoized, so a clock tick doesn't rebuild the pieces.

**Three input methods, one move pipeline.**

1. **Drag**: pointer down on my own piece captures the pointer, a floating copy follows the cursor, and the source piece goes translucent. Pointer up over another square produces the move. Pointer events cover mouse, pen and touch.
2. **Click**: click a piece to see its legal targets (dots on empty squares, rings on captures), click a target.
3. **Keyboard**: the board is focusable; arrow keys move a dashed cursor, Enter or Space picks up and drops, Escape cancels. A live region announces "e2, white pawn. Selected e2". A text box also accepts "Nf3" or "g1f3".

All three produce a UCI string through the same function (which also handles promotion with a chosen piece) and call the same store action, so a keyboard player and a mouse player can't take different code paths.

| Approach | Pros | Cons |
|----------|------|------|
| ✅ One SVG, pointer events, keyboard cursor + typed moves | Resolution-independent; accessible; one input pipeline | Hand-rolled drag |
| ❌ 64 DOM divs + HTML5 drag-and-drop | Familiar | HTML5 DnD doesn't work on touch; ghost image quirks |
| ❌ Canvas | Fastest redraws | No DOM for accessibility; hit-testing by hand anyway |

**Why SVG over canvas.** "Chess redraws at human speed, a few times a second. Canvas buys performance I don't need and loses the accessibility tree I do."

**What I give up.** Drag smoothness on very old phones (an SVG re-render per pointer move), and the glyph look depends on the platform's symbol font. Custom drawn pieces would fix the second at the cost of assets.

---

## 🖥️ Pages

**Lobby.** Five pool cards with live queue counts. Seeking shows a panel: "Your rating 1564. Accepting 1314-1814 (±250), waited 0:17, next widening in 3 s", with a bar showing the current range against the maximum. It polls the ticket every second; when it turns `matched`, the page navigates to the game. Also: play a house bot, resume my games, and the live games list with spectator counts.

**Game.** Opponent bar, board, my bar; side panel with the connection badge (status, gateway, RTT, which writer holds the game, reconnect count), result banner, draw offer prompt, actions, move list, typed-move input with a promotion selector, and the chaos panel. While disconnected, a banner over the board says "Connection lost, reconnecting… your moves are kept".

**Spectator.** The same board, read-only, with a badge: "Broadcast delay 15 s. You see each move 15 s after it is played". The delay is applied by the gateway before the moves reach the browser; the client just renders what arrives.

**Archive and replay.** A table of finished games; replay uses a `?ply=` search parameter (shareable, back-button friendly), first/previous/next/last buttons, a slider, arrow keys, a clickable move list, and the server's timing for the selected move.

**Profile.** Ratings per category with deviation, an SVG line chart of rating history, and recent games. **Admin.** Writers with their game counts and a crash button, gateways, queues, the takeover log, and active games with lease holder and fencing token, polled every 2 s.

---

## 🧭 Routing, Session and the Seek Flow

- The root route checks the session once (`GET /auth/me`) and redirects in an effect: signed out → `/login`, remembering the page the player asked for, so a shared game link lands on that game after sign-in.
- The session is an httpOnly cookie; the client never handles a token, and the same cookie authenticates the WebSocket upgrade.
- Game pages start the socket in an effect keyed on the game id and gateway choice, and stop it on unmount, so navigating between games never leaks a socket.

```
 Lobby                         Server
   │  POST /seeks {10+5}  ───────▶ ticket (waiting, ±100)
   │  GET /seeks/mine   (1 s) ───▶ ±150 … ±250, "next widening in 3 s"
   │  GET /seeks/mine   (1 s) ───▶ matched, gameId g_7f…
   │  navigate /play/g_7f…
   │  WS join {lastPly: 0} ──────▶ sync (ply 0, abort window running)
```

"Polling the ticket once a second is cheap and keeps the widening range honest: the server computes the range from its own clock, the client just shows it."

---

## 📶 Reconnect, End to End

1. The socket closes. The store's status flips to `reconnecting` and the banner appears; the board stays usable for looking, and my pending move (if any) stays pending.
2. The socket wrapper retries with exponential backoff and jitter (300 ms, 600 ms, ... up to 5 s).
3. On open, the store sends `join` with its last confirmed ply.
4. The gateway replies with the moves after that ply plus the current state. The store appends them (they must start at my last ply + 1, or I ask for a full snapshot), updates clocks and status, and resolves the pending move as above.
5. The badge shows "reconnected 1×".

"I tested this in a real browser: two WebKit contexts, Alice on gateway A and Bob on gateway B. Bob's socket was dropped server-side mid-game; his banner appeared, he reconnected, typed Nc6, and the game ended in mate with exactly seven moves on both screens and in the database."

---

## ⚠️ Errors and Notices

| Situation | What the player sees |
|-----------|----------------------|
| Move rejected as stale (another tab or a missed event) | Piece snaps back; "move not accepted: stale ply"; board resyncs |
| Move rejected as flagged | Result banner: lost on time (or draw if the opponent can't mate) |
| Writer failover mid-game | "Game taken over by gs-a; 3,270 ms of outage credited back" |
| Socket down | Amber banner over the board; badge shows the attempt number |
| Joining someone else's game as a player | "Only the two players can join to play" with a link to watch |
| Gateway gave up routing (12 s) | "Move not accepted: writer unavailable"; pending dropped and the board resyncs |

"Every message names what happened in the player's terms. A chess player who loses on time deserves to know whether the server thought their move arrived late."

---

## ⚡ Performance

- **Renders per second**: the clock bars re-render ten times a second while the game is live; the board re-renders only when the position, selection or drag changes. The parsed position is memoized on the FEN.
- **Drag**: one state update per pointer move, rendering one floating glyph; no layout thrash, since everything is inside one SVG.
- **Bundle**: React, the router, Zustand and `chess.js` come to about 130 KB gzipped; the board and pages add little. Routes could be split per page if the admin view grows.
- **Network**: a move event is a few hundred bytes; a snapshot after reconnect carries only moves after my last ply.
- **Long games**: the move list re-renders per move; past several hundred moves I'd virtualize it.

---

## 🧪 Testing the Client

| Layer | What's tested |
|-------|---------------|
| Unit (Vitest) | Square ↔ coordinate mapping in both orientations, promotion, typed SAN/UCI parsing, clock interpolation, result text |
| Store (Vitest, socket mocked) | Join from last ply; pending move resent with the same id after reconnect and not again once confirmed; a version gap triggers a resync; old events ignored |
| Real browser (Playwright, WebKit) | Two contexts on two gateways; drag moves; a server-side socket drop with the reconnect banner; a typed move; mate; same seven moves on both screens and in the database |
| Smoke | Every page renders with seeded data, including a live game, a delayed spectator view, replay and the admin view after a failover |

---

## ❓ Follow-up Questions

**"Why not let the client validate and skip the server round trip?"** It does validate, for responsiveness. But the position that counts is the server's, because the client can be modified and can be out of date.

**"What if the user opens the same game in two tabs?"** Both tabs are players. A move from one appears in the other via events; if both move at once, the second is rejected as stale and that tab resyncs.

**"How does the spectator page know it's delayed?"** The snapshot carries the delay and an `asOf` time; the badge shows it. The data itself arrives late, so there's nothing for the client to enforce.

**"Mobile background tabs?"** Browsers throttle timers in background tabs, so the clock display may lag, then snap on the next event. The socket may be closed by the OS; the reconnect path handles it when the tab returns.

---

## ✅ Design Review Checklist (client's view)

1. **Source of truth; when is a move real?** The server's database. A move is real when the server's event or snapshot contains it; until then it's pending and drawn as such.
2. **Retry after a lost response.** The pending move is resent with the same id; the server answers `duplicate` if it already applied it. Actions like resign are safe to resend.
3. **Failure between steps.** If the socket drops after sending, the snapshot on reconnect settles it. If the server's writer dies, the gateway retries for me and I see a "game taken over" notice with the outage credited back.
4. **Ordering.** Events apply strictly by version; a gap means resync, never guessing. Spectator moves apply by ply.
5. **Access enforcement.** The client enforces nothing that matters: identity is the session cookie, spectators receive only delayed data, and a spectator page has no move controls, but the server would reject a move anyway.
6. **What breaks first.** For the client: very long games re-render the whole move list per event (fine to a few hundred moves, then virtualize it), and per-tab sockets for people with many tabs open. Server-side, the spectator fan-out of a viral game.

---

## 🔄 Execution Traces

### Success: a move

1. Alice drops the knight g1→f3. Local `chess.js` says legal; the store records pending `{m-17, ply 4, g1f3}` and sends it.
2. The board renders the move in the same frame, with the last-move highlight on g1 and f3.
3. About 20 ms later the ack arrives (`applied`, ply 5), then event v8 with her move id and both clocks; the store appends the move, clears pending, and snaps the clocks (Black's now running).
4. Bob's tab, on the other gateway, receives the same v8 and animates his opponent's move; Carol's spectator tab receives it 15 s later.

### Failure: socket drop with a move in flight

1. Bob drops e7→e6; pending `{m-31, ply 3}` is sent; his network drops before the ack.
2. Status → reconnecting; banner shown; the piece stays drawn as pending.
3. Meanwhile the server applied m-31, and Alice replied with Nf3 (v6).
4. Bob reconnects and sends `join {lastPly: 2}`. The snapshot has plies 3 and 4; ply 3's id is m-31, so pending clears without a resend, and Nf3 is appended. Had the snapshot stopped at ply 2, the client would have resent m-31 and got `applied` or `duplicate`.

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Optimism | Confirmed + one pending move | Wait for the ack; full local state | Instant feel, trivial rollback |
| Gaps | Versioned events, resync from last ply | Trust the stream | Pub/sub can drop messages |
| Clock display | Interpolate from receipt time | Device wall clock | Device clocks are often wrong |
| Flag | Server only | Client declares | The client can lie |
| Board | SVG + pointer events + keyboard | DOM DnD; canvas | Touch, accessibility, simplicity |
| Lobby updates | REST polling | Socket for everything | Slow-changing data; one less protocol |
| State | Zustand store for the live game | React context | Written from the socket handler outside React |
| Replay position | `?ply=` search param | Component state | Shareable and back-button friendly |

---

## 🚀 What I'd Build Next

- Premoves (a queued conditional move in the pending slot)
- Move-list virtualization for very long games, and move sounds
- Custom drawn piece sets and board themes
- An offline-tolerant spectator view that buffers the delayed stream
