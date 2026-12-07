# Model Distribution — System Design Answer (Backend Focus)

*Backend engineer interview · 45 minutes · Bounds → Requirements → Architecture → Integrity → Tracker and strategies → Topology → Failures → Activation → Deep dives → Traces → Scale*

> "Before I draw a single box I want to do the arithmetic, because it tells me what the design is for. If every one of 1,000 hosts pulls a 500 GB file from one origin over 10 Gbit/s, that's 1,000 × 400 seconds: 4.6 days. Pushing just one copy through that link takes 400 seconds. So the whole job of the distribution system is to turn 4.6 days into something close to 400 seconds, by making hosts serve each other. And there's a second half that people skip. When the last chunk lands, the fleet hasn't deployed anything; it has a file on disk. Activation is a separate rollout with its own gates. I'll design both, and I'll keep them visibly separate."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Bounds and requirements | ~6 min | 4.6 days vs 400 s; the bound is the origin link, then the per-host cap |
| Architecture and data model | ~6 min | Origin, tracker, hosts, controller; bytes never touch the control plane |
| Integrity | ~4 min | Signed manifest, per-chunk hashes, nothing else trusted |
| Tracker, strategies, topology | ~8 min | Rack-aware rarest-first vs tree; caps and the shared core |
| Failures and resume | ~5 min | Bitmap commit point; soft-state tracker |
| Activation rollout | ~5 min | Verified → staged → active, waves, halt, rollback from disk |
| Deep dives | ~7 min | Rarest-first vs tree; soft tracker; separate activation |
| Traces, checklist, scale | ~4 min | One success, one failure; what breaks first |

---

## 📐 The Bounds First (~3 min)

> "These numbers frame every later decision, so I'll write them on the board."

With file size F, N hosts, origin uplink Bo, per-host download cap Bd, upload cap Bu, and a per-rack link C:

| Bound | Formula | 500 GB, 1,000 hosts, 10 Gbit/s |
|-------|---------|--------------------------------|
| Every host from the origin | N·F / Bo | 400,000 s = **4.6 days** |
| One copy through the origin | F / Bo | **400 s** |
| Each host must receive the file | F / Bd | 400 s |
| Total upload capacity | N·F / (Bo + N·Bu) | 399.6 s |
| One copy into each rack | F / C | 40 s with 100 Gbit/s rack uplinks |
| **Peer-assisted lower bound** | max of the four above | **400 s** |
| Pipeline depth | ≈ log2(N) hops × chunk / Bd | +0.5 s with 64 MiB chunks |

> "Two things fall out of this table. First, peer exchange can get within a rounding error of the single-copy time, so anything far above 400 seconds is overhead I caused. Second, the per-host term matters as soon as I cap distribution bandwidth to protect serving traffic. Capping distribution at half the NIC makes F/Bd = 800 seconds the binding term. That cap is a business decision: serving latency against release speed, and I'd make it explicit and adjustable live."

In my local build I scaled everything together: a 64 MiB file, 16 hosts, a 4 MiB/s origin, a 4 MiB/s cap on an 8 MiB/s NIC, 6 MiB/s rack links. Single copy is 16 s and origin-only is 256 s. Measured release runs land at 1.2–1.8× the bound on a quiet machine (more when the laptop is busy), and the e2e asserts every run sits above its bound.

---

## 🎯 Requirements and Scope (~3 min)

### Clarifying questions

| Question | Why it matters | Assumption |
|----------|----------------|------------|
| How big, how many, how fast? | Sets the bounds | 500 GB, 1,000 hosts in 25 racks, 10 Gbit/s NICs |
| Are hosts serving while we distribute? | Bandwidth cap | Yes; distribution must leave headroom |
| How often do releases ship? | Retention, concurrency | A few per day; at most one in flight per fleet |
| What does "done" mean? | The trap | Serving the new version healthily, not "file arrived" |
| Can a bad model be detected? | Rollout design | Yes, by health checks after activation (error rate, latency) |
| Is the network trusted? | Integrity design | No: disks rot, peers misbehave, the tracker can be wrong |

