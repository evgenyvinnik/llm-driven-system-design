# Model Distribution — System Design Answer (Full-Stack Focus)

*Full-stack interview · 45 minutes · Bounds → Requirements → Architecture → Integrity → Distribution → Activation → Console → Deep dives → Traces → Scale*

> "I'll start with arithmetic because it decides the design. A 500 GB model, 1,000 hosts, a 10 Gbit/s origin link: if every host downloads from the origin, that's 4.6 days. One copy through that link is 400 seconds. Peer-to-peer exchange can get close to 400. So the backend's job is to approach that bound without trusting anything in the middle, and the frontend's job is to show how close we are. Then there's the part that matters most: the file arriving on every host isn't a deployment. Activation is its own rollout, with a canary, health checks and a rollback that doesn't wait for a download."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Bounds and requirements | ~5 min | 4.6 days vs 400 s; two progresses |
| Architecture and data | ~6 min | Data plane, coordination plane, control plane |
| Integrity and distribution | ~9 min | Signed manifest; rack-aware rarest-first; resume |
| Activation | ~5 min | verified → staged → active; waves; halt; rollback |
| Console | ~5 min | Polled live views, chunk grid, waves, bounds |
| Deep dives | ~9 min | Rarest-first vs tree; soft tracker; separate activation |
| Traces, checklist, scale | ~6 min | One success, one failure; what breaks first |

---

## 📐 Bounds First (~2 min)

| Bound | Formula | 500 GB, 1,000 hosts, 10 Gbit/s | Local: 64 MiB, 16 hosts, 4 MiB/s |
|-------|---------|--------------------------------|----------------------------------|
| Every host from the origin | N·F / Bo | 4.6 days | 256 s |
| One copy through the origin | F / Bo | 400 s | 16 s |
| Each host receives F | F / Bd | 400 s | 16 s |
| Total upload capacity | N·F / (Bo + N·Bu) | 399.6 s | 15.1 s |
| **Peer-assisted bound** | max of the above (and F / rack link) | **400 s** | **16 s** |
| Pipeline depth | ≈ log2(N) × chunk / Bd | +0.5 s | +0.6 s |

> "If I cap distribution at half a host's NIC to protect serving traffic, F/Bd doubles to 800 seconds. That cap is the real dial between release speed and serving latency, so I make it per host and adjustable live."

### Capacity at production scale

| Quantity | Value | Consequence |
|----------|-------|-------------|
| Chunks | 500 GB / 64 MiB = 7,451 | A 932-byte bitmap per host per version |
| Heartbeats | 1,000 hosts × 1 Hz | Complete bitmaps, about 1 MB/s into the tracker |
| Have-messages | 7.45 M per release | ~12,000/s at peak, batched to ~1,000 requests/s |
| Rack uplinks | 25 racks, 100 Gbit/s each | F / C = 40 s: fine if each rack pulls about one copy |
| Disk per host | current + previous + incoming | 1.5 TB of slots |

### How the local fleet is scaled

Everything shrinks together so the ratios survive: origin link equal to one host's NIC of distribution, a cap of half the NIC, oversubscribed rack links. A 64 MiB file at 4 MiB/s gives a 16 s bound and a 256 s origin-only time, so runs take 20–60 s and the 16× gap is visible. Chunks are 512 KiB, so the pipeline term is a bigger share locally (1/128 of the file per hop) than in production (1/7,451). Disk stays under 4 GiB: at most three 64 MiB versions on each of 16 hosts.

---

## 🎯 Requirements (~3 min)

### Functional

1. Create a release: a signed manifest with every chunk's hash.
2. Distribute it with peer exchange; resume after crashes; survive dead hosts and corrupt chunks; respect racks and per-host caps.
3. Activate with a rollout: canary, waves, health checks, max unavailable, automatic halt, rollback from disk.
4. A console: releases with their manifests, live chunk spread, topology, hosts and caps, rollouts, experiments, an estimator and a chaos panel. Release engineers act; viewers watch.

### Non-functional

| Requirement | Target |
|-------------|--------|
| Distribution time | ≤ 1.5× the bound |
| Origin egress | ≤ 1.2 copies |
| Integrity | Nothing corrupt is ever activated |
| Rollback | Seconds, no download |
| Console freshness | ≤ 2 s, honest when stale |

---

## 🏗️ Architecture (~3 min)

