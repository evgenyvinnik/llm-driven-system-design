# Design Model Distribution

## Codebase Stats

| Metric | Value |
|--------|-------|
| Total SLOC | 11,474 |
| Source Files | 159 |
| .ts | 7,818 |
| .tsx | 1,867 |
| .md | 1,247 |
| .json | 178 |
| .sql | 173 |

## Overview

Distribute a huge model file to a fleet of serving hosts, each with limited bandwidth, while transfers get interrupted, hosts die and chunks arrive corrupt. Then activate the new version safely. It answers ROADMAP [#14](../ROADMAP.md#14-model-distribution). The trap is confusing "the file reached every host" with "the fleet safely deployed a new version", so activation here is a separate, gated rollout and is exactly as visible as the transfer.

**The bounds come first.** 500 GB to 1,000 hosts over a 10 Gbit/s origin link: every host from the origin takes 400,000 s (4.6 days); one copy through the origin takes 400 s; peer-assisted exchange approaches that single-copy bound plus a pipeline term (about log2(N) hops × chunk / bandwidth, half a second). The estimator page computes these for any parameters and plots every measured local run against its own bound.

The interesting parts:

- **A signed manifest.** The release service hashes every chunk and signs the manifest with Ed25519. Hosts pin the public key and verify the signature before fetching anything, and every chunk's hash on arrival. A forged manifest served by the real tracker was refused by all 16 hosts before a single byte moved.
- **A tracker with two strategies behind one interface.** Rack-aware rarest-first and rack-aware tree fan-out, plus an origin-only baseline, selectable per distribution and compared in experiments.
- **Topology.** Hosts are labelled by rack; same-rack peers are preferred; every cross-rack transfer reserves on shared rack uplinks and downlinks (GCRA buckets in Valkey). Each host has a distribution cap, adjustable live, on a NIC it shares with simulated serving traffic.
- **Resume and repair.** A chunk counts once its bit is persisted after its hash check, so a host killed mid-transfer resumes without re-fetching anything verified. Corrupt chunks (on a peer's disk or in transit) are rejected, fetched from someone else, and the source is penalized, then banned and told to scrub its copy.
- **A disposable tracker.** It holds only soft state; restart it and it rebuilds its view from the next round of heartbeats (1.06 s for 16 hosts).
- **Arriving is not deploying.** Each host's copy moves `downloading → verified → staged → active`. Activation is a rollout in waves, a canary first, with health checks, a maximum number unavailable, an automatic halt and a rollback to the previous version, which stays staged on disk. The demo's v3 is deliberately unhealthy: its canary halts the rollout and is back on v2 within two seconds; no other host ever runs it.

Measured on the local fleet (16 hosts, 4 MiB/s links, 16 MiB experiment payload):

| Trial | All hosts done | Mean host | Origin egress |
|-------|----------------|-----------|---------------|
| Rarest-first | 6.7 s (bound 4 s) | 5.9 s | 1.00 copies |
| Tree fan-out | 17.9 s | 16.6 s | 1.00 copies |
| Rarest-first, a rack leader slowed to 0.5 MiB/s | 33.9 s (the slowed host itself) | 8.6 s | 1.00 copies |
| Tree, same straggler | 98.1 s | 51.6 s | 1.00 copies |
| Origin only | 64.6 s (bound 64 s) | 64.1 s | 16.00 copies |
| Seed 2 hosts fast | 9.7 s | 8.1 s | 1.13 copies |
| Spread broadly (super-seeding) | 12.3 s | 11.8 s | 1.00 copies |

A second run on a busier machine measured rarest-first 14.0 s, tree 20.2 s, tree with the straggler 100.0 s (mean 53.9 s against 12.8 s), and the seeding order flipped (few-fast 13.2 s, broad 11.9 s). The seeding times are within noise; the stable difference is origin egress, 1.00 copies against 1.13–1.17.

![A distribution in progress](./screenshots/03-distribution-in-progress.png)

| | |
|---|---|
| ![Dashboard](./screenshots/02-dashboard.png) | ![Corrupt chunks caught and a host resumed](./screenshots/04-distribution-chaos.png) |
| ![Forged manifest refused](./screenshots/05-forged-manifest.png) | ![Signed manifest](./screenshots/07-release-manifest.png) |
| ![Unhealthy canary halted and rolled back](./screenshots/08-rollout-halted.png) | ![A healthy rollout in waves](./screenshots/09-rollout-completed.png) |
| ![Experiments](./screenshots/11-experiments.png) | ![Bounds and measured runs](./screenshots/12-estimator.png) |
| ![Hosts, caps and serving load](./screenshots/13-hosts.png) | ![Chaos panel](./screenshots/14-chaos.png) |

## Architecture

```
release engineer ─▶ API (×2) ─intent─▶ PostgreSQL ◀─ controller (rollouts, completion, experiments)
                     │   ▲                ▲                │ probe /health, stage, activate, roll back
             build+sign  │ live views     │ strikes,       ▼
                     ▼   │ (Valkey)       │ transfers   hosts h01…h16 (4 racks)
                  origin ─┴─ rare chunks ─▶ hosts ⇄ hosts (mostly in-rack, rack links shared via Valkey)
                                              ▲ heartbeat · have · assign · report
                                           tracker (soft state, rebuilt from heartbeats)
```

| Process | Default port | Entry point |
|---------|--------------|-------------|
| API | 3000 (3001 via `dev:server1`) | `backend/src/api/index.ts` |
| Controller | 3102 | `backend/src/controller/index.ts` |
| Supervisor (fleet) | 3103 | `backend/src/supervisor/index.ts`: starts and restarts the processes below |
| Tracker | 3100 | `backend/src/tracker/index.ts` |
| Origin / release service | 3101 | `backend/src/origin/index.ts` |
| Hosts h01…h16 | 3110… | `backend/src/host/index.ts`, one process each |
| Frontend | 5173 | `frontend/` |

## Tech Stack

Node.js + Express + TypeScript (ESM), PostgreSQL 16, Valkey 7, React 19 + Vite + TanStack Router + Zustand + Tailwind, zod, pino, prom-client, vitest + supertest. Ed25519 and SHA-256 from `node:crypto`.

## Getting Started

### Prerequisites

Node.js ≥ 20, Docker (or native PostgreSQL and Valkey), about 1.5 GB of RAM for 16 hosts and up to 4 GB of disk under `backend/.data`.

### Option A: Docker Compose (recommended)

```bash
docker-compose up -d                 # PostgreSQL 5432, Valkey 6379
cd backend && npm install
npm run db:migrate && npm run db:seed
npm run dev                          # API, controller, and the fleet (tracker, origin, 16 hosts)
cd ../frontend && npm install && npm run dev   # http://localhost:5173
cd ../backend && npm run demo        # optional: the screenshot story, about 8 minutes
```

`docker-compose down` stops the services; `docker-compose down -v` also removes their data. Remove chunk data with `rm -rf backend/.data`.

### Option B: Native services (no Docker)

```bash
brew install postgresql@16 valkey
brew services start postgresql@16 && brew services start valkey
createuser -s modeldist && psql -d postgres -c "ALTER USER modeldist PASSWORD 'modeldist_password'"
createdb -O modeldist model_distribution
pg_isready && valkey-cli ping
```

Then continue from `npm install` above.

### Sign in

| User | Password | Role |
|------|----------|------|
| alice | password123 | Release engineer: releases, distributions, rollouts, experiments, chaos |
| bob | password123 | Viewer: sees everything, can't act |
| admin | password123 | Admin: everything, plus the forged-manifest test |

### Environment variables

Every value has a working default.

| Variable | Default | Purpose |
|----------|---------|---------|
| `DATABASE_URL` | `postgresql://modeldist:modeldist_password@localhost:5432/model_distribution` | |
| `REDIS_URL` | `redis://localhost:6379` | |
| `PORT` | 3000 | API |
| `TRACKER_PORT`, `ORIGIN_PORT`, `CONTROLLER_PORT`, `SUPERVISOR_PORT` | 3100, 3101, 3102, 3103 | |
| `HOST_BASE_PORT`, `HOST_COUNT`, `RACK_COUNT` | 3110, 16 (max 20), 4 | Host i listens on base + i − 1 |
| `DATA_DIR` | `backend/.data` | Chunk data, host state, fleet logs |
| `ORIGIN_MIBPS`, `HOST_CAP_MIBPS`, `HOST_NIC_MIBPS`, `RACK_LINK_MIBPS` | 4, 4, 8, 6 | Simulated bandwidth |
| `RELEASE_SIZE_MIB`, `RELEASE_CHUNK_KIB` | 64, 512 | Default release payload |
| `FLEET_RUNTIME` | `tsx` | `dist` runs compiled JS (run `npm run build` first) for leaner hosts |
| `MODELDIST_PG_PORT`, `MODELDIST_VALKEY_PORT` | 5432, 6379 | Compose host ports |
| `VITE_PORT`, `API_TARGET` | 5173, `http://localhost:3000` | Frontend |

### How the run is scaled

The file and every rate shrink together, so the ratios that matter survive: the origin link equals one host's worth of distribution bandwidth (as a 10 Gbit/s origin equals a 10 Gbit/s NIC), the distribution cap is half the NIC, and rack links are oversubscribed. A 64 MiB release at 4 MiB/s has a 16 s single-copy bound against 256 s origin-only, so a peer-assisted run takes 20–30 s and the 16× gap is visible; experiments use 16 MiB (4 s against 64 s). Chunks are 512 KiB (256 KiB in experiments), which makes the pipeline term a larger share of the total than at 64 MiB chunks in production. Hosts keep at most three versions (current, previous, incoming), so 16 hosts use at most 3 GiB.

## Trying It

1. Sign in as alice. On **Releases** create `v1` (64 MiB) and click **Distribute**; watch the grid fill, one origin copy spread and then rack blocks filling in.
2. On **Rollouts** start a canary for `v1`, wait for it to turn healthy, then **Promote**.
3. Create `v2` and distribute it, and on **Chaos** kill a host (then start it), corrupt a chunk in transit or on disk, slow a host, restart the tracker, or take the origin partly down. The distribution page's events show each fault caught.
4. Create `v3` with "deliberately unhealthy" ticked, distribute it and start a rollout: the canary halts it and it rolls back.
5. On **Experiments** compare strategies and seeding; on **Estimator** compare the production numbers with the local runs.
6. Sign in as bob: everything is visible and every control is disabled.

## Testing

```bash
cd backend && npm test        # 54 unit tests: manifest signing, chunk checks, penalties, both strategies,
                              # token bucket, resume from a bitmap, activation, rollout halt/rollback, bounds, API access
cd frontend && npm test       # bitmap decoding
npm run test:smoke model-distribution   # from the repo root, with the stack running
```

The live end-to-end suite (not committed) runs against the real stack: 16 host processes, two APIs, a tracker, an origin and the controller, with real SIGKILLs. See CLAUDE.md for what it checks.

## Documents

- [architecture.md](./architecture.md): production design and local implementation notes
- [system-design-answer-backend.md](./system-design-answer-backend.md), [frontend](./system-design-answer-frontend.md), [fullstack](./system-design-answer-fullstack.md): 45-minute interview answers
- [CLAUDE.md](./CLAUDE.md): how it was built and verified
