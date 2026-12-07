# Model Distribution - Architecture

## System Overview

Push a huge file (a model checkpoint) to thousands of serving machines, each with limited bandwidth, while transfers get interrupted, hosts die, and chunks arrive corrupt. Then make the fleet serve the new version safely. The design has two halves that must not be confused: **distribution** puts verified bytes on disk, and **activation** is a separate, gated rollout that switches hosts to those bytes in waves, with health checks and a rollback that needs no download.

Learning goals:

- Derive the bandwidth lower bounds before designing anything, and measure real runs against them.
- Keep integrity end to end: a signed manifest, a hash per chunk, and no trust in peers, the tracker or the transport.
- Compare the two classic dissemination strategies, rarest-first peer exchange and tree fan-out, on the same fleet.
- Respect the network: rack-aware peer choice, a shared core link, and a distribution cap that leaves room for serving traffic.
- Treat "the file reached every host" and "the fleet runs the new version" as two different, separately visible states.

## Requirements

### Functional Requirements

1. A release engineer creates a release; the release service builds a signed manifest listing the version and every chunk's SHA-256.
2. A distribution pushes a release to every host. Hosts verify the manifest signature before fetching anything and every chunk's hash on arrival.
3. A tracker knows which chunks each host has and answers "what should I fetch next, and from whom" with a selectable strategy (rarest-first or tree fan-out).
4. Transfers resume after a crash from a per-host persisted bitmap, without re-fetching verified chunks.
5. A corrupt chunk is rejected, fetched again from another source, and the source is penalized and eventually banned.
6. Hosts are labelled by rack; same-rack peers are preferred and cross-rack traffic is limited by a shared core link. Each host has a distribution bandwidth cap, adjustable live.
7. Activation is a rollout in waves (a canary first) with per-host health checks, a maximum number unavailable, an automatic halt on failed health, and rollback to the previous version, which stays on disk.
8. Experiments compare strategies and seeding policies; an estimator computes the bounds for any parameters.
9. People: a release engineer acts, a viewer only reads, an admin can also inject a forged manifest to test the refusal path.

### Non-Functional Requirements

| Requirement | Target (production) | Why |
|-------------|---------------------|-----|
| Distribution time | Within 1.5× of the peer-assisted lower bound (about 10 minutes for 500 GB to 1,000 hosts) | The origin link is the only hard limit; everything else is overhead |
| Origin egress | ≤ 1.2 copies of the file per release | N copies would take 4.6 days |
| Integrity | Zero corrupt bytes activated, ever | A silently corrupted model serves wrong answers |
| Serving impact | Distribution never takes more than its cap (default 50% of the NIC) | Serving traffic pays the bills |
| Activation safety | A bad version reaches at most the canary plus one wave; rollback ≤ 30 s | Rollback must not wait for a download |
| Tracker availability | Distribution survives a tracker restart with no lost progress | The tracker is a coordinator, not a store |
| Scale | 10,000 hosts, 1 TB files, 100+ racks | Next generation of fleets and checkpoints |

## Capacity Estimation

### The lower bounds come first

With file size F, N hosts, origin uplink Bo, per-host download cap Bd and upload cap Bu, and a per-rack link C:

```
every host from the origin     N·F / Bo          = 1,000 × 500 GB / 10 Gbit/s = 400,000 s = 4.6 days
one copy through the origin    F / Bo            = 500 GB / 1.25 GB/s        = 400 s
each host must receive F       F / Bd            = 400 s at a 10 Gbit/s NIC
total upload capacity          N·F / (Bo + N·Bu) = 399.6 s
one copy into each rack        F / C             (only binds if rack links are thinner than a NIC)

peer-assisted lower bound      max(F/Bo, F/Bd, N·F/(Bo+N·Bu), F/C) = 400 s
plus pipeline depth            ≈ log2(N) hops × chunk/Bd = 10 × 64 MiB / 1.25 GB/s ≈ 0.5 s
```

So peer exchange turns 4.6 days into a little over 400 seconds. The distribution cap changes the binding term: capping distribution at half the NIC (5 Gbit/s) makes F/Bd = 800 s the bound. **That's the real trade-off: every point of cap given to serving traffic is time added to the release.**

### Production scale (assumptions)

| Quantity | Value | Consequence |
|----------|-------|-------------|
| File | 500 GB in 64 MiB chunks | 7,451 chunks; a 932-byte bitmap per host |
| Hosts | 1,000 in 25 racks of 40 | 1,000 heartbeats/s at 1 Hz |
| Have-messages | 7.45 M per release over ~600 s | ~12,000/s at the tracker, batched to ~1,000 requests/s |
| Rack uplinks | 100 Gbit/s per rack (40 × 10 Gbit/s hosts → 4:1 oversubscribed) | F/C = 40 s: never binding if each rack pulls about one copy |
| Disk per host | Current + previous + incoming = 1.5 TB | Retention slots are a real constraint |