```
┌──────────┐  REST, 1 Hz polls   ┌──────────────┐    intent      ┌────────────┐
│ Console  │ ──────────────────▶ │ API (×2)     │ ─────────────▶ │ PostgreSQL │
│ (React)  │ ◀────────────────── │ stateless    │ ◀── reads ──── │            │
└──────────┘                     └──┬────────┬──┘                └─────▲──────┘
                                    │ build  │ live views              │ distributions,
                         ┌──────────▼───┐  ┌─▼───────┐  publish 1 Hz   │ strikes, transfers
                         │ Release svc  │  │ Valkey  │◀──────────┐     │
                         │ = origin     │  │ + rack  │           │     │
                         │ (one uplink) │  │ buckets │     ┌─────┴─────┴─┐
                         └──────┬───────┘  └────▲────┘     │  Tracker    │ soft state
                                │ rare chunks    │ GCRA     │  (assign)   │
                  ┌─────────────▼────────────────┴───┐     └──────▲──────┘
                  │ racks of hosts exchanging chunks │◀───────────┘ heartbeat, have,
                  │ (mostly inside a rack)           │              assign, report
                  └─────────────▲────────────────────┘
                                │ probe, stage, activate, roll back
                         ┌──────┴──────────────┐
                         │ Rollout controller   │ leader lock
                         └─────────────────────┘
```

> "Bytes go origin → hosts → hosts and never through the API, tracker or database. The tracker coordinates, the controller activates, the API records intent. The console reads snapshots the tracker already published, so watching costs the data plane nothing."

---

## 💾 Data Model (~3 min)

| Table | Key columns | Notes |
|-------|-------------|-------|
| releases | version (unique), manifest, signature, key id, root hash | Version is the idempotency key |
| distributions | release, strategy, seeding, status, params, idempotency key, summary | One running at a time (partial unique index) |
| host_versions | (host, version) → state, chunks held | As each host last reported |
| transfers | host transfer id, host, chunk, source, racks, outcome | The per-chunk record |
| peer_strikes | (distribution, source, reporter, chunk) | Bans survive a tracker restart |
| rollouts / rollout_hosts | status, wave, policy, max unavailable seen; per host status, from version, health streaks | One active rollout |
| events | kind, refs, detail | Every timeline in the console |

> "Two facts live on hosts, not here: which chunks a host has (its persisted bitmap) and which version it serves (its state file). The database holds intent and history."

---

## 🔌 API Design (~2 min)

```
People (session cookie; viewers get 403 on every write)
POST /api/v1/releases                 → build + sign; same version again is a no-op
GET  /api/v1/releases/:version        → envelope, re-verified against the pinned key
POST /api/v1/distributions            → { version, strategy, seeding } + Idempotency-Key
GET  /api/v1/distributions/:id/live   → hosts × chunks, rates, rack links
POST /api/v1/rollouts                 → { version, maxUnavailable, bakeSeconds } (canary first)
POST /api/v1/rollouts/:id/promote     → { expectedWave }
POST /api/v1/rollouts/:id/pause | resume | rollback
POST /api/v1/experiments              → strategy or seeding comparison
GET  /api/v1/estimator?…              → bounds for any parameters

Tracker (fleet token): heartbeat · have (409 RESYNC if unknown) · assign · report · manifest
Host    (fleet token): chunks · stage · activate · health
```

> "Every write a person can repeat is idempotent: the release by version, the distribution by key, the rollout by a one-active index, the promote by the wave they saw."

---

## 🔐 Integrity (~3 min)

1. The release service signs the canonical manifest JSON with Ed25519. Hosts hold the public key from provisioning, never from the tracker.
2. Before fetching anything, a host verifies the signature, the chunk list and the root hash. A forged manifest is refused before a single byte moves: in my e2e, all 16 hosts refused a tampered envelope served by the real tracker, and the origin sent zero bytes.
3. Every chunk is hashed in memory on arrival. A mismatch is reported with the source, which is avoided for that chunk; three distinct strikes ban it, and a banned peer scrubs its own copy.
4. On completion, a host re-hashes its whole copy (a scrub) before reporting verified. Staging re-hashes again before activation.

---

## 🚚 Distribution (~6 min)

### The tracker and two strategies

Hosts heartbeat every second with complete bitmaps, send batched have-messages per chunk, and ask "I have k free slots; what next?". One interface, selectable per distribution:

- **Rack-aware rarest-first**: chunks split into local (a rack-mate has it) and remote; each sorted rarest first; at most one remote pull per request while local work exists; no duplicate pulls into a rack; least-loaded source.
- **Rack-aware tree**: one leader per rack, the origin feeds one leader, leaders form a k-ary tree, members form a k-ary tree under their leader; fetch in order from the parent.

Seeding: **broad** lets the origin serve only chunks nobody holds, one copy in flight each (1.00 copies measured); **few-fast** feeds two seeds until complete (1.13–1.17 copies; completion times flipped between runs, so they're noise at this scale).

> "The rarity row in the console is the same availability count the tracker sorts by, so you can literally watch the pale chunks get copied first."

### Topology and caps

Each host has download and upload reservation buckets at its distribution cap, adjustable live; a cross-rack transfer also reserves on both rack links, a bucket shared through Valkey. Measured on my fleet: cross-rack peer bytes exactly three copies for four racks, origin one copy, everything else in-rack.

### Resume

A chunk is committed when its bit is persisted: hash → temp file → rename → bit → bitmap. After a crash a host loads its bitmap and fetches only the rest; in the e2e a host killed with 51 verified chunks re-fetched none of them.

### Failures

| Failure | Behaviour |
|---------|-----------|
| Host never returns | Lost after 4 s; distribution completes without it; it catches up later |
| Tracker restart | Hosts keep in-flight fetches and queue reports; the new tracker rebuilds from heartbeats in about a second |
| Straggler | Rarest-first routes around it; a tree's subtree waits |
| Partial origin outage | Origin fetches retried later; peers keep serving what the fleet has |

---

## 🚦 Activation (~5 min)

Each host's copy moves `downloading → verified → staged → active`. Staged means re-hashed from disk and ready for an atomic switch; only staged activates, and the host enforces it. The old active version returns to staged, so rollback is a pointer switch. Three disk slots: current, previous, incoming.

| State | What the host has done | Who moves it on |
|-------|------------------------|-----------------|
| downloading | Fetching; every chunk hash-checked on arrival | The host, when the last chunk commits |
| verified | All chunks present; completion scrub passed | The controller asks it to stage |
| staged | Full re-hash from disk passed; switch prepared | The controller activates it, inside the budget |
| active | Pointer switched; serving after a short restart | Another activation sends it back to staged |
| rejected | Manifest signature failed; nothing fetched | Nobody: a new, valid distribution is needed |

The controller loop, every half second: probe every host's health → fold into per-host streaks → pure decision → stage, activate or roll back → write with a compare-and-set.

- Waves: one canary (needs a person to promote), then 25%, 50%, 100%, round-robin across racks, with a bake time.
- At most `maxUnavailable` hosts unavailable at once, counting lost, restarting, unhealthy and mid-activation hosts.
- Two consecutive unhealthy probes halt; with auto-rollback each switched host returns to its own previous version.
- A rollout can start before distribution finishes; the canary waits until its copy is verified.

---

## 🧪 Experiments and the Estimator (~2 min)

> "The brief asks me to compare strategies and seeding, so the system runs its own experiments: trials one after another on the real fleet, each starting cold."

Each trial purges the experiment payload from every host, applies its straggler if any, distributes with its strategy, and records the summary. Progress lives in the experiment row, so a restarted controller resumes at the next trial. Measured on my fleet, 16 MiB, 16 hosts:

| Trial | All hosts done | Mean host | Origin egress |
|-------|----------------|-----------|---------------|
| Rarest-first | 6.7 s | 5.9 s | 1.00 copies |
| Tree fan-out | 17.9 s | 16.6 s | 1.00 copies |
| Rarest-first, h05 slowed | 33.9 s (h05 itself) | 8.6 s | 1.00 copies |
| Tree, h05 slowed | 98.1 s | 51.6 s | 1.00 copies |
| Origin only | 64.6 s (bound 64 s) | 64.1 s | 16.00 copies |
| Seed 2 hosts fast | 9.7 s | 8.1 s | 1.13 copies |
| Spread broadly | 12.3 s | 11.8 s | 1.00 copies |

On a second, busier run every time rose (rarest-first 14.0 s, tree 20.2 s) and the seeding order flipped (13.2 s vs 11.9 s); the egress numbers didn't move.

The estimator computes the bounds for any parameters on the server (one tested formula) and plots every finished run against its own bound.

---

## 🖥️ The Console (~5 min)

```
┌ Distribution v4 · running ── rarest-first · broad ─────────────────────────────┐
│ [41%  6/16 complete] [elapsed 52 s] [origin 0.62 copies] [same 310 MiB] [caught 2]│
│ holders ▓▓▒▒░▓▓▒░░▓▓▒▒░▓▓▒▒░▓▓▒░░▓▓▒▒░                                          │
│ h01 r1  ████████████░░████░░█████░░                                             │
│ h12 r3  ╱╱╱╱╱╱╱╱ lost ╱╱╱╱╱╱╱╱╱╱╱╱╱                                            │
│ [origin ─ core ─ racks with ↓/↑ link usage]   [bound 16 s | elapsed | origin-only]│
└─────────────────────────────────────────────────────────────────────────────────┘
```

- **Live views are polled once a second**: the tracker writes a complete snapshot per distribution to Valkey; the API serves it. A tracker restart shows as "view is stale", never as an empty grid.
- **Chunk grid**: hosts × chunks in one SVG, with a rarity row; lost rows hatched; banned peers amber.
- **Topology**: link thickness and color by usage over the rack cap.
- **Bounds against measured** on every distribution and experiment.
- **Rollout page**: waves as columns of host chips, controls (promote with the expected wave, pause, resume, roll back), per-host health, a timeline. Nothing destructive is optimistic.
- **Viewers** see everything with controls disabled; the server returns 403 regardless.

---

## 🔧 Deep Dives (~9 min)

### Deep dive 1: Rarest-first over a tree

**Decision.** Rack-aware rarest-first is the default; the tree stays as a measured alternative.

**Why it works.** The bound is only reachable if every host uploads. Rarest-first gives different hosts different chunks first, so everyone has something to share, and it picks sources by load, so no host is anyone's only path.

**Why the tree fails.** An interior node splits its upload among its children, so the tree runs near k × F/Bu, and leaves (half the fleet) upload nothing. A slow interior node stalls its subtree. On my fleet with 16 MiB: rarest-first 6.7 s, tree 17.9 s, both at one origin copy; with a rack leader cut to 0.5 MiB/s, mean host time 8.6 s versus 51.6 s.

**What I give up.** Predictability (the tree says exactly when each host finishes), and tracker CPU: rarest-first sorts availability per request, which is the first scaling limit.

### Deep dive 2: A disposable tracker

**Decision.** The tracker's chunk view is soft state rebuilt from heartbeats carrying complete bitmaps.

**Why it works.** Hosts already persist a bitmap committed after each verified chunk. A heartbeat carries all of it, under 1 KB per version at production chunk counts, so a new tracker is complete in one heartbeat interval. I SIGKILLed it mid-run: rebuilt in 1.06 s and the run completed.

**Why persisting every have fails.** About 12,000 writes a second at production peak for data that's already durable on the hosts, with the database on the critical path of chunk assignment.

**What I give up.** A heartbeat's worth of worse assignments after a restart, and a best-effort transfer log, which is why origin egress is counted at the origin, not from transfer rows.

### Deep dive 3: Activation separate from distribution, on both tiers

**Decision.** Backend: activation is its own controller with a gate on every host and the previous version kept staged. Frontend: distribution and activation are separate pages with separate vocabularies, and per-host version states appear everywhere.

**Why it works.** Bad bytes are caught by hashes; bad behaviour is caught only by serving. So expose one canary first, halt on health, roll back by pointer switch. In my run the unhealthy v3 canary was back on v2 about two seconds after the halt (1.6–2.0 s across runs); no other host ran v3. In the UI a fully teal grid reads "verified on 16", never "deployed".

**Why "activate on arrival" fails.** A regressed model would reach the whole fleet within minutes with no canary, and rollback would be another full distribution. A single "100%" bar in the UI invites exactly that button.

**What I give up.** A third disk slot per host, a slower end-to-end release, and two places in the console to look, bridged by the dashboard showing the latest rollout above the latest distribution.

---

## 📜 Execution Traces (~3 min)

### Successful trace: v2

1. Alice creates v2 on the releases page; the origin builds and signs it; the page shows the signature verifying.
2. She distributes with rarest-first; the page navigates to the live view. Hosts verify the manifest, pull rare chunks from the origin one copy at a time, then trade within racks. The grid fills rack by rack.
3. Every live host verifies and scrubs; the summary freezes at about 20 s against a 16 s bound, one origin copy.
4. She starts a rollout; the canary activates and passes three probes; she promotes; three more waves go with at most two hosts unavailable. Every host serves v2, v1 still staged.

### Failed trace: v3

1. v3 distributes cleanly; its bytes are fine.
2. The rollout starts early; the canary waits for its copy to verify, then activates.
3. It serves with 35% errors; two probes fail it; the controller halts and rolls it back to its own previous version on disk.
4. The page shows the halt banner and reason; the canary serves v2 again about two seconds later; no other host ever ran v3.

---

## ✅ Design Review Checklist

| Question | Answer |
|----------|--------|
| Source of truth; successful write? | Manifest (signed) for releases; host disks for chunks (bit persisted after the hash); rollout record for intent, each host's state file for what it serves |
| Retry after a lost response? | Version-unique releases, Idempotency-Key distributions, one-active rollouts, promote by expected wave, activation idempotent by version |
| Failure between steps? | Chunk written, bit not persisted: refetched. Tracker dies mid-assignment: fetch completes, have resent after RESYNC. Controller dies after "activate": next tick reads the host's version |
| Ordering? | None among chunks; per host verified → staged → active; waves in order under the unavailable budget |
| Access with caches and async jobs? | Live views behind authenticated routes; fleet token on the data plane; the host re-checks the activation gate itself |
| What breaks first? | Tracker assign CPU (hosts × chunks per request); then rack links if selection ignores racks; then the console's full grid payload |

---

## 📈 Scale (~2 min)

1. **Tracker**: incremental per-chunk availability counts instead of scans; shard by distribution and chunk range; rack-local trackers for in-rack decisions.
2. **Controller**: hosts push health to metrics; the controller reads per-wave aggregates.
3. **Console**: aggregate the grid per rack, render to canvas, virtualize host rows.
4. **Disk**: delta distribution between versions (unchanged chunks keep their hash).

---

## ❓ Follow-ups

**"Why not a CDN or object store?"**
> "It's a better origin, not a replacement for peer exchange. Every host still pulls F through some upstream unless the hosts share."

**"How big are chunks?"**
> "64 MiB at 500 GB: 7,451 chunks, a 932-byte bitmap, half a second of pipeline. Much smaller and the tracker's message rate hurts; much bigger and a corrupt chunk or a slow transfer costs too much to redo."

**"Two releases at once?"**
> "Allowed with separate caps in production; refused if a second incoming release would evict the rollback target. Locally one at a time so measurements don't share links."

**"What if the controller can't see most hosts?"**
> "It assumes the fault is its own, a partition or a stall, and holds the rollout instead of counting every host unavailable and halting a healthy release. I hit exactly that during development when the laptop stalled."

**"What does a viewer see?"**
> "Everything, live, with every control disabled. The server refuses their writes regardless; the disabled buttons are courtesy, the 403 is the rule."

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Dissemination | Rack-aware rarest-first | Tree fan-out | Uses every upload; stragglers don't stall subtrees |
| Integrity | Pinned-key signature + per-chunk hash | Trusting TLS and the tracker | Disks rot and coordinators err |
| Tracker | Soft state from heartbeats | Persist every have | Hosts hold the truth |
| Activation | Separate gated rollout | Activate on arrival | Arriving is not deploying |
| Rollback | Previous version staged | Re-distribute | Seconds, not minutes |
| Live UI | Polled snapshots | Streamed deltas | Survives restarts, idempotent |
| Destructive UI actions | Confirmed by the next poll | Optimistic | The screen must not lie during a rollback |

---

## 📝 Wrap-up

> "The bounds say this is a problem about using every host's upload, and rack-aware rarest-first gets within about 1.2 to 1.8 times of the single-copy bound on my scaled fleet when the machine is quiet with one origin copy. Integrity hangs on one pinned key and a hash per chunk. The tracker can die because the hosts hold the facts. And on both tiers, distribution and activation stay separate: a full grid is a precondition, not a deployment."

### How the local implementation compares

Sixteen host processes on one machine, racks as labels with Valkey token buckets standing in for the core, loopback bandwidth throttled by reservation buckets, a deterministic payload, and an unhealthy model simulated by a health fault in the signed manifest. The console polls the same snapshots production would aggregate.