### Functional requirements

1. Create a release: a signed manifest of the version and every chunk's hash.
2. Distribute it to every host with peer exchange, resumable, tolerant of dead hosts and corrupt chunks.
3. Activate it with a gated rollout: canary, waves, health checks, max unavailable, halt, rollback.
4. Show both progresses separately: chunk spread per host, and activation state per host.

### Non-functional requirements

| Requirement | Target |
|-------------|--------|
| Distribution time | ≤ 1.5× the peer-assisted lower bound |
| Origin egress | ≤ 1.2 copies |
| Integrity | Zero corrupt bytes ever activated |
| Serving impact | Distribution stays within its per-host cap |
| Rollback | Seconds, without a download |
| Tracker loss | No lost progress, under a minute to recover |

---

## 🏗️ High-Level Architecture (~3 min)

```
                   ┌─────────────────────┐        ┌──────────────┐
 release engineer ▶│ API (stateless ×N)  │──────▶ │ PostgreSQL   │  manifests, distributions,
                   └──┬───────────────┬──┘        │              │  transfers, strikes,
                      │ build + sign  │ reads     └──────▲───────┘  rollouts, events
              ┌───────▼──────┐  ┌─────▼──────┐           │
              │ Release svc /│  │  Valkey    │◀── live views (1 Hz)
              │ origin (Bo)  │  │ rack links │           │
              └───────┬──────┘  └─────▲──────┘     ┌─────┴──────┐
                      │ rare chunks   │ GCRA       │  Tracker   │ soft state:
      ┌───────────────▼───────────────┴──┐         │ bitmaps,   │ who has what,
      │  rack r1        rack r2   …      │◀──────▶ │ strategy,  │ assignments,
      │  h01⇄h02        h05⇄h06          │ heartbeat│ scores    │ peer scores
      │   ⇅   ⇅    ⇄     ⇅   ⇅           │ have,    └────────────┘
      │  h03⇄h04        h07⇄h08          │ assign, report
      └──────────────▲───────────────────┘
                     │ probe /health, stage, activate, roll back
              ┌──────┴────────────────┐
              │ Rollout controller     │ leader via advisory lock
              └───────────────────────┘
```

> "Bytes flow origin → hosts → hosts. They never touch the API, the tracker or the database. The tracker only answers 'what next, from whom'. The controller only flips activation. That separation is what lets the tracker die without losing a byte."

| Component | Responsibility | State |
|-----------|----------------|-------|
| Release service / origin | Builds payload, hashes chunks, signs manifest; serves chunks through one uplink | Payloads on disk, signing key |
| Tracker | Who has which chunks; assigns chunks and sources per strategy; scores peers | Soft, rebuilt from heartbeats |
| Host agent | Verifies, fetches, serves peers, throttles, stages, activates | Its disk: chunks, bitmap, pointers |
| Rollout controller | Waves, health, budget, halt, rollback | Rollout records in PostgreSQL |
| API | Intent from people; reads live views | None (sessions in Valkey) |

---

## 💾 Data Model (~3 min)

| Table | Key columns | Notes |
|-------|-------------|-------|
| releases | version (unique), manifest, key id, signature, root hash, chunk count | The version is the idempotency key |
| distributions | release, strategy, seeding, seeds, status, params, idempotency key, summary | Partial unique index: one running at a time |
| hosts | id, rack, url, status, current and previous version | The registry, kept fresh by the tracker |
| host_versions | (host, version) → state, chunks held | downloading, verified, staged, active, rejected |
| transfers | transfer id (from the host), distribution, host, chunk, source, racks, outcome, times | The per-chunk record; a resent have is a no-op |
| peer_strikes | (distribution, source, reporter, chunk) | Lets a restarted tracker rebuild bans |
| rollouts | version, status, current wave, waves, policy, max unavailable seen, halt reason | Partial unique index: one active rollout |
| rollout_hosts | (rollout, host) → wave, status, from version, health streaks | Each host's own rollback target |
| events | kind, source, refs, detail | The narrative behind every timeline |