### Local development scale

The file and every rate are scaled down together, so the ratios that matter survive:

| Quantity | Production | Local | Ratio kept |
|----------|-----------|-------|-----------|
| File | 500 GB | 64 MiB release, 16 MiB experiments | — |
| Origin link | 10 Gbit/s | 4 MiB/s | origin = one host NIC's worth of distribution |
| Host NIC / distribution cap | 10 Gbit/s / 5 Gbit/s | 8 MiB/s / 4 MiB/s | cap = half the NIC |
| Rack link | 100 Gbit/s for 40 hosts | 6 MiB/s for 4 hosts | oversubscribed (2.7:1 locally) |
| Hosts | 1,000 | 16 (up to 20) | |
| Single-copy time | 400 s | 16 s (64 MiB) | runs take 25-60 s |
| Origin only | 4.6 days | 256 s (64 MiB), 64 s (16 MiB) | N× the single copy |

Chunks are 512 KiB (release) and 256 KiB (experiments), so the pipeline term is a larger fraction locally (1/128 of the file per hop instead of 1/7,451). Disk: at most three versions per host × 64 MiB × 16 hosts = 3 GiB, plus the origin's five payloads.

## High-Level Architecture

```
                         ┌────────────────────────────┐
  release engineer ─────▶│  API (stateless, ×N)       │──── intent ────▶ PostgreSQL
  (UI, CLI)              │  releases · distributions  │                  (manifests, distributions,
                         │  rollouts · experiments    │◀─ live views ─┐   transfers, rollouts, events)
                         └──────────┬─────────────────┘               │          ▲
                                    │ build + sign                    │          │
                         ┌──────────▼──────────┐               ┌──────┴──────┐   │
                         │  Release service /  │               │   Valkey    │   │
                         │  origin (1 uplink)  │               │ live views, │   │
                         │  Ed25519 key        │               │ rack links  │   │
                         └──────────┬──────────┘               └──────▲──────┘   │
                                    │ chunks (rare ones only)         │          │
     ┌──────────────────────────────┼─────────────────────────────────┼──────────┤
     │  core: rack uplinks          │                                 │          │
     │   ┌──────────────┐   ┌───────▼──────┐   ┌──────────────┐  ┌────┴──────────┴───┐
     │   │ rack r1      │   │ rack r2      │   │ rack r3 …    │  │ Tracker           │
     │   │ h01 ◀─▶ h02  │◀─▶│ h05 ◀─▶ h06  │◀─▶│ h09 ◀─▶ h10  │  │ swarm view (soft) │
     │   │  ▲  ╲   ▲    │   │  ▲   ╲  ▲    │   │              │  │ rarest-first/tree │
     │   │ h03 ◀─▶ h04  │   │ h07 ◀─▶ h08  │   │              │  │ scores, bans      │
     │   └──────────────┘   └──────────────┘   └──────────────┘  └───────▲───────────┘
     │        peers exchange chunks, mostly inside a rack                │ heartbeats, have,
     └───────────────────────────────────────────────────────────────────┘ assign, report

                         ┌──────────────────────────┐
                         │ Rollout controller        │── probe /health, stage, activate,
                         │ (leader via advisory lock)│   roll back ──▶ every host
                         └──────────────────────────┘
```

The data plane (origin → peers) and the coordination plane (tracker) are separate from the control plane (API, controller, PostgreSQL). Bytes never pass through the tracker, the API or the database.

## Core Components

### Release service and the signed manifest

The release service (the origin process locally) builds the payload, cuts it into fixed-size chunks, hashes each, and writes a manifest:

```json
{ "schema": 1, "version": "v2", "fileSize": 67108864, "chunkSize": 524288, "chunkCount": 128,
  "hashAlgorithm": "sha256", "rootHash": "<sha256 of the concatenated chunk hashes>",
  "chunks": [{ "index": 0, "size": 524288, "sha256": "…" }, …],
  "metadata": { "kind": "release", "healthFault": null } }
```

It signs the canonical JSON (keys sorted at every level) with Ed25519 and stores the envelope `{ manifest, keyId, signature }` in PostgreSQL. Hosts carry the public key from provisioning (`RELEASE_PUBLIC_KEY`, set by the supervisor locally, baked into the image in production) and never fetch it from the tracker. A host checks, in order: known key id, valid signature, well-formed chunk list (sizes sum to the file size), root hash. Any failure and the host records the distribution as rejected and fetches nothing (`backend/src/domain/manifest.ts`, `backend/src/host/runtime.ts`).

