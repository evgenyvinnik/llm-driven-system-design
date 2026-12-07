# Model Distribution — System Design Answer (Frontend Focus)

*Frontend engineer interview · 45 minutes · Users and bounds → Screens → Data flow → Live views → Visualizations → Controls → Deep dives → Traces*

> "The users of this console are release engineers pushing a 500 GB model to a thousand serving hosts. The question they ask it is never 'did the file copy'. It's 'is the fleet safely running the new version, and if not, where exactly is it stuck'. So the UI has to show two different progresses, bytes arriving and versions activating, and never let one be mistaken for the other. Everything else, the chunk grid, the topology, the rollout timeline, serves that distinction."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Users, bounds, requirements | ~5 min | Two progresses; the bound gives every number on screen meaning |
| Screens and navigation | ~4 min | Releases, distributions, rollouts, experiments, estimator, hosts, chaos |
| Data flow and state | ~6 min | Server views polled at 1 Hz; little client state |
| Visualizations | ~8 min | Chunk grid, topology, waves, bounds against measured |
| Controls and safety | ~6 min | Role gating, idempotent actions, no optimistic destruction |
| Deep dives | ~10 min | Polling vs streams; rendering the grid; distribution vs activation |
| Traces and wrap-up | ~5 min | One success, one failure |

---

## 🎯 Users, Bounds and Requirements (~5 min)

### Who uses it

| Persona | Goal | Can act? |
|---------|------|----------|
| Release engineer (alice) | Create, distribute, roll out, roll back, run experiments, inject chaos | Yes |
| Viewer (bob) | Watch a release, investigate an incident | No: every control disabled, and the server refuses anyway |
| Admin | Everything, plus the forged-manifest test | Yes |

### The numbers the UI must put in context

> "A progress bar that says 63% means nothing unless I know how fast this could possibly go. So I show the lower bound next to every measured time."

| Bound | 500 GB, 1,000 hosts, 10 Gbit/s | Local fleet: 64 MiB, 16 hosts, 4 MiB/s |
|-------|--------------------------------|----------------------------------------|
| Every host from the origin | 4.6 days | 256 s |
| One copy through the origin | 400 s | 16 s |
| Peer-assisted lower bound | ≈ 400 s | 16 s |

### Functional requirements (UI)

1. Create a release and inspect its signed manifest, with the same signature verdict a host would reach.
2. Start a distribution with a strategy and seeding policy, and watch chunks spread across hosts live.
3. See rack link usage, per-host throughput and caps, and change a cap live.
4. Start a rollout, promote the canary, pause, resume, roll back; see waves, per-host health and halts.
5. Run strategy and seeding experiments and compare results against bounds.
6. Inject faults (kill, corrupt, slow, tracker restart, origin outage) and see the system react.

### Non-functional requirements

| Requirement | Target |
|-------------|--------|
| Freshness of live views | ≤ 2 s |
| Grid render | 16 × 128 locally; must degrade gracefully to 1,000 × 7,451 |
| Honesty under failure | A stale view says it's stale; a refused action says why |
| Screenshot and test friendliness | Pages settle to network-idle; every page has a `<main>` |

### Capacity of the console itself

| Quantity | Local | Production |
|----------|-------|------------|
| Live view per poll | ~6 KB (16 hosts, 16-byte bitmaps) | ~930 KB full, so aggregate to ~20 KB per rack summary |
| Polls per viewer | 1/s on a live page | 1/s; 50 viewers during an incident = 50 requests/s, all Valkey reads |
| Grid cells | 2,048 | 7.4 M, so canvas with one pixel per chunk group and per-rack rows |
| Rollout hosts | 16 | 1,000, so virtualized table and per-wave aggregates |

> "None of these touch the tracker. The API reads a snapshot the tracker already wrote, so 50 people watching an incident cost the data plane nothing."

---