> "The two durable things that matter most aren't in this database. Which chunks a host has lives on that host's disk. What a host is serving lives in that host's state file. The database holds intent and history; the hosts hold facts."

---

## 🔌 API Design (~2 min)

```
POST /api/v1/releases                → build + sign; same version again is a no-op
POST /api/v1/distributions           → start (Idempotency-Key); one at a time
GET  /api/v1/distributions/:id/live  → hosts × chunks, rates, rack links
POST /api/v1/rollouts                → canary first
POST /api/v1/rollouts/:id/promote    → { expectedWave }, idempotent
POST /api/v1/rollouts/:id/pause | resume | rollback

Tracker:  POST /v1/heartbeat   full bitmaps → desired distributions, reverify, scrub
          POST /v1/have        batched; 409 RESYNC if the host is unknown
          POST /v1/assign      { want, inflight, exclude } → [{ chunk, source, url }]
          POST /v1/report      corrupt / failed source → strike, maybe ban
Host:     GET /v1/chunks/:version/:i   POST /v1/stage   POST /v1/activate   GET /health
```

---

## 🔐 Integrity: Trust Nothing but the Signature (~4 min)

The release service signs the canonical JSON of the manifest with Ed25519. The manifest lists the version, file size, chunk size, every chunk's index, size and SHA-256, and a root hash over the chunk hashes.

1. **Before fetching anything**, a host checks the envelope against a public key pinned at provisioning: known key id, valid signature, chunk sizes adding up to the file size, root hash matching. Any failure and the host rejects that distribution and fetches nothing.
2. **On every chunk's arrival**, the host hashes it in memory before writing. A mismatch is reported to the tracker with the source, the source is excluded for that chunk, and the chunk goes back into the pool.
3. **On completion**, the host re-hashes its whole copy from disk once (a scrub) before it reports verified, which catches a chunk that rotted after it was written.
4. **Before activation**, staging re-hashes everything again.

> "I put the key on the host at provisioning, not in the tracker's reply, because the tracker serves the manifest. If the tracker were compromised and also handed out keys, it could sign its own manifests. In my build the forged-manifest test serves a tampered envelope from the real tracker; all 16 hosts refused it with bad_signature and the origin served zero bytes for it."

Penalties: each distinct (reporter, chunk) pair against a source is one strike; three strikes ban the source for that distribution, and a banned peer is told to scrub its whole copy. Counting distinct reporters stops one confused host from banning a healthy peer by repeating itself. The origin is never banned: it holds the signed payload, so a bad chunk from it is a transit fault.

---

## 🧭 Tracker and Peer Selection (~5 min)

The tracker keeps, per host, a bitmap per version plus rack, address, rates and counters; per distribution, the strategy, tree layout, seeds and peer scores; and every assignment in flight. Hosts send:

- **Heartbeats** every second with *complete* bitmaps (932 bytes per version at 7,451 chunks), activation pointers, rates and counters.
- **Have-messages** per verified or lost chunk, batched every 150 ms, each carrying the transfer record.
- **Assign** requests: "I have k free slots; here's what I'm fetching and which sources failed me".

Both strategies sit behind one interface: given a snapshot of the swarm and a request, return (chunk, source) pairs.

**Rack-aware rarest-first.** Split the chunks the requester lacks into *local* (a live rack-mate holds it) and *remote* (it must cross the core). Sort each by fleet-wide availability, rarest first. Give at most one remote chunk per request while local work exists, and skip a remote chunk a rack-mate is already pulling in. Pick the least-loaded holder, capped at four concurrent uploads per peer.

**Rack-aware tree.** The first host in each rack leads it. The origin feeds one leader; leaders form a k-ary tree; members form a k-ary tree under their leader. A child fetches only from its parent, in order, as soon as the parent has the chunk. A dead or banned parent is skipped by walking up to the nearest live ancestor.

**Seeding policy** decides who may use the origin:

| Policy | Rule | Measured locally (16 MiB, 16 hosts) |
|--------|------|-------------------------------------|
| Spread broadly (super-seeding) | Origin serves only chunks no peer holds, one copy in flight each | 1.00 copies |
| Seed a few hosts fast | Origin serves only two seeds (one per rack) until they're complete | 1.13–1.17 copies |

> "Strict super-seeding was the most frugal every time. Completion times went one way in one run and the other way in the next, so at 16 hosts they're noise; what I'd watch at scale is that super-seeding lets the origin go idle once every chunk has one holder, while seeds keep it saturated. If origin egress is the cost, broad wins; if the origin link is dedicated, I'd relax super-seeding once the origin has been idle for a second."

---

## 🌐 Topology and Bandwidth Caps (~3 min)

> "Two networks matter: the core between racks and each host's NIC. I protect both."

- **Rack links.** Every cross-rack transfer reserves on the source rack's uplink and the destination rack's downlink, a reservation token bucket (GCRA) shared by every host in the rack. Origin traffic reserves the destination rack's downlink too. With rack-aware selection each rack pulls about one copy over its uplink: locally, cross-rack peer bytes were exactly three copies for four racks (the origin's copy was the fourth), and same-rack bytes were 12 copies.
- **Per-host cap.** Each host has download and upload buckets at its distribution cap (default half the NIC), adjustable live. The bucket counts bytes as sent at the end of their slot, so nothing beats the rate, and a live change rescales the queued backlog so it takes effect within a chunk. The e2e cuts a host to 0.5 MiB/s mid-run and measures it staying there.
- **Serving traffic.** The NIC's remaining capacity goes to serving. Raise a host's cap toward the full NIC and its served fraction drops, latency climbs and its error rate rises, which would itself fail activation health checks. Distribution and serving share a resource, and the cap is how I arbitrate it.

---

## 🛟 Failures and Resume (~5 min)

**The commit point.** A chunk is committed when its bit is persisted: hash verified in memory → temp file → rename → set bit → persist bitmap (temp + rename). A crash before the bitmap write leaves a file nobody trusts; it is fetched again. A set bit always means a verified chunk on disk, so resume reads the bitmap and fetches only what's missing. In the e2e, a host killed at 30% had 51 chunks verified; after its restart none of those 51 was fetched again.

| Failure | Behaviour |
|---------|-----------|
| Host killed mid-transfer | Restarts, loads its bitmap, resumes; in-flight assignments expire at the tracker |
| Host never returns | Lost after 4 s of silence, excluded from completion and from sources; catches up when it returns |
| Corrupt chunk on a peer's disk | Receiver rejects, reports; the source re-verifies that chunk and drops it; three strikes ban it, and a banned peer scrubs |
| Corrupt chunk in transit | Same detection; the source's re-verify finds its disk fine |
| Straggler | Rarest-first picks sources by load, so few depend on it; in a tree, its subtree waits |
| Tracker restart | Hosts finish in-flight fetches, queue haves and reports, back off on assign; the new tracker rebuilds from the next heartbeats (1.06 s for 16 hosts) |
| Partial origin outage | Failed origin fetches are excluded briefly and retried; peers keep serving what the fleet has |

> "The tracker restart is the one people get wrong. If the tracker were the only record of who has what, its crash would mean either re-downloading or a recovery protocol. I made it disposable instead: the facts are on the hosts, and a heartbeat carries all of them."

---

## 🚦 Activation: Arriving Is Not Deploying (~5 min)

Each host's copy of a version moves `downloading → verified → staged → active`:

- **verified**: every chunk matched on arrival and the completion scrub passed.
- **staged**: re-hashed from disk again and prepared for an atomic switch. Only a staged version can become active, and the host enforces that itself: asked to activate anything else, it answers 409.
- **active**: a pointer switch, a short restart window, then serving.
- The old active version goes back to **staged**. That's the rollback target, and it never gets evicted. A host keeps three version slots: current, previous, incoming.

The rollout controller, every half second:

1. Probes every host's health (error rate, availability, current version).
2. Folds each probe into that host's record: consecutive healthy and unhealthy streaks.
3. Decides with a pure function: stage verified hosts; activate pending, staged, reachable hosts in the current wave while unavailable hosts across the fleet stay under the budget; halt on two consecutive unhealthy probes; with auto-rollback, send every switched host back to its own previous version.
4. Writes the result with a compare-and-set on status and wave, so a person's pause or rollback made during the tick wins.

Waves are one canary, then 25%, 50%, 100%, ordered round-robin across racks so no wave takes out a rack. The canary needs a person to promote; later waves advance after a bake time.

> "A version can be distributing while the previous one is active; those are different rows in different state machines. And a rollout can start before distribution ends: the canary just waits, showing 'waiting for h01 to verify and stage', until its copy is verified."

---

## 🔧 Deep Dives (~7 min)

### Deep dive 1: Rarest-first, not a tree

**Decision.** Distribute with rack-aware rarest-first peer exchange, keeping the tree as a selectable alternative for comparison.

**Why it works here.** The bound says everyone's upload must be used: N·F / (Bo + N·Bu) is only near F/Bo if every host uploads. Rarest-first spreads different chunks to different hosts first, so every host soon has something its neighbours want, and every NIC uploads. Sources are chosen by current load, so a slow host is rarely anyone's only source. Scarce chunks are copied first, so one host's death seldom loses the only copy.

**Why the tree fails.** An interior node's upload is split among its children: with fan-out k, each child streams at Bu/k, so the tree runs near k × F/Bu instead of F/Bu, and the leaves, half the fleet, upload nothing. A slow interior node slows its whole subtree. On my fleet with a 16 MiB payload, rarest-first finished in 6.7 s and the tree in 17.9 s, both with exactly one copy from the origin. With h05, a rack leader, cut to 0.5 MiB/s, the mean host time was 8.6 s under rarest-first and 51.6 s under the tree, because seven hosts below h05 waited for it.