### Tracker

The tracker keeps an in-memory view: for every host, a bitmap per version (from heartbeats and have-messages), its rack, URL, rates and counters; for every distribution, its strategy, tree layout, seeds and peer scores; and the assignments in flight. It answers four calls: heartbeat, have, assign and report (`backend/src/tracker/`).

All of it is soft state. Host disks are the truth about chunks; distributions and strikes are in PostgreSQL. A restarted tracker starts empty, reloads distributions and strikes, and every host's next heartbeat (it carries complete bitmaps) restores the view. Locally that took 1.06 s for 16 hosts and 3,152 chunks; the e2e verifies the rebuilt view sits between each host's count before the restart and its count after.

The tracker publishes a live view of each running distribution and a fleet view to Valkey once a second. The API and controller read those, never the tracker itself, so a tracker restart shows up in the UI as "view is stale", not as errors.

### Peer selection: one interface, two strategies

```typescript
interface Strategy {
  assign(snapshot: SwarmSnapshot, req: { requester, want, inflight, exclude }, policy, rng): { chunk, source }[]
}
```

**Rack-aware rarest-first** (`backend/src/strategies/rarest-first.ts`). Chunks the requester lacks split into *local* (a live rack-mate has it) and *remote* (it must cross the core). Each list is sorted by fleet-wide availability, rarest first. Per request a host gets at most one remote chunk while local work exists, and a remote chunk a rack-mate is already pulling in is skipped. Sources are the least-loaded holders under `MAX_UPLOADS_PER_PEER`. Effect: each rack pulls about one copy over its uplink and spreads it internally. Measured: cross-rack peer bytes were exactly 3 copies for 4 racks, with the origin's single copy as the fourth.

**Rack-aware tree fan-out** (`backend/src/strategies/tree.ts`). The first host of each rack leads it; the origin feeds one leader, leaders form a k-ary tree (the only cross-rack edges), and members form a k-ary tree under their leader. A child fetches only from its parent, in chunk order, as soon as the parent has the chunk. A dead or banned parent is skipped by walking up to the nearest live ancestor.

**Origin-only** is the baseline: every chunk from the origin.

### Seeding

Who may fetch from the origin is a policy separate from the strategy:

- **broad (super-seeding)**: the origin serves only chunks no live peer holds, with one origin copy in flight per chunk. Origin egress converges to one copy.
- **few-fast**: the origin serves only K seed hosts (one per rack) until they hold full copies; everyone else must use peers. If every seed dies, the policy falls back to broad.

Measured (16 MiB, 16 hosts, two runs): broad sent 1.00 copies both times; few-fast sent 1.13 and 1.17. Completion times flipped between runs (9.7 vs 12.3 s, then 13.2 vs 11.9 s), so at this scale they're noise. The mechanism is still worth knowing: strict super-seeding leaves the origin idle once every chunk has one holder, while seeds keep it saturated. Where origin egress is the cost, broad wins; where the origin link is dedicated, relaxing super-seeding after the origin has idled for a moment should get the best of both.

### Hosts

Each host has a disk store (chunk files, a bitmap per version, `state.json`), two token buckets at the distribution cap (download and upload), a downloader per version, a chunk server for peers, and a serving model (`backend/src/host/`).

**Commit order for a chunk:** verify the hash in memory → write a temp file → rename into place → set the bit → persist the bitmap (temp + rename). A crash before the bitmap write leaves an uncommitted file that is fetched again; a set bit always means a verified chunk on disk. On completion the host re-hashes its whole copy once (a scrub) before calling it verified, which catches a chunk that rotted after it was written.

**Throttling.** A GCRA reservation bucket hands out back-to-back slots and counts bytes as sent at the end of the slot, so nothing beats the rate and measured times can't undercut the bounds. The receiver reserves its download slot and the sender its upload slot at the same time, so a chunk takes the slower of the two, not the sum. Cross-rack transfers also reserve on the source rack's uplink and the destination rack's downlink, a GCRA in a Valkey Lua script using Valkey's clock, so all host processes share one simulated core.

**Serving load.** Each host's NIC carries simulated serving demand (a slow wave around 3 MiB/s) plus distribution uploads. Served traffic is `min(demand, NIC − distribution upload)`; dropped requests raise the error rate and utilization raises latency. Raising a host's cap to the full NIC visibly starves serving.