## 🧭 Screens and Navigation (~4 min)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ▦ Model Distribution  Dashboard Releases Distributions Rollouts Experiments  │
│                       Estimator Hosts Chaos                 Alice · engineer │
├──────────────────────────────────────────────────────────────────────────────┤
│ [Fleet 15/16 live] [Serving v2 on 15] [Releases 5] [Experiments 2] [Caught 6]│
│ ┌ Latest rollout v3 · rolled back ─────────────────────────────────────────┐ │
│ │ [Wave 0 canary: h01 rolled back] [Wave 1: h05 h09 h13] [Wave 2 …]        │ │
│ └──────────────────────────────────────────────────────────────────────────┘ │
│ ┌ Latest distribution v4 · running ───────────────────┐ ┌ Recent events ───┐ │
│ │ progress 41% · elapsed 52 s · origin 0.6 copies     │ │ host lost h12    │ │
│ │ ▦▦▦▦▦▦░░░░░░ h01 r1   (hosts × chunks grid)         │ │ peer penalized   │ │
│ │ ▦▦▦▦▦░░░░░░░ h02 r1                                 │ │ download resumed │ │
│ │ [rack topology]           [bounds vs measured]      │ │ …                │ │
│ └─────────────────────────────────────────────────────┘ └──────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
```

| Route | Purpose |
|-------|---------|
| `/dashboard` | Fleet, what's serving, latest rollout, latest distribution live, events |
| `/releases`, `/releases/$version` | Create and sign; manifest with signature check, chunk hashes, host states |
| `/distributions`, `/distributions/$id` | History; live grid, topology, per-host table, bounds, events |
| `/rollouts`, `/rollouts/$id` | Start a canary; waves, controls, per-host health, timeline |
| `/experiments` | Run comparisons; result tables and bars |
| `/estimator` | Bounds for any parameters; measured runs against their bounds |
| `/hosts` | Caps, serving load, versions on disk, processes |
| `/chaos` | Fault injection and the faults-and-recoveries log |

> "Distribution and rollout are separate top-level sections on purpose. A person who just watched every row of the grid turn teal should have to go somewhere else, deliberately, to make the fleet serve it."

---

## 🔄 Data Flow and State (~6 min)

```
┌──────────┐ 1 Hz poll  ┌──────────┐  read   ┌────────┐  publish 1 Hz  ┌──────────┐
│ Page     │──────────▶ │ API      │───────▶ │ Valkey │◀────────────── │ Tracker  │
│ (React)  │◀────────── │ (×2)     │         └────────┘                └──────────┘
│          │   JSON     │          │  read   ┌────────────┐  writes   ┌────────────┐
│          │            │          │───────▶ │ PostgreSQL │◀───────── │ Controller │
└──────────┘            └──────────┘         └────────────┘           └────────────┘
```

- **Server state stays on the server.** The tracker publishes a complete live view per distribution to Valkey once a second: per host, a base64 chunk bitmap, counts, rates, cap, strikes; per rack, link usage against its cap. Pages poll the API for it. There is no client-side cache to reconcile.
- **Client state is tiny.** Zustand holds the signed-in user. Everything else is local component state: form fields, the selected experiment payload size, the estimator inputs.
- **A polling hook per view.** `usePolling(fetcher, intervalMs)` keeps the latest response and error, refetches on an interval, and stops on unmount. Live views use 1 s; lists 2–3 s; static data (the release list in a form) once.
- **Staleness is data.** The live response carries `stale` and `staleMs`. When the tracker restarts, the grid keeps its last view and an amber chip says "tracker view is stale (restarting?)". Nothing flashes empty.
- **Decoding happens in the browser.** Bitmaps arrive as base64; a 30-line helper decodes them to booleans and counts holders per chunk for the rarity row. That keeps the payload at 16 bytes per host locally (932 bytes at production chunk counts) instead of an array of chunk ids.

### API calls the UI makes

```
GET  /api/v1/overview                    → fleet, serving versions, latest ids, counts
GET  /api/v1/distributions/:id/live      → live view (or the frozen final view)
GET  /api/v1/rollouts/:id                → rollout + per-host records
GET  /api/v1/events?distributionId=…     → timeline
GET  /api/v1/estimator?…                 → bounds (computed server-side, one formula)
POST /api/v1/rollouts/:id/promote        → { expectedWave }
POST /api/v1/hosts/:id/cap               → { mibps }
```

> "The estimator calls the server even though the formula is five lines, because the bounds code is unit-tested once in the backend and the experiment summaries use the same code. Two copies of a formula drift."

---

## 🖼️ Visualizations (~8 min)

### The chunk grid

Rows are hosts, columns are chunks; a cell fills teal when that host has verified that chunk. Above the grid, a rarity row shades each chunk by how many hosts hold it, so you can watch rarest-first copy the pale chunks first. A lost host's row is hatched rose; a banned peer's cells turn amber; a host that rejected the manifest stays empty with a rose chip. Labels are text, not color alone.

### Rack topology

The origin at the top, the core below it, racks as boxes with their hosts. Each rack has a down and an up link drawn with thickness and color proportional to usage over the rack link cap; host tiles show progress bars. This is where you see rack-aware selection working: during a good run the rack links carry about one copy each while the in-rack traffic does the rest.

### Bounds against measured

Three bars per distribution: the peer lower bound, elapsed (or final) time, and the origin-only time. A finished run that sits at 1.3× its bound reads very differently from one at 6×, and the origin-only bar keeps the 16× win visible.

### Rollout waves

Columns per wave, the canary first; each host chip shows `pending`, `activating`, `healthy`, `failed`, `rolling back`, `rolled back`. The current wave is outlined. A halted rollout shows a rose banner with the reason and what the system did ("Every host that switched was sent back to its previous version, which was still staged on its disk").

### Hosts and serving

Per host: process state and memory, versions on disk with their states, the distribution cap with an inline setter, and a 30-second sparkline of the NIC: serving demand (dashed), served (teal), distribution upload (amber). Raise a cap to the NIC and you watch served traffic dip under demand.

### Experiments

A table per experiment (time until every host is done, mean host, slowest host with the straggler marked, origin copies, cross-rack bytes, bound, measured over bound) plus horizontal bars per metric with the bound drawn as a tick.

---

## 🛡️ Controls and Safety (~6 min)

| Concern | Approach |
|---------|----------|
| Viewers | Every action button is disabled with a one-line note; the server's 403 is the real gate |
| Promote | Sends the wave the person saw; a double click or a stale tab can't skip a wave |
| Roll back | A rose-outlined button, enabled only for a live rollout; the result shows in the waves, not as an optimistic flip |
| Start rollout | The form lists versions and marks the deliberately unhealthy demo build |
| Chaos | Grouped by blast radius: fleet faults (tracker, origin) on top, per-host faults in a table; every result is echoed and logged |
| Errors | The API's error code and message surface inline ("distribution … is still running", "Your role can view but not act") |

> "Nothing destructive is optimistic. If I flip a host to 'rolled back' in the UI before the controller does it, and the controller's tick was racing my click, the screen lies. The controller writes with a compare-and-set, the page polls once a second, and the truth shows up within a second."

---

## 🚥 The State Machines the UI Renders (~2 min)

> "Three state machines show up on screen, and each gets its own vocabulary so they can't blur together."

| Machine | States | Where it appears | Visual treatment |
|---------|--------|------------------|------------------|
| Distribution | running → completed, or failed / cancelled | Distribution pages, dashboard | Sky while running, teal completed, rose failed with the reason ("manifest rejected by all 16 live hosts before any fetch") |
| A host's copy of a version | downloading → verified → staged → active; rejected | Grid rows, host table, release page counts | Sky, indigo, violet, teal; rose for rejected |
| Rollout | running → awaiting promotion → … → completed, or halted → rolling back → rolled back | Rollout pages, dashboard | Amber when it needs a person, rose halted, orange rolling back |
| A host in a rollout | pending → activating → healthy, or failed → rolling back → rolled back; skipped | Wave chips, rollout host table | Same palette as the rollout, per host |

### Empty, stale and error states

| Situation | What the page shows |
|-----------|---------------------|
| No distribution yet | "No distribution yet. Create a release and distribute it." |
| Tracker restarting | Last view kept, amber "tracker view is stale" chip |
| Distribution just started | "Waiting for the tracker's first view of this distribution…" |
| A host is lost | Its grid row hatched, its chip "lost", the live-hosts tile turns amber |
| An action is refused | The server's message inline, e.g. "rollout is on wave 2, not 0" |
| A rollout is blocked | An amber chip with the reason: waiting for verification, or the unavailable budget is used |

---

## 🧱 Component Architecture (~3 min)

```
┌──────────────────────────── Root (auth check, redirects in an effect) ─────────────────────────────┐
│ AppShell: sticky nav, user + role, sign out                                                          │
│ ┌──────────────── DistributionPage ────────────────┐  ┌──────────────── RolloutPage ───────────────┐ │
│ │ usePolling(live, 1 s)                            │  │ usePolling(rollout, 1 s)                   │ │
│ │ ┌ LivePanels ───────────────────────────────────┐│  │ StatTiles · halted banner                  │ │
│ │ │ StatTiles (progress, elapsed, origin copies…) ││  │ WaveTimeline (waves × host chips)          │ │
│ │ │ ChunkGrid (SVG, memoized bitmap decode)       ││  │ RolloutControls (promote/pause/rollback)   │ │
│ │ │ TopologyView (origin, core, racks, links)     ││  │ RolloutHostTable (from, now, health)       │ │
│ │ │ BoundsBar (fetches bounds once per run)       ││  │ EventList (timeline)                       │ │
│ │ │ HostProgressTable                             ││  └────────────────────────────────────────────┘ │
│ │ └───────────────────────────────────────────────┘│                                                 │
│ │ EventList                                        │   shared: Chip, Panel, StatTile, EventList,     │
│ └──────────────────────────────────────────────────┘   icons/ barrel, forms/ (release, distribute,   │
│                                                         rollout)                                     │
└──────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **`LivePanels` is reused** by the dashboard and the distribution page, so the dashboard's "latest distribution" and the detail page can't disagree.
- **Components stay small**: each visualization is one file under ~120 lines, with formatting in a `format` module and bitmap decoding in a `bitmap` module that has its own unit tests.
- **Forms own their submit and navigate on success**: creating a release lands on its manifest; starting a distribution lands on its live page; starting a rollout lands on its waves. The next thing to look at is where you end up.
- **Routing is file-based** (TanStack Router): `releases.index` and `releases.$version` are siblings, not parent and child, so neither needs an outlet.

