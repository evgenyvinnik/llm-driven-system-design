# Design a File Cache

## Codebase Stats

| Metric | Value |
|--------|-------|
| Total SLOC | 9,985 |
| Source Files | 150 |
| .ts | 6,762 |
| .tsx | 1,472 |
| .md | 1,341 |
| .json | 176 |
| .js | 81 |

## Overview

A byte-bounded cache for whole files in front of a slow, mutable origin, with the rule that it never serves incorrect content. It answers ROADMAP [#13](../ROADMAP.md#13-file-cache). The [distributed cache](../distributed-cache/) project is a key-value cache. This one stores files, so most of the work is the storage service around the eviction policy: half-written downloads, readers who share them, files evicted while being read, versions that change, and authorization in front of shared bytes.

**Local or distributed?** The prompt doesn't say, so the design answers both. Each cache node is a complete local cache (disk, journal, single-flight, eviction, ACL check). The distributed variant runs three of them behind a consistent-hash router. See the table at the top of [architecture.md](./architecture.md).

The interesting parts:

- **Single-flight fills you can stream from.** Concurrent misses for a file share one origin download. Readers follow the growing temp file, Range requests included, each with its own file descriptor, so a slow reader slows nobody and a reader that leaves doesn't cancel the fill.
- **Nothing unverified is served.** The origin publishes a SHA-256 for every 1 MiB block. Readers only get verified blocks, the last byte is withheld until the file is fsynced, renamed and journaled, and a fill that fails early gives its waiters a clean 502. Truncated bodies, wrong lengths and an ETag that changes mid-download are all rejected.
- **Size-aware admission.** A frequency sketch counts every request. A file is admitted only if it's more popular than every file it would displace, on top of segmented LRU with byte watermarks. A trace simulator compares LRU, SLRU and two TinyLFU rules on the same Zipf workload with a scan. The chosen rule wins request hit ratio (84.1% vs 71.8% for LRU) and byte hit ratio (57.2% vs 48.1%), and keeps 100% of the hot set through the scan where LRU keeps 0%.
- **Evicting a file in use.** Reference counts keep it readable until its last reader finishes. It takes no new readers, its space stays accounted as pending, and nothing is ever truncated or rewritten in place. Pinned entries are exempt.
- **Mutable origin.** The cache revalidates with `If-None-Match`. Versions are keyed `path@etag`, so old readers finish on old bytes and `If-Match` pins a version across Range reads. Stale-if-error is a per-namespace policy, sent with every response in `X-Cache-Policy`.
- **Authorization at the cache.** Nodes check a local, versioned ACL snapshot before the index, so hot bytes are never served to the wrong tenant. A revocation propagates by pub/sub plus a 1 s poll (11-28 ms measured) and cuts open streams.
- **Crash recovery.** An append-only journal plus a disk scan. Orphaned temp files and unjournaled objects are deleted, so nothing half-written survives a restart.
- **Consistent hashing.** Every router computes the same preference list, so when a node dies, concurrent requests for its keys still meet on one successor: 30 requests for 6 moved keys made 6 origin fetches. A rejoining node takes its third of the keys and keeps its disk cache.

![Dashboard during a coalesced slow fill and an in-use eviction](./screenshots/02-dashboard.png)

| | |
|---|---|
| ![Objects](./screenshots/03-objects.png) | ![Reads: stale, denied, coalesced](./screenshots/04-reads.png) |
| ![Policy comparison](./screenshots/05-policies.png) | ![Origin chaos](./screenshots/06-chaos.png) |
| ![Namespaces and ACLs](./screenshots/07-namespaces.png) | ![Alice's objects: only her namespaces](./screenshots/08-alice-objects.png) |
| ![Bob's reads, including denials](./screenshots/09-bob-reads.png) | ![Sign in](./screenshots/01-login.png) |

## Architecture

```
browser / jobs ──▶ API router ×2 (session auth, hash ring, failover, signed identity)
                        │
          ┌─────────────┼─────────────┐
          ▼             ▼             ▼
      node-1        node-2        node-3        each: ACL check → index → serve or fill
      (disk)        (disk)        (disk)        journal · objects/ · tmp/ · access.log
          └─────────────┼─────────────┘
                        ▼
                  origin proxy  (latency, bandwidth cap, armed faults, manifests)
                        ▼
                      MinIO

PostgreSQL: users, namespaces, grants, acl_version      Valkey: sessions, heartbeats, ACL pings
```

| Process | Default port | Command |
|---------|--------------|---------|
| API router | 3000 (and 3001) | `npm run dev:api` (`dev:server1` adds 3001) |
| Origin proxy | 3100 | `npm run dev:origin` |
| Cache nodes | 3101, 3102, 3103 | `npm run dev:node1`, `dev:node2`, `dev:node3` |
| Frontend | 5173 | `cd frontend && npm run dev` |

`npm run dev` in `backend/` starts all six backend processes. Each node keeps its data in `backend/.cache-data/<node>/` (gitignored). Details: [architecture.md](./architecture.md).

## Tech Stack

- **Backend:** Node.js 20+, Express, TypeScript (ESM), pg, ioredis, minio, zod, pino, prom-client, bcryptjs; vitest + supertest
- **Frontend:** React 19, Vite, TanStack Router (file-based), Zustand, Tailwind CSS
- **Infrastructure:** PostgreSQL 16, Valkey 7, MinIO

## Getting Started

### Prerequisites

- Node.js 20+
- Docker Desktop (Option A) or Homebrew (Option B)
- About 1.5 GB of disk: 420 MB of origin data in MinIO, plus up to 512 MiB per cache node

### Option A: Docker Compose (recommended)

```bash
cd file-cache
docker-compose up -d               # PostgreSQL :5432 (filecache/filecache_password, db file_cache), Valkey :6379, MinIO :9000/:9001

cd backend
npm install
npm run db:migrate                 # applies src/db/init.sql (idempotent)
npm run db:seed                    # users, namespaces, grants, and the 420 MB origin dataset (skips objects already present)
npm run dev                        # 2 API routers, origin proxy, 3 cache nodes

cd ../frontend                     # in another terminal
npm install
npm run dev                        # http://localhost:5173
```

Host ports are overridable: `FILECACHE_PG_PORT=5442 FILECACHE_VALKEY_PORT=6389 FILECACHE_MINIO_PORT=9010 FILECACHE_MINIO_CONSOLE_PORT=9011 docker-compose up -d`. `docker-compose down` stops the services; `docker-compose down -v` also deletes the data.

To see eviction and admission under pressure with this small dataset, run the nodes with a smaller budget: `CACHE_BUDGET_MB=64 MAX_OBJECT_FRACTION=0.8 npm run dev`.

### Option B: Native services (no Docker)

```bash
# macOS
brew install postgresql@16 valkey minio/stable/minio     # or: brew install redis
brew services start postgresql@16
brew services start valkey                               # or: brew services start redis
minio server ~/minio-data --console-address ":9001" &    # the seed creates the bucket

# Create the role and database
psql postgres -c "CREATE ROLE filecache LOGIN PASSWORD 'filecache_password';"
psql postgres -c "CREATE DATABASE file_cache OWNER filecache;"

# Verify
pg_isready -h localhost -p 5432
valkey-cli ping                                          # or: redis-cli ping → PONG
curl -s http://localhost:9000/minio/health/live -o /dev/null -w "%{http_code}\n"   # → 200
```

Then run the backend and frontend steps from Option A. On Linux, install `postgresql-16` and `redis-server` (or `valkey`) from your package manager, and MinIO from its release binary.

### Sign in

Password for everyone: `password123`.

| User | Tenant | Reads |
|------|--------|-------|
| `alice` | tenant-a | `tenant-a` (stale-if-error 600 s) and `shared` |
| `bob` | tenant-b | `tenant-b` (never stale) and `shared` |
| `admin` | ops | Everything; manages ACLs, policies, pins, evictions and origin chaos |

### Environment variables

Every variable has a local default, so no `.env` file is needed.

| Variable | Default | Purpose |
|----------|---------|---------|
| `DATABASE_URL` | `postgresql://filecache:filecache_password@localhost:5432/file_cache` | PostgreSQL |
| `REDIS_URL` | `redis://localhost:6379` | Valkey/Redis |
| `MINIO_ENDPOINT`, `MINIO_PORT` | `localhost`, `9000` | MinIO (`MINIO_ENDPOINT` also takes `host:port`) |
| `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET` | `minioadmin`, `minioadmin`, `file-cache-origin` | Origin bucket |
| `PORT` | `3000` | API router port |
| `ORIGIN_PORT`, `ORIGIN_URL` | `3100`, `http://localhost:3100` | Origin proxy |
| `ORIGIN_LATENCY_MS`, `ORIGIN_BANDWIDTH_BPS` | `120`, `25165824` | Injected time to first byte and per-stream cap (also changeable live on the chaos page) |
| `NODE_ID`, `NODE_PORT`, `NODE_URL` | `node-1`, `3101`, `http://localhost:$NODE_PORT` | One cache node's identity |
| `CACHE_DIR` | `.cache-data` | Node data root; each node uses `$CACHE_DIR/$NODE_ID` |
| `CACHE_BUDGET_MB`, `HIGH_WATERMARK`, `LOW_WATERMARK` | `512`, `0.9`, `0.8` | Byte budget and watermarks |
| `CACHE_POLICY` | `tinylfu` | `lru`, `slru`, `tinylfu` or `tinylfu-av` |
| `MAX_OBJECT_FRACTION` | `0.5` | Files larger than this share of the budget are never admitted |
| `ORIGIN_CONCURRENCY`, `ORIGIN_TIMEOUT_MS`, `ORIGIN_IDLE_MS` | `16`, `5000`, `15000` | Per-node origin download limits |
| `ACL_POLL_MS` | `1000` | ACL version poll: the revocation bound when pub/sub is lost |
| `NODE_HEARTBEAT_MS`, `NODE_HEARTBEAT_TTL_MS`, `NODE_SUSPECT_MS` | `1000`, `3000`, `3000` | Membership and router suspicion |
| `RING_VNODES`, `RING_BOUNDED_LOAD_EPSILON` | `128`, `0` | Ring shape; a positive epsilon turns on bounded-load routing |
| `FC_IDENTITY_SECRET`, `FC_INTERNAL_TOKEN` | development values | Router→node identity signing and internal API token. **Defaults are for local use only** |
| `KEY_PREFIX` | `fc:` | Valkey key prefix (separate prefixes keep test nodes out of the ring) |
| `VITE_PORT`, `API_TARGET` | `5173`, `http://localhost:3000` | Frontend port and API proxy target |

## Trying It

- **Coalescing.** On the chaos page set the bandwidth to 0.5 MiB/s, then use *Try a read* on the Reads page for `shared/models/base-weights.bin` in two tabs. The dashboard shows one fill with `+1` coalesced and one origin fetch.
- **Corruption.** Arm *etagChange* with path filter `classifier`, then read `tenant-b/models/classifier.bin` as bob. The fill fails with a block-hash mismatch, and the next read serves the new version.
- **Stale-if-error.** Arm *outage* until disarmed, wait 30 s after reading a tenant-a and a tenant-b file, and read both again: tenant-a answers `STALE`, tenant-b answers 502.
- **Denial and revocation.** Sign in as bob and read `tenant-a/configs/file-0001.bin`: 403 even though it's hot. As admin, revoke tenant-b on `shared` and watch the per-node ACL versions update.
- **Eviction in use.** Start a slow read, then *Evict* the entry on the Objects page: it shows "evicted, in use" and the node's disk bar shows the pending bytes until the read ends.

`npm run demo:story` drives all of this against a live stack (`API_URL`, `HOLD_SECONDS` keeps the slow fill and the slow reader open for screenshots). `npm run load` runs the Zipf workload with a one-time scan in the middle and prints hit ratios before and after (`API_URL`, `LOAD_USERS`, `DURATION_S`, `CONCURRENCY`, `ZIPF_S`, `SCAN`). `npm run sim` prints the policy comparison.

## Testing

```bash
cd backend
npm test                         # unit and integration tests (real origin proxy over an in-memory store, real nodes on temp dirs)
npm run lint && npm run type-check && npm run build
cd ../frontend && npm run lint && npm run build
```

The tests cover the eviction policies and admission filter, the frequency sketch, the simulator's claims, the hash ring (balance, minimal movement, deterministic failover, bounded load), single-flight with failure and cancellation, Range reads from a fill in progress, verification of truncated, wrong-length and spliced bodies, refcounted eviction and pinning, revalidation and versions, the stale policy, ACL denial and revocation of open streams, signed identities, crash recovery, router failover and the HTTP surface. Generated Playwright smoke tests are in `tests/`.

## Documents

- [architecture.md](./architecture.md): the production design and the local mapping
- [system-design-answer-backend.md](./system-design-answer-backend.md), [frontend](./system-design-answer-frontend.md), [fullstack](./system-design-answer-fullstack.md): 45-minute interview answers
- [CLAUDE.md](./CLAUDE.md): how this was built and what changed when it ran