### Activation state machine

```
downloading ─▶ verified ─▶ staged ─▶ active
     ▲            │          │  ▲       │
     └─corrupt────┴──────────┘  └───────┘  (another version activated: back to staged)
rejected: manifest signature failed; nothing fetched
```

- **verified**: every chunk matched on arrival and the completion scrub passed.
- **staged**: the controller asked the host to stage it; the host re-hashed everything from disk again and prepared the switch. Only a staged version can become active, and the host enforces this itself (409 `NOT_VERIFIED` / `NOT_STAGED`) whatever the caller says.
- **active**: an atomic pointer switch in `state.json`; the host is unavailable for a restart window, then serves.
- The version that stops being active goes back to **staged**, so rolling back to it is another pointer switch.

Retention: a host keeps at most three versions (current, previous = the rollback target, and one incoming). Eviction never touches current, previous or incoming (`chooseEvictions` in `backend/src/domain/activation.ts`).

### Rollout controller

The controller is a loop over pure decisions (`backend/src/domain/rollout.ts`). Every 500 ms it probes every host's `/health`, folds each probe into the host's rollout record (consecutive healthy and unhealthy streaks), asks `decide()` what to do, does it, and writes the result back with a compare-and-set on the status and wave.

- Waves: one canary, then cumulative 25%, 50%, 100%, ordered round-robin across racks. The canary waits for a person to promote; later waves advance after a bake time.
- Gate: a host is activated only if its copy of the target is staged; verified copies are staged first.
- Budget: at most `maxUnavailable` hosts unavailable at once, counting lost, restarting, unhealthy and mid-activation hosts across the whole fleet.
- Halt: two consecutive failed probes (error rate ≥ 5%) on an activated host halt the rollout. With auto-rollback, every host that switched is sent back to its own previous version.
- Self-suspicion: if more than half the fleet is unreachable at once, the controller assumes the fault is its own (a partition or a stall) and holds instead of halting a healthy rollout.

## Database Schema

The full schema is `backend/src/db/init.sql`. The tables that carry the design:

```sql
CREATE TABLE releases (
  id TEXT PRIMARY KEY, version TEXT NOT NULL UNIQUE,        -- the version is the idempotency key
  kind TEXT NOT NULL CHECK (kind IN ('release','experiment')),
  file_size BIGINT NOT NULL, chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL,
  root_hash TEXT NOT NULL, manifest JSONB NOT NULL, key_id TEXT NOT NULL, signature TEXT NOT NULL,
  health_fault_rate DOUBLE PRECISION, created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE distributions (
  id TEXT PRIMARY KEY, release_id TEXT NOT NULL REFERENCES releases(id), version TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('rarest-first','tree','origin-only')),
  seeding TEXT NOT NULL CHECK (seeding IN ('broad','few-fast')), seeds TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled')),
  params JSONB NOT NULL,               -- network settings at start: the bounds are computed against these
  manifest_override JSONB,             -- test hook: a forged envelope served instead of the release's
  experiment_id TEXT REFERENCES experiments(id), trial_index INTEGER,
  idempotency_key TEXT UNIQUE, summary JSONB, final_snapshot JSONB,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(), completed_at TIMESTAMPTZ);
CREATE UNIQUE INDEX distributions_one_running ON distributions ((true)) WHERE status = 'running';

CREATE TABLE host_versions (           -- a host's state for one version, as it last reported
  host_id TEXT REFERENCES hosts(id) ON DELETE CASCADE, version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('downloading','verified','staged','active','rejected','evicted')),
  chunks_have INTEGER NOT NULL, chunk_count INTEGER NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (host_id, version));

CREATE TABLE transfers (               -- host, chunk and source peer for every fetch attempt
  id TEXT PRIMARY KEY,                 -- the host's transfer id: a resent have-message is a no-op
  distribution_id TEXT REFERENCES distributions(id) ON DELETE CASCADE, host_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL, source TEXT NOT NULL, source_rack TEXT NOT NULL, dest_rack TEXT NOT NULL,
  bytes INTEGER NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('ok','corrupt','error')), reason TEXT,
  started_at TIMESTAMPTZ NOT NULL, finished_at TIMESTAMPTZ NOT NULL);

CREATE TABLE peer_strikes (            -- the tracker rebuilds bans from these after a restart
  distribution_id TEXT, source TEXT, reporter TEXT, chunk_index INTEGER, reason TEXT,
  PRIMARY KEY (distribution_id, source, reporter, chunk_index));

CREATE TABLE rollouts (
  id TEXT PRIMARY KEY, release_id TEXT NOT NULL, version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','awaiting_promotion','paused','halted',
                                         'rolling_back','rolled_back','completed','cancelled')),
  current_wave INTEGER NOT NULL, waves JSONB NOT NULL, policy JSONB NOT NULL,
  wave_completed_at TIMESTAMPTZ, blocked TEXT, max_unavailable_observed INTEGER NOT NULL DEFAULT 0,
  halted_reason TEXT, idempotency_key TEXT UNIQUE, created_at TIMESTAMPTZ, finished_at TIMESTAMPTZ);
CREATE UNIQUE INDEX rollouts_one_active ON rollouts ((true))
  WHERE status IN ('running','awaiting_promotion','paused','halted','rolling_back');

CREATE TABLE rollout_hosts (
  rollout_id TEXT REFERENCES rollouts(id) ON DELETE CASCADE, host_id TEXT, wave INTEGER,
  status TEXT CHECK (status IN ('pending','activating','healthy','failed','skipped','rolling_back','rolled_back')),
  from_version TEXT, activated_at TIMESTAMPTZ, healthy_streak INTEGER, unhealthy_streak INTEGER,
  reason TEXT, last_probe JSONB, PRIMARY KEY (rollout_id, host_id));
```

