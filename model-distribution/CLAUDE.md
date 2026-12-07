# Model Distribution - Development with Claude

## Project Context

**Prompt.** Distribute a huge file to thousands of machines with limited bandwidth, tolerating interrupted transfers, failed hosts and corrupt chunks, then activate the new version safely ([ROADMAP entry 14](../ROADMAP.md#14-model-distribution)).

**Signal.** Anthropic (candidate report); a community version specifies a 500 GB file, 1,000 servers and a 10 Gbit/s link.

**The trap.** Confusing "the file reached every host" with "the fleet safely deployed a new version". Where it's handled: distribution ends at `verified` (`backend/src/controller/distributions.ts`); activation is a separate rollout (`backend/src/domain/rollout.ts`, `backend/src/controller/rollouts.ts`) with a gate on every host (`checkActivatable` in `backend/src/domain/activation.ts`); the UI keeps the two on separate pages.

The design is in [architecture.md](./architecture.md). This file records how it was built, what changed when it ran, and what's still open.

## Architecture at a Glance (what actually runs)

| Process | Default port | Entry point | Notes |
|---------|--------------|-------------|-------|
| API | 3000 (3001 via `dev:server1`) | `backend/src/api/index.ts` | Stateless; reads live views from Valkey |
| Controller | 3102 | `backend/src/controller/index.ts` | Completion, rollouts, experiments; leader via advisory lock |
| Supervisor | 3103 | `backend/src/supervisor/index.ts` | Spawns tracker, origin, hosts with `node --import tsx`; chaos kill/start/restart |
| Tracker | 3100 | `backend/src/tracker/index.ts` | Soft state; publishes live views at 1 Hz |
| Origin | 3101 | `backend/src/origin/index.ts` | Builds and signs releases; one throttled uplink |
| Hosts | 3110 + i − 1 | `backend/src/host/index.ts` | 16 by default (`HOST_COUNT`, max 20), 4 racks |
| Frontend | 5173 | `frontend/` | `VITE_PORT`, `API_TARGET` |
| PostgreSQL 16 / Valkey 7 | 5432 / 6379 | `backend/src/db/init.sql` | Compose ports via `MODELDIST_PG_PORT`, `MODELDIST_VALKEY_PORT` |

## Development Phases

1. **Pure domain first**: manifest signing and verification, the token bucket, the bitmap, bounds, penalties, the activation state machine and the rollout decisions, each with unit tests. The rollout rules (budget, halt, rollback, promotion) are a pure `decide()` so they can be tested without a fleet.
2. **Strategies behind one interface**: rack-aware rarest-first, rack-aware tree, origin-only, plus the seeding rules, tested against hand-built swarm snapshots.
3. **Processes**: origin, tracker, host agent, supervisor, controller, API. The first real run distributed 64 MiB to 16 hosts with exactly one origin copy and one copy into each rack.
4. **Live e2e** (scratch, not committed): 9 sections and 72 checks run against the real stack (two APIs, the controller, the supervisor, tracker, origin and 16 host processes) with real SIGKILLs. It found the bugs in the repair log below; the final run passed 72/72.
5. **Frontend, demo script, docs, screenshots, smoke tests.**

## Key Implementation Decisions (and why)

- **Reservation buckets that count bytes at the end of the slot.** A token bucket with a burst lets a run beat the bandwidth bound by one burst, which makes "measured ≥ bound" untestable. GCRA slots with end-of-slot accounting are strict. Receiver and sender reserve at the same time, so a chunk costs the slower of the two buckets, not the sum.
- **Rack links as Valkey Lua GCRA using Valkey's clock.** The core is shared by every host process in a rack, so it can't be an in-process bucket. Valkey's `TIME` keeps reservations consistent across processes.
- **Rack awareness inside rarest-first.** At most one remote pull per request while local work exists, and no duplicate pulls into a rack. An "endgame" step that duplicated rack-mates' pulls was removed: it put extra traffic on the core to save at most one chunk-time.
- **Heartbeats carry complete bitmaps**, and have-messages carry per-host sequence numbers; a heartbeat older than the last applied have merges instead of replacing. That's what makes the tracker disposable.
- **The previous version returns to `staged`, not `verified`,** so rollback is a pointer switch with no re-hash.
- **Completion scrub.** After the last chunk, a host re-hashes its whole copy before reporting verified. Added after planning the corrupt-on-disk test: a chunk corrupted after it was verified would otherwise survive until staging, and only if no peer happened to fetch it first.
- **A banned peer scrubs its whole copy.** Reports re-verify single chunks; once a peer is banned nobody fetches from it, so its remaining bad chunks would never be reported.
- **The controller holds when it can't reach most hosts.** Found when a laptop stall made every probe time out and the rollout recorded 16 hosts unavailable: from the controller's side a partition looks like a dead fleet, and halting a healthy rollout is the wrong reaction.
- **Experiments purge the payload before each trial** and run trials one at a time from a row that records the current trial, so a restarted controller continues.
- **The unhealthy demo version carries its fault in the signed manifest** (`metadata.healthFault`). It stands for a payload that loads but behaves badly; the bytes all verify.

## Deviations from Repo Defaults

- **No RabbitMQ/Kafka.** Coordination is request/response with the tracker plus Valkey snapshots; there's no work queue to justify a broker.
- **Hosts are processes, not containers**, so 16–20 fit on a laptop (about 70 MB RSS each under `tsx`; `FLEET_RUNTIME=dist` is leaner).
- **One distribution at a time** (a partial unique index), so measurements don't share links.

## Iteration & Repair Log

- **Transfers never reached PostgreSQL.** The batched `INSERT … SELECT FROM (VALUES …)` passed untyped parameters, so `chunk_index` arrived as text and every flush failed (and was retried forever). The baseline e2e's rack-window check passed vacuously over zero rows; the resume and corruption checks caught it ("0 fetched after restart"). Fixed with explicit casts per column.
- **The canary was skipped after one slow probe.** `decide()` marked a pending host `skipped` if a single health probe failed; under load one probe timed out at 800 ms, the canary was skipped, and the unhealthy version's rollout went to "awaiting promotion" with nobody running it. Now only a host the tracker has marked lost is skipped, an unreachable host is simply not ready, and the probe timeout is 1.5 s. A unit test covers it.
- **Hosts evicted what they were about to need.** The tracker offered the two newest completed releases as catch-up work alongside the running distribution. With the current version that is four versions for three disk slots, so each download evicted another desired version, which was then downloaded again: the unhealthy-version distribution never finished. Now only the newest completed release is offered, catch-up never evicts, and versions a running distribution wants are pinned against eviction.
- **A hot assign loop.** The tracker's view lags a host's have-messages by up to one batch, so it sometimes offered chunks the host already held; the host skipped them and asked again at once. The tracker counted 441,000 tree assigns in one run. The downloader now backs off whenever a reply starts nothing new.
- **The tracker hadn't loaded a just-created distribution** when the e2e asked for its manifest (it polls PostgreSQL every second). The e2e now waits; hosts already retry.

## Verification

- `npm run type-check`, `npm run build`, `npm run lint`, `npm test` in backend (54 tests) and frontend (3 tests); a clean copy of the git-visible files installs and builds with no lockfile.
- Live e2e, 72/72 checks in 9 sections against the stack on ports 3030/3031 (APIs), 3130–3133 (tracker, origin, controller, supervisor) and 3140–3155 (hosts): forged manifest refused before any fetch; full distribution with every chunk on every host re-hashed from disk; origin egress at one copy against sixteen for origin-only; rarest-first and tree compared with and without a straggler; seeding compared; rack-window traffic against the link cap; a live cap cut; a host killed and resumed with zero re-fetched chunks; corrupt chunks on disk and in transit caught, re-fetched elsewhere and penalized; a tracker SIGKILL rebuilt from heartbeats; a host that never returned not blocking completion and catching up later; activation refused before verification; an unhealthy canary halted and rolled back from disk; a healthy rollout never exceeding its unavailable budget; a viewer refused everywhere; every run above its lower bound.
- Screenshots after `npm run demo`; smoke tests generated from the screenshot config.

## Open Questions

- Super-seeding is the most frugal origin policy (1.00 copies against 1.13–1.17) but can leave the origin idle at the end. At 16 hosts the completion times of the two seeding policies flipped between runs; a larger fleet is needed to tell whether relaxing super-seeding after an idle moment beats both.
- Rarest-first's assign scans hosts × chunks; an incremental availability index is the obvious next step before sharding.
- A host that returns after a rollout completed catches up on bytes but stays on the old version until the next rollout; production wants a reconcile loop toward the fleet's desired version.
- Signing-key rotation is shaped (key ids, a trusted-key map) but not exercised.

## Verification Environment Notes

The e2e and screenshots run on non-default ports so they can share a machine: PostgreSQL 5462, Valkey 6409, APIs 3030/3031, tracker 3130, origin 3131, controller 3132, supervisor 3133, hosts from 3140, frontend 5176, all set through the environment variables in the README.