**What I give up.** The tree is deterministic and trivially explainable: you can say exactly when host 731 will finish. Rarest-first is a little chaotic, and its tracker has to sort by availability for every request, which is the first thing that breaks at scale (deep dive 2's evidence). Striped multi-tree schemes recover most of rarest-first's throughput, but with far more machinery.

### Deep dive 2: A disposable tracker

**Decision.** The tracker holds only soft state and rebuilds it from host heartbeats; strikes and distributions are written to PostgreSQL synchronously.

**Why it works.** Hosts already hold the authoritative record, a persisted bitmap committed after each verified chunk. Sending it whole in each heartbeat (under 1 KB per version even at production chunk counts) means a new tracker is complete after one heartbeat interval. In the e2e I SIGKILLed the tracker mid-distribution; the new one rebuilt 16 hosts and 3,152 chunks in 1.06 s, each host's count in its view was between its count before the restart and its count after, and the run completed.

**Why persisting every have fails.** At 1,000 hosts and 7,451 chunks that's 7.45 million writes per release, about 12,000 a second at peak, for data that already sits durably on the hosts. Worse, the database becomes part of the transfer path: a slow commit stalls chunk assignment for the whole fleet.

**What I give up.** For one heartbeat after a restart the tracker's view is incomplete, so assignment is briefly worse; hosts back off rather than fall back to the origin, which would be a thundering herd. Have-messages arriving before a host's first heartbeat get a 409 and are resent. And the per-chunk transfer log is best effort: a crash loses up to a second of transfer rows, which is fine for stats and why origin egress is counted at the origin itself.

### Deep dive 3: Activation as its own gated rollout

**Decision.** Distribution ends at "verified on every live host". Activation is a separate rollout with its own record, its own gate on every host, and rollback to a version kept staged on disk.

**Why it works.** The failures are different. Distribution fails with bad bytes, which hashes catch. Activation fails with bad behaviour: a model that loads fine and answers 35% of requests wrong. Only serving the version reveals that, so it has to be exposed to one canary first, then waves, with health checks and an automatic halt. Keeping the previous version staged makes rollback a pointer switch: in my run the unhealthy canary was back on the old version about two seconds after the halt (1.6–2.0 s across runs), and no other host ever ran the bad version.

**Why "activate on arrival" fails.** Every host would switch the moment its last chunk landed, so a regressed model would reach the entire fleet in about ten minutes, with no canary, no halt and no budget. Rollback would mean re-distributing the old version, another ten minutes of serving a bad model. Even a correct model would take hosts offline in an uncontrolled burst as they finish around the same time.

**What I give up.** Disk: a third version slot per host, 1.5 TB at production sizes. Time: a rollout with a human promotion and bake times takes much longer than the distribution itself. And an extra system (the controller) with its own failure modes, which is why it is a pure decision function over persisted records and holds a leader lock.

---

## 📜 Execution Traces (~3 min)

### Successful trace: v2 to the fleet

1. Alice creates v2. The release service builds and signs it; the API stores the envelope.
2. She starts a rarest-first distribution with an idempotency key. The API inserts the distribution with the current network settings.
3. The tracker loads it within a second; each heartbeat reply now lists it. Each host fetches the envelope, verifies it against its pinned key, starts at `downloading`.
4. Early assigns go to the origin, one copy per chunk; as chunks land, have-messages raise availability and rack-mates exchange.
5. Each host commits chunk by chunk, finishes, scrubs, reports verified.
6. The controller sees every live host verified and freezes the summary: about 20–28 s against a 16 s bound, one origin copy, three copies across racks.
7. Alice starts the rollout. The canary is staged, activated and probed healthy three times. She promotes; waves 1–3 run with at most two hosts unavailable. Every host serves v2; v1 is still staged.

### Failed trace: v3 is unhealthy

1. v3 distributes like v2; its bytes verify, because the fault is behaviour.
2. The rollout starts during distribution; the canary waits until its copy is verified, then is staged and activated.
3. After the restart window it serves with a 35% error rate. Two unhealthy probes fail it.
4. The controller halts and, with auto-rollback, activates the canary's own previous version, v2, still staged on its disk.
5. The canary serves v2 again about two seconds after the halt (1.6–2.0 s across runs). The rollout ends `rolled_back` with the reason recorded; no other host ran v3, and no chunk was fetched.

---

## ✅ Design Review Checklist (~1 min)

| Question | Answer |
|----------|--------|
| Source of truth; when is a write successful? | Signed manifest for the release; host disks for chunks (a chunk counts once its bit is persisted after the hash check); rollout record for intent and each host's state file for what it serves. A distribution succeeds when every live host is verified; a deploy when the last wave passes health |
| Client retries after a lost response? | Release by version, distribution by Idempotency-Key, rollout by the one-active index, promote by expected wave, activation by version, haves by bit and transfer id |
| Failure between two steps? | Chunk written but bit not persisted: refetched. Assignment made, tracker dies: fetch completes, have resent after RESYNC. Activate sent, controller dies: next tick reads the host's version from its probe |
| Required ordering? | None among chunks. Per host verified → staged → active, enforced by the host. Waves in order, at most N unavailable. Heartbeat vs have by per-host sequence numbers |
| Access with caches and async jobs? | Live views in Valkey are read only through authenticated routes; fleet calls need a token; hosts re-check the activation gate whatever the controller says |
| What breaks first at scale? | The tracker's assign path: rarest-first scans hosts × chunks per request, about 3,600× more work at 1,000 × 7,451 than my local 16 × 128 |

---

## 📈 What Breaks First and How It Scales (~2 min)

1. **Tracker CPU.** Each assign scans availability over all holders. Shard by distribution, then by chunk range; or keep an incremental availability counter per chunk updated by haves, so an assign is a top-k query instead of a scan.
2. **Tracker fan-in.** 1,000 heartbeats plus batched haves is fine for one process; 10,000 is not. Rack-local trackers decide in-rack exchanges and ask the global tracker only for remote pulls, so global load scales with racks.
3. **Rack uplinks** if selection ever stops being rack-aware: plain least-loaded selection would put three quarters of all bytes on the core with four racks.
4. **Controller probes.** 10,000 hosts every half second is 20,000 probes a second; hosts should push health to the metrics pipeline and the controller should read wave aggregates.
5. **Disk slots** at 1 TB checkpoints; delta distribution (unchanged chunks keep their hash) is the next lever.

---

## ❓ Follow-ups the Answer Must Handle

**"Why not just put the file in S3 or a CDN and let hosts pull?"**
> "That moves the origin, it doesn't remove it. A CDN edge near the fleet is a fatter origin, so F/Bo shrinks, but every host still pulls F through the same upstream unless the CDN fans out internally, which is peer exchange under another name. I'd happily use an object store as the origin and keep peer exchange inside the datacenter, where the bandwidth is."

**"How big should a chunk be?"**
> "Small chunks start the pipeline sooner and spread faster; big chunks mean fewer hashes, fewer have-messages and a smaller tracker. At 500 GB, 64 MiB gives 7,451 chunks, a 932-byte bitmap and half a second of pipeline. Below 4 MiB the tracker's message rate becomes the problem; above 256 MiB a single slow transfer or a corrupt chunk costs too much to redo."

**"What if the manifest itself is corrupt, or the signing key leaks?"**
> "A corrupt manifest fails the signature check and nothing is fetched, which is the safe failure. A leaked key is a rotation: the manifest carries a key id, hosts carry a small set of trusted keys, and a new image drops the old one. The key never leaves the release service; in production it would live in an HSM."

**"Two releases at once?"**
> "Allowed in production with separate caps, because a hotfix shouldn't wait. Locally I enforce one at a time so measurements don't share links. The real constraint is disk slots: current, previous and one incoming. A second incoming release would evict the previous version, which is the rollback target, so I'd refuse it rather than silently lose fast rollback."

**"How do you know the fleet is healthy enough to start a rollout?"**
> "Lost hosts count against the unavailable budget. If two hosts are already down and the budget is two, nothing activates; the rollout shows 'unavailable budget used' instead of quietly making it worse. And if the controller itself can't reach most of the fleet, it assumes the fault is its own and holds instead of halting."

**"What about a host that comes back after the rollout finished, still on the old version?"**
> "It catches up on the bytes automatically: completed releases stay in the tracker's desired list. Activation is deliberately not automatic; the host shows as behind, and the next rollout, or a reconcile step in production, brings it to the fleet's version through the same gate."

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Dissemination | Rack-aware rarest-first | Tree fan-out | Uses every upload; a straggler can't stall a subtree |
| Origin policy | Super-seeding (broad) | Seed a few fast | One copy of egress; relax it when the origin idles |
| Integrity | Pinned-key signature + per-chunk hash | TLS between hosts | TLS can't catch a bad disk or a lying tracker |
| Tracker state | Soft, rebuilt from heartbeats | Persist every have | Hosts already hold the truth |
| Core link | Shared GCRA reservation | Per-host limits only | The core is shared by the whole rack |
| Activation | Separate gated rollout | Activate on arrival | Arriving is not deploying |
| Rollback | Previous version kept staged | Re-distribute | Seconds instead of minutes |
| Controller | Pure decisions + leader lock | Ad-hoc scripts | Testable halt and budget rules |

---

## 📝 Wrap-up (~1 min)

> "The arithmetic says the design is about using every host's upload, and the measurements say rack-aware rarest-first gets within about 1.2 to 1.8 times of the bound on my scaled fleet when the machine is quiet while sending one copy from the origin. Integrity rests on one pinned key and a hash per chunk, so nothing in the middle has to be trusted. The tracker is disposable because the hosts hold the facts. And the most important line on the board is the one between distribution and activation: the file arriving everywhere is a precondition, not a deployment."

### How the local implementation compares

Sixteen Node processes on one machine stand in for hosts, with racks as labels and Valkey token buckets standing in for the core. Bandwidth is loopback throttled by reservation buckets, the payload is a deterministic keystream, and the unhealthy model is a health fault carried in the signed manifest. The full production design, with its sharding and hierarchy, is in architecture.md.