Plus `users`, `hosts` (the registry: rack, URL, liveness, current and previous version), `experiments` (trials and results as JSONB, the current trial index) and `events` (the append-only log behind every timeline).

## API Design

```
# People (session cookie; viewers get 403 on every POST)
POST /api/v1/releases                  { version, sizeMiB, chunkKiB, healthFaultRate? } → build + sign; same version is a no-op
GET  /api/v1/releases/:version         signed envelope, re-verified against the pinned key
POST /api/v1/distributions             { version, strategy, seeding, seedCount } + Idempotency-Key
GET  /api/v1/distributions/:id/live    hosts × chunks bitmaps, rates, rack links (from Valkey)
GET  /api/v1/distributions/:id/transfers
POST /api/v1/rollouts                  { version, maxUnavailable, wavePercents, bakeSeconds, autoRollback }
POST /api/v1/rollouts/:id/promote      { expectedWave }   (idempotent on the wave you saw)
POST /api/v1/rollouts/:id/pause | resume | rollback
POST /api/v1/experiments               { kind: strategy | seeding, fileSizeMiB, trials? }
GET  /api/v1/estimator?fileBytes&hosts&originBps&hostDownBps&hostUpBps&rackLinkBps&chunkBytes
POST /api/v1/hosts/:id/cap | /fleet/cap | /network
POST /api/v1/chaos/hosts/:id/kill | start | restart | corrupt | slow;  /chaos/tracker/restart;  /chaos/origin

# Tracker (fleet token)
POST /v1/heartbeat   full bitmaps, pointers, rates, counters → desired distributions, reverify, scrub
POST /v1/have        batched have-messages; 409 RESYNC if the host is unknown
POST /v1/assign      { hostId, distributionId, want, inflight, exclude } → [{ chunk, source, url, rack }]
POST /v1/report      corrupt/failed transfers → strikes, bans
GET  /v1/manifest/:distributionId

# Host (fleet token): GET /v1/chunks/:version/:index, POST /v1/stage, POST /v1/activate, GET /health
```

## Key Design Decisions

### 1. Rarest-first peer exchange over a tree

A tree is attractive: deterministic, one origin copy, one copy into each rack, trivially explainable. Its weakness is structural. An interior node's upload is split among its children, so with fan-out k each child streams at Bu/k and the whole tree runs at roughly k × F/Bu. Locally, on the same 16 MiB payload (a 4 s bound), the tree took 17.9 s and rarest-first 6.7 s, both sending exactly one copy from the origin. A slow interior node slows its entire subtree: with h05 (the rack-2 leader) cut to 0.5 MiB/s, the tree's mean host time rose to 51.6 s against rarest-first's 8.6 s, because seven hosts below h05 waited for it. Leaves upload nothing at all.

Rarest-first uses every host's upload, routes around slow peers because sources are chosen by load, and copies scarce chunks first so a single host's death rarely loses the only copy. What it costs: the tracker does more work per request (it sorts by availability), and completion order is less predictable. At 10,000 hosts that work is what forces the tracker to shard (see Scalability).

### 2. Rack awareness inside rarest-first, not a separate tier

Plain rarest-first picks sources by load, so most transfers cross racks: with 4 racks, three quarters of all bytes would go over the core. Making the strategy rack-aware (local list first, at most one remote pull per request, no duplicate pulls into a rack) keeps cross-rack traffic at about one copy per rack. The alternative, a two-level system with designated rack seeders, adds a role that can fail. The cost of the chosen approach: a rack whose only puller is slow waits for it until the assignment expires (20 s).