---

## ⚡ Performance and Accessibility (~2 min)

| Concern | Approach |
|---------|----------|
| Poll cost | One request per view per second; lists every 2–3 s; static data once |
| Re-render cost | Bitmap decode memoized per response; the grid re-renders only when the response changes |
| Long pages in screenshots | The document scrolls and the nav is sticky, so full-page captures include everything |
| Color | Status chips pair color with text; rose instead of red for failures; lost hosts are hatched, not just tinted |
| Numbers | Tabular figures for rates and times so columns don't jitter while they update |
| Keyboard | Native buttons and form controls throughout; no custom widgets that trap focus |
| Motion | No animation on live updates: bars and cells change in place, so the eye catches real changes, not transitions |

---

## 🧪 How I'd Test It (~1 min)

- Unit tests for the bitmap decoder (bit order must match the backend's, or the grid lies) and the formatters.
- Smoke tests generated from the screenshot configuration: every page renders a known element while signed in.
- A scripted demo puts the fleet in an interesting state (a distribution in progress, completed experiments, a caught corrupt chunk, a halted rollout), so screenshots and manual reviews always see real data.
- The backend's live e2e covers the behaviour the pages display, so the UI tests don't need to re-prove it.

---

## ❓ Follow-ups

**"Why not show an ETA?"**
> "I show the bound instead, because an ETA from the current rate is wrong exactly when you care: early on (the swarm is still seeding) and when a straggler holds the tail. 'Elapsed 22 s against a 16 s bound' tells you whether the run is healthy without pretending to predict."

**"How would this work for 50 fleets?"**
> "A fleet picker in the nav and every route scoped under it. The live views are already per distribution; the overview call becomes per fleet. Permissions would become per fleet too, which the server enforces; the UI just hides what you can't act on."

**"What does a viewer see during an incident?"**
> "Everything an engineer sees, live, with controls disabled. Incident channels are full of people who should watch and not touch, and a link to the rollout page should just work for them."

---

## 🔧 Deep Dives (~10 min)

### Deep dive 1: Polling the live view, not streaming it

**Decision.** Pages poll a complete live view once a second instead of opening SSE or a WebSocket.

**Why it works here.** The tracker already computes a complete view once a second for its own purposes and stores it in Valkey; serving it is a key read. A complete snapshot is idempotent: a missed poll costs nothing, a page opened mid-run is instantly right, and either API instance can answer because nothing is held in memory. At 16 hosts the response is a few kilobytes. Pages also settle to network-idle between polls, which the screenshot harness and smoke tests rely on.

**Why a stream fails here.** A stream of deltas (chunk 37 arrived at h05) needs a snapshot plus ordered deltas plus resume tokens to survive a reconnect, a load balancer switch or a tracker restart; the tracker restart is exactly when you most need the view to be right. A held-open connection per viewer also pins viewers to one API instance and keeps pages from ever going idle. The chunk events arrive at hundreds per second, far faster than a person can read; the UI would batch them into snapshots anyway.

**What I give up.** Up to a second of latency, and redundant bytes: most of each snapshot didn't change. At 1,000 hosts × 7,451 chunks the bitmaps alone are about 930 KB per poll, so production would poll an aggregated view (per-rack progress and a downsampled grid) and fetch one host's full bitmap on demand.

### Deep dive 2: Rendering the hosts × chunks grid

**Decision.** One SVG with a rect per cell, sized to fit about a thousand pixels, plus a rarity row; for large fleets, aggregate.

**Why it works here.** 16 × 128 is 2,048 rects. React re-renders them once a second in a few milliseconds, the SVG scales cleanly in screenshots, cells can carry titles, and the whole thing is one component under 70 lines. Memoizing the decoded bitmaps per response keeps re-renders cheap.

**Why it fails at production scale, and the fallback.** 1,000 × 7,451 is 7.4 million cells: no DOM survives that, and no screen can show it (each cell would be a fraction of a pixel). I'd switch to a canvas with one pixel per chunk group (each pixel covers ⌈7,451 / width⌉ chunks, shaded by the fraction held), group rows by rack with one row per rack by default and expand a rack on click, and virtualize the host rows with `@tanstack/react-virtual`. The question the grid answers, "where are the holes?", survives aggregation; per-chunk detail moves to a host drawer.

**What I give up.** Canvas loses accessibility and hover targets for free; I'd keep a text table of per-host progress next to it (already there), so the information is available without the picture.

### Deep dive 3: Making "arrived" and "deployed" impossible to confuse

**Decision.** Distribution and activation get separate pages, separate vocabularies and separate states, and a version's per-host state (`downloading → verified → staged → active`) shows everywhere a version appears.

**Why it works.** The trap in this problem is treating a full grid as a deployment. In the UI, a completed distribution says "verified on 16 hosts", never "deployed". The release page shows host counts per state. The rollout page is where hosts become active, wave by wave, with health beside each. A rollout started before distribution finishes shows the canary as pending with "waiting for h01 to verify and stage", which teaches the gate rather than hiding it.

**Why a single progress bar fails.** "v3: 100%" would hide that v3 is verified everywhere but active on one host, which failed its health checks and was rolled back. A combined view also tempts the obvious button, "deploy when done", which is precisely the unsafe behaviour the backend refuses to implement.

**What I give up.** Two places to look and more vocabulary. The dashboard bridges it by showing the latest rollout's waves above the latest distribution's grid, so the two progresses sit together without being merged.

---

## 📜 Execution Traces (~3 min)

### Successful trace: alice ships v2

1. On `/releases` alice creates v2; the form shows "Building and signing…" and lands on `/releases/v2`, where a teal box says the signature verifies against the pinned key.
2. She picks rarest-first and clicks Distribute; the page navigates to `/distributions/<id>`.
3. Each second the grid fills: first a scatter of single cells (one host per chunk, from the origin), then whole rack blocks as rack-mates trade. The rack links show about one copy each; the bounds panel shows elapsed creeping toward the 16 s bound.
4. The status flips to completed; the summary shows 20 s against 16 s and 1.00 origin copies. The release page now says "verified 16".
5. On `/rollouts` she starts a canary; wave 0 shows h01 activating, then healthy; the Promote button enables. She promotes; waves 1–3 turn teal, the "unavailable at once" tile never exceeds 2 of 2.

### Failed trace: v3 halts

1. v3 distributes; every hash verifies, so the grid looks perfect.
2. Alice starts the rollout early; the canary chip reads pending and the banner says it's waiting for h01 to verify and stage.
3. h01 activates; its health cell turns rose at 35% errors; two probes later the rollout chip reads halted, then rolling back.
4. A rose banner explains the halt and the automatic rollback; h01's chip reads rolled back, and "serving now" shows v2 again about two seconds later.
5. Bob, a viewer, opens the same page from a link in chat: he sees all of it, and every control is disabled with a note.

---

## ✅ Design Review Checklist

| Question | Answer from the UI's side |
|----------|---------------------------|
| Source of truth; when is a write successful? | The server. A rollout action is successful when the next poll shows it; nothing is optimistic |
| Retry after a lost response? | Starts carry Idempotency-Keys or hit one-active indexes; promote carries the expected wave |
| Failure between two steps? | Views are complete snapshots; a reload or a tracker restart shows the last good view, marked stale |
| Ordering? | None needed client-side; each poll replaces the view |
| Access with caches? | Live views are read through authenticated routes; controls disabled for viewers, enforced by 403s |
| What breaks first? | The full grid payload and DOM at production size; aggregate per rack and render to canvas |

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Live updates | 1 Hz polling of complete views | SSE / WebSocket deltas | Idempotent, survives tracker restarts, pages go idle |
| Grid | SVG rects (canvas + aggregation at scale) | One DOM node per cell at any size | 2,048 cells is cheap; 7.4 M is not |
| Client state | Zustand for auth only | Global store of server data | No cache to reconcile |
| Bounds | Server-computed | Duplicate the formula client-side | One tested implementation |
| Destructive actions | Confirmed by the next poll | Optimistic updates | The screen must never lie during a rollback |
| Information architecture | Distribution and activation separate | One progress bar | Arriving is not deploying |

---

## 📝 Wrap-up

> "The console's job is to keep two truths in front of a release engineer: how far the bytes have spread compared with the physics, and how far the fleet has actually switched compared with its health. Polling complete server views keeps it honest under failure, the grid and topology make the strategy's behaviour visible, and nothing on the screen ever claims a deployment the controller hasn't made."