### 3. Hosts verify; the tracker is untrusted

The tracker serves the manifest envelope but cannot change it undetected; peers serve chunks but can't slip in bad bytes. This is why the forged-manifest test serves the tampered envelope from the real tracker: every host refused it with `bad_signature` and the origin served zero bytes. It costs one Ed25519 verification per distribution per host and one SHA-256 per chunk, both negligible next to the transfer.

### 4. Soft-state tracker, rebuilt from heartbeats

Persisting every have-message would put 12,000 writes a second on a database for data the hosts already hold durably. Instead the heartbeat carries complete bitmaps (932 bytes per host per version at production chunk counts) and the tracker rebuilds in one heartbeat interval. Strikes and distributions, which only the tracker would otherwise know, go to PostgreSQL synchronously.

### 5. Activation as a separate controller with its own gate

Distribution completion is "every live host holds a verified copy". Activation is a different process with a different source of truth (the rollout record and each host's own pointer), different failure modes (bad behaviour, not bad bytes), and a different speed (minutes, gated by people and bake time). Folding activation into distribution ("activate when complete") is exactly the trap: a corrupt or regressed model would go live everywhere the moment its last chunk landed.

### 6. The previous version stays staged

Rollback is a pointer switch, measured at 1.6–2.0 s from halt to "rolled back" locally. The cost is disk: three version slots per host. The alternative, re-distributing the old version, would make rollback take the full distribution time while the bad version serves.

## Consistency and Idempotency

| Operation | Retry behaviour |
|-----------|-----------------|
| Create release | The version is unique: same parameters return the existing release (200), different parameters 409. The origin's build is idempotent by version too |
| Start distribution | `Idempotency-Key` header is a unique column: a retry on any API instance returns the same distribution. A partial unique index allows one running distribution at all |
| Start rollout | A partial unique index allows one active rollout; starting the same version again returns it |
| Promote | Carries the wave the person saw; a repeat after the wave advanced is a no-op, a stale one is refused |
| Have-message | Setting a bit is idempotent; the transfer id is the primary key, so resent records are dropped |
| Activate on a host | Idempotent by version: activating the current version returns immediately |
| Stage | Idempotent: staged or active returns at once |

Ordering: chunks need none. Heartbeats and have-messages carry a per-host sequence number; a heartbeat older than the last applied have-message merges its bitmap instead of replacing it, so a delayed heartbeat can't erase a bit.

## Security / Auth

- People: session cookie with session data in Valkey; roles `release_engineer`, `viewer`, `admin`. Every write route requires the actor role; the forged-manifest hook requires admin. Login is rate limited per IP.
- Machines: every tracker, origin and host endpoint except `/health` requires the fleet token (mTLS in production). Chunks are model weights; they don't leave the fleet.
- Integrity: the pinned Ed25519 key, per-chunk SHA-256, and a host-side activation gate that ignores what the controller asks if the copy isn't staged.

### Design Review Checklist

1. **Source of truth, and when is a write successful?** The signed manifest (self-verifying) for what a release is; each host's disk for which chunks exist, where a chunk counts once its bitmap bit is persisted after the hash check; the rollout record for activation intent and each host's `state.json` for what it serves. A distribution succeeds when every live host reports a verified copy; a deploy succeeds when the last wave passes its health checks.
2. **Client retries after losing the response?** Release by version, distribution by `Idempotency-Key`, rollout by the one-active index, promote by expected wave, host activation by version, have-messages by bit and transfer id. The e2e retried a distribution create on the second API instance and got the same id back.
3. **Failure between two important steps?** Host crash between chunk write and bitmap persist: refetched. Tracker crash between assignment and have: the host's fetch completes and the have is queued until the new tracker answers 409 RESYNC and gets a heartbeat. Controller crash between "activate" and recording it: the next tick reads the host's actual version from its health probe.
4. **Which ordering is required?** None among chunks. Per host, strict: verified → staged → active, enforced by the host. Across hosts, waves in order and at most `maxUnavailable` at once. Have versus heartbeat: per-host sequence numbers.
5. **Access with caches and async jobs?** The Valkey live views are read only by authenticated API routes and hold no per-user data. Data-plane calls need the fleet token. The controller's commands to hosts are re-checked on the host (the gate), so a confused controller can't activate an unverified copy.
6. **What breaks first at scale, and the evidence?** The tracker's assign path: rarest-first scans availability across peers per request (O(hosts × chunks)). Locally p99 assign stayed under 1 ms for 16 hosts × 128 chunks; at 1,000 hosts × 7,451 chunks the same scan is ~3,600× larger, beyond one core at 1,000 requests/s. Then rack uplinks if peer choice ignores racks: locally cross-rack peer bytes stayed at 3 copies only because of the rack-aware lists.

## Observability

- Prometheus per process: `md_chunk_transfers_total{source,outcome}`, `md_bytes_total{direction,source}`, `md_manifest_verifications_total{result}`, `md_tracker_assign_seconds{strategy}`, `md_peer_strikes_total`, `md_rollout_actions_total`, `md_origin_egress_bytes_total`, plus HTTP histograms (`backend/src/shared/metrics.ts`).
- Structured logs (Pino) with `service` set to the process name (`h07`, `tracker`, …); fleet process logs go to `DATA_DIR/logs/<name>.log`.
- The events table is the operator's narrative: rejected manifests, corrupt chunks caught, strikes and bans, resumes, lost and returned hosts, tracker rebuilds, waves, halts and rollbacks.
- Every distribution freezes a summary: time until every host is complete, mean and slowest host, origin copies, same versus cross-rack bytes, and the bound it's measured against.

## Failure Handling

### Successful execution trace: v2 reaches the fleet and goes live

1. Alice creates `v2`. The API asks the release service to build it; the origin writes 128 chunks, hashes them, signs the manifest. The API stores the envelope.
2. Alice starts a rarest-first distribution. The API records it with the network settings and returns the id; a retried request with the same key gets the same id.
3. Within a second the tracker loads it; each host's next heartbeat reply lists it. Each host fetches the envelope from the tracker, checks the signature against its pinned key, creates the version as `downloading` and asks for assignments.
4. Early on no peer has anything, so the tracker hands each chunk to exactly one host from the origin (super-seeding), one remote pull per request. As chunks land, have-messages flow back; availability rises; rack-mates fetch from each other.
5. Each chunk: download slot reserved, fetched, hashed against the manifest, written, renamed, bit set, bitmap persisted, have sent. Hosts finish, scrub their copy, report `verified`.
6. The controller sees every live host verified and freezes the summary: 20–28 s across runs, origin 1.00 copies, 3 copies across racks, bound 16 s.
7. Alice starts a rollout. The controller stages wave 0's host (full re-hash), activates it, probes three healthy probes, and waits. Alice promotes; waves 1-3 run with at most two hosts unavailable, baking between waves. Every host serves v2, with v1 still staged.

### Failed execution trace: v3 is unhealthy

1. v3 distributes like v2 (the fault is in the payload's behaviour, not its bytes, so every hash verifies).
2. The rollout starts while hosts still download; the canary stays pending ("waiting for 1 host to verify and stage") until its copy is verified, then is staged and activated.
3. After its restart window the canary serves v3 with a 35% error rate. Two consecutive unhealthy probes fail it.
4. `decide()` halts the rollout and, with auto-rollback on, sends the canary back to its own previous version, v2, which is still staged on its disk. No other host was touched.
5. The canary restarts on v2, passes its probe, and the rollout ends `rolled_back` about two seconds after the halt (1.6–2.0 s across runs), with `halted_reason` "h01: health check failed (error rate 35%)". v3 stays staged on the canary's disk for forensics; the transfers table shows no fetch during the rollback.

### Other failures

| Failure | Behaviour | Verified locally |
|---------|-----------|------------------|
| Host killed mid-transfer, restarted | Resumes from its persisted bitmap; verified chunks are never fetched again | 51 verified at kill, 0 re-fetched |
| Host never comes back | Marked lost after 4 s without heartbeats; the distribution completes without it; it catches up when it returns | 15/16 completed, h12 caught up later |
| Corrupt chunk on a peer's disk | Receiver rejects it, reports the source, fetches elsewhere; the source is asked to re-verify that chunk and drops it; three distinct strikes ban it, and a banned peer scrubs its whole copy | caught, re-fetched, h02 penalized |
| Corrupt chunk in transit | Same path; the source's disk is fine, so its re-verify finds nothing | caught, h01 penalized |
| Straggler | Rarest-first chooses sources by load and routes around it; the tree's subtree waits for it | mean 8.6 s vs 51.6 s |
| Tracker restart | Hosts keep in-flight fetches, queue haves and reports, back off on assign; the new tracker rebuilds from heartbeats | rebuilt in 1.06 s |
| Partial origin outage | Failed origin fetches are excluded briefly and retried; peers keep serving what the fleet already has | run completed |
| Controller can't reach most hosts | Holds the rollout instead of halting it | (stall during development) |

## Scalability Considerations

- **Tracker sharding.** Shard by distribution, then by chunk range: each shard tracks availability for its range and hosts ask the shard owning the chunks they need. Heartbeats go to one shard per host (by host id) which forwards bitmap slices. Alternatively, move to a gossip/DHT design (hosts exchange availability with rack-mates) and keep the tracker for cross-rack decisions only.
- **Batching.** Have-messages are already batched every 150 ms; at 10,000 hosts, send them every second and include a compact delta.
- **Hierarchy.** A rack-local tracker per rack decides in-rack exchanges and asks the global tracker only for remote pulls, which keeps global traffic proportional to racks, not hosts.
- **Origin.** Multiple origin replicas behind anycast raise Bo and lower the bound; at that point the per-host cap or the rack links bind.
- **Rollout.** Probing 10,000 hosts every 500 ms is 20,000 probes a second: hosts should push health to a metrics system and the controller should read aggregates per wave.
- **Disk.** At 1 TB checkpoints, three slots are 3 TB per host; delta encoding between versions (chunks unchanged between versions keep their hash and are not re-fetched) is the next lever.

## Trade-offs Summary

| Decision | Chosen | Alternative | Rationale |
|----------|--------|-------------|-----------|
| Dissemination | Rack-aware rarest-first | Tree fan-out | Uses every host's upload, routes around stragglers; 6.7 s vs 17.9 s measured |
| Origin policy | Broad super-seeding | Seed a few hosts fast | 1.00 copies vs 1.13–1.17; completion times within noise |
| Integrity | Signed manifest + per-chunk hash, verified on hosts | TLS between hosts | TLS doesn't stop a bad disk or a compromised tracker |
| Tracker state | Soft, rebuilt from heartbeats | Persist every have | Hosts already hold the truth durably |
| Shared link | GCRA reservations in Valkey | Per-process limits only | The core is shared by every host in a rack |
| Throttle | Slot-end accounting | Token bucket with burst | Strict: measured runs can't undercut the bounds |
| Activation | Separate gated rollout | Activate on arrival | Arriving is not deploying |
| Rollback | Previous version kept staged | Re-distribute it | About 2 s instead of a full distribution |
| Controller | One leader via advisory lock | Consensus service | PostgreSQL is already the source of truth |
| One distribution at a time | Partial unique index | Concurrent distributions | Measurements don't share links; production would allow two with separate caps |

## Implementation Notes

### Production-grade patterns actually implemented

- **Signed manifests (Ed25519) and per-chunk SHA-256** in `backend/src/domain/manifest.ts`, pinned key on hosts, forged-manifest test hook. Why: the tracker, peers and transport are all untrusted at scale.
- **Resumable, crash-safe chunk commits** in `backend/src/host/store.ts`: temp file, rename, bit, bitmap. Why: at 1,000 hosts, some are always restarting.
- **GCRA token buckets**, in-process (`backend/src/domain/token-bucket.ts`) and shared through a Valkey Lua script (`backend/src/shared/cache.ts`):

  ```typescript
  reserve(bytes) { const start = Math.max(now(), this.tat); this.tat = start + bytes / this.rate * 1000; return this.tat }
  ```

- **Peer penalties with distinct-reporter strikes** (`backend/src/domain/penalties.ts`), persisted for tracker restarts.
- **Pure rollout decisions** (`backend/src/domain/rollout.ts`) with a compare-and-set write, leader election by advisory lock (`backend/src/controller/index.ts`).
- **Idempotency** by unique version, `Idempotency-Key` column, partial unique indexes.
- **Prometheus metrics, Pino logs, health endpoints** on every process.

### What was simplified or substituted

- Hosts are Node processes on one machine; "racks" are labels plus a shared Valkey token bucket per rack direction. Real bandwidth is loopback, throttled.
- The payload is a deterministic AES-CTR keystream standing in for weights; the "unhealthy model" is a health fault carried in the signed manifest.
- The serving workload is a model (demand wave, NIC sharing, error rate from dropped traffic), not real requests.
- Activation's "restart" is a 1.5 s unavailability window and a pointer switch in `state.json`.
- The fleet token stands in for mTLS; the supervisor stands in for the provisioning system that pins the release key.
- One PostgreSQL, one Valkey, one tracker, one origin.

### What was omitted

Tracker sharding and rack-local trackers, multiple origins, delta distribution between versions, a CDN or object store as origin, real network partitions, Kubernetes, multi-region, and signing-key rotation (the key id field is there for it).
