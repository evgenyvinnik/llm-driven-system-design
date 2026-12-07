# File Cache - Architecture

## System Overview

Applications keep re-reading large files (model weights, datasets, container layers, build artifacts) from a slow, metered origin such as S3. This system is a byte-bounded cache that serves whole files faster without ever serving incorrect content. It answers ROADMAP [#13](../ROADMAP.md#13-file-cache).

**First, the clarifying question: local or distributed?** The prompt doesn't say, and the answer changes the design:

| | Local cache (one host) | Distributed cache (a fleet) |
|---|---|---|
| Where it runs | A daemon or library on each consumer host, on its NVMe | A tier of cache nodes between many consumers and the origin |
| Single-flight | In-process map of fills in progress | Route every key to one owner node (consistent hashing); the owner coalesces |
| Index | In memory, journal on the local disk | Per node; no global index, the ring is the directory |
| Failure unit | The process: recover from the journal on restart | A node: its keys move to the next node on the ring |
| Authorization | Often trusted (one tenant per host) | Mandatory: many tenants share hot bytes |
| What breaks first | Disk size and write bandwidth | Origin egress during re-sharding, hot keys on one owner |

The design here covers both. Each cache node is a complete local cache (the first column). The distributed variant puts two or three of them behind a consistent-hash router (the second column). The node doesn't change between the two. Only the layer in front of it does.

**The trap** is answering with an LRU hash map and a linked list. That is one component, eviction ordering, of a storage service. The hard parts are elsewhere: what's on disk while a download is half done, who else is waiting for it, what happens to a reader when its file is evicted, what "fresh" means when the origin changes, and who is allowed to read bytes that are already hot.

**Learning goals:** single-flight fills that readers can stream from; verified, atomic publication; size-aware admission and eviction; reference-counted deletion; conditional revalidation and an explicit stale policy; authorization in front of a shared cache; consistent hashing without an origin stampede.

## Requirements

### Functional Requirements

1. `GET /files/{namespace}/{path}` returns the current version of a file, with `Range` support.
2. Concurrent misses for the same file version share one origin download. Readers stream bytes from the download in progress, including Range reads of bytes already written.
3. A download is verified (size and hash) before it becomes visible as complete. A failed download fails all its readers and the next request retries.
4. Cache size is bounded in bytes, with high and low watermarks. One enormous file can't push out thousands of useful small ones.
5. Evicting a file that is being read never truncates it. The reader finishes, then the space is freed. Pinned files are never evicted by pressure.
6. The origin is mutable. A cached version is revalidated with its ETag. Versions coexist under different keys, so readers of the old version finish on old bytes.
7. Whether a stale version may be served during an origin outage is a per-namespace policy (stale-if-error with a maximum staleness), visible in the response headers.
8. Every request is authorized at the cache against namespace ACLs. A revocation takes effect within a stated bound, including for streams already open.
9. Multiple nodes share the key space by consistent hashing. A node dying or joining moves only its share of keys and doesn't cause an origin stampede.
10. Operators see byte and request hit ratios, origin bytes saved, fills and their coalesced waiters, evictions by reason, disk against budget, and per-node state.

### Non-Functional Requirements

| Property | Target (production) | What it forces |
|----------|--------------------|----------------|
| Correctness | Zero responses with bytes that don't match the version's hash | Verify before publish; withhold the last byte until commit |
| Hit latency | p99 < 5 ms to first byte from NVMe | No origin call on a fresh hit; index in memory |
| Origin load | ≤ 1 origin fetch per (file version, owner node) | Single-flight keyed by path; routing by path |
| Availability | 99.99% for cached content during an origin outage, where policy allows | Stale-if-error per namespace |
| Revocation | New requests denied within 1 s, open streams cut | Local ACL snapshot with push plus poll |
| Recovery | A node restart serves again in seconds, never a half-written file | Append-only journal, temp files, disk reconciliation |
| Throughput | 10-25 Gbit/s per node | Streaming from disk, not buffering in memory |

## Capacity Estimation

### Production Scale (assumptions)

- 20,000 consumer hosts reading model artifacts and datasets; 2 PB in the origin, 40 TB hot working set.
- Size distribution: 80% of files are under 1 MB (configs, tokenizers, shards' indexes), 20% are 100 MB to 20 GB, and they hold 98% of the bytes.
- Peak: 50,000 requests/s and 400 Gbit/s of egress to consumers.
- A fleet of 40 cache nodes, each with 30 TB of NVMe and a 25 Gbit/s NIC: 1.2 PB of cache, 1 Tbit/s of serving capacity.
- At a 90% byte hit ratio, origin egress drops from 400 to 40 Gbit/s. At typical cloud egress prices, that 360 Gbit/s saved is the business case.
- Index memory per node: 30 TB of mostly large files is about 2 million entries × ~300 bytes = 600 MB. The frequency sketch for 10 million keys at 4 bits × 4 rows is 20 MB.

### Local Development Scale

| Component | Size |
|-----------|------|
| Origin dataset | 452 objects, 416 MiB (440 small files, 7 large "models" of 8-64 MiB, 4 scan files of 48 MiB) |
| Cache nodes | 3, budget 64 MiB each in the demo (default 512 MiB), so pressure is visible |
| Origin proxy | 120 ms to first byte, 24 MiB/s per stream |
| Load | 8 workers, Zipf s≈1 over the catalog |

## High-Level Architecture

```
                      ┌──────────────────────── control plane ─────────────────────────┐
                      │  ACL service (PostgreSQL: namespaces, grants, acl_version)      │
                      │  Membership (etcd / Valkey heartbeats)   Metrics (Prometheus)   │
                      └────────────┬───────────────────────┬───────────────────────────┘
                                   │ ACL push + poll        │ heartbeats
┌──────────────┐   ┌──────────────┴────────┐   ┌───────────┴────────────────────────────────┐
│  Consumers   │──▶│ Router / client lib   │──▶│ Cache node (owner of hash(namespace/path)) │
│  (training   │   │ authenticate, hash    │   │  authorize → index → fill or serve         │
│   jobs, CI)  │◀──│ ring, failover order, │◀──│  NVMe: journal, objects/, tmp/             │
└──────────────┘   │ signed identity       │   │  single-flight fills, refcounted readers   │
                   └───────────────────────┘   └────────────────┬───────────────────────────┘
                                                                │ conditional GET (If-None-Match),
                                                                │ ≤ N concurrent per node
                                                     ┌──────────▼──────────┐
                                                     │ Origin (S3 / GCS)    │
                                                     │ objects + manifests  │
                                                     └──────────────────────┘
```

The router can be a client library linked into consumers (no extra hop) or a thin proxy tier (simpler for many languages). Either way the ring and the preference list are computed identically everywhere.

## Core Components

### Keys and metadata

The **cache key** is `namespace/path@etag`. The routing and single-flight key is `namespace/path`, never including the version, because the router and a cold node don't know the version before asking the origin. Keying entries by version is what lets an old and a new version coexist: a reader holding the old one is never affected by the new one.

Entry metadata, held in memory and journaled:

| Field | Meaning |
|-------|---------|
| `id` | `sha256(key)[0:24]-<random>`: the file name; a refill after eviction gets a new id, so a file name is never reused |
| `key`, `ns`, `path`, `etag` | Identity and version |
| `sha256`, `size` | Verified content hash and length |
| `state` | `filling` → `complete` → `evicting` → freed, or `filling` → `failed` |
| `admitted` | False when the admission filter rejected it: streamed to its readers from a temp file, then deleted |
| `refCount` | Readers currently streaming it |
| `pinned` | Exempt from pressure eviction |
| `superseded` | A newer version of the path is committed; first in line for eviction |
| `validatedAt`, `lastAccess`, `hits` | Freshness, recency, popularity |

### On-disk layout and the index

```
<data>/journal.log        append-only JSON lines: commit, evict, free, pin, supersede, touch
<data>/objects/ab/<id>    committed files; never written in place
<data>/tmp/<id>.part      fills in progress; every file here is an orphan after a crash
<data>/access.log         one line per served request
```

The index lives **in memory**, rebuilt at start from the journal plus a disk scan. The journal is the durable record, and the disk is reconciled against it. A commit record is appended and fsynced only after the file has been verified, fsynced and renamed into `objects/`. So a commit record always points at complete bytes. Access times are checkpointed in batches every few seconds, not per read. The journal is rewritten as a compact snapshot at every start (write `journal.log.compact`, fsync, rename).

**Recovery** after a crash (`node/recovery.ts`):

1. Delete everything in `tmp/`. Nothing half-written survives a restart.
2. Replay the journal; a torn last line is ignored.
3. An entry evicted but not freed (a reader held it when the node died) has no readers now: delete its file.
4. A committed entry whose file is missing or the wrong size is dropped.
5. A file in `objects/` that no live entry names was renamed but never journaled: delete it.
6. Rebuild the policy's recency order from the checkpointed access times.

Hashes aren't re-verified at start: a file reached `objects/` only after verification and fsync. A background scrubber would catch bit rot in production. In the e2e run, a restart with two orphaned temp files and one orphaned object recovered in 18 ms.

### The fill: verified streaming

```
origin ──▶ write chunk at offset ──▶ hash block ──▶ block == manifest[i]? ──▶ verifiedBytes += 1 MiB ──▶ wake readers
                                                         │ no
                                                         ▼
                                                   fail the fill: cut every reader, delete temp, next request retries
end of body: size == Content-Length == manifest.size, sha256 == X-Content-Sha256
          → fsync → rename tmp/<id>.part → objects/ab/<id> → fsync dir → journal commit (fsync) → complete
```

The origin publishes, next to each object, a **block manifest**: the SHA-256 of every 1 MiB block plus the whole-file hash, addressed by that hash. A fill checks each block as it lands, and `verifiedBytes` only advances past verified blocks. Readers following the fill never read past it. So a reader streaming a file still being downloaded is only ever handed bytes known to be right. A body spliced across two versions fails at the first spliced block, not after the whole download.

Two more guards close the remaining gaps:

- **The last byte is withheld** from streaming readers until the commit (rename and journal) is durable. A client can't receive a complete response for a fill that later fails, because the response has a `Content-Length` and the final byte only goes out after the commit.
- **Headers wait for the first verified bytes.** A fill that fails before any byte is verified gives its waiters a clean `502 FILL_FAILED`, not a truncated `200`. After bytes have gone out, the only honest signal left is to cut the connection, so a reader sees a short body and its HTTP client reports an error.

Without a manifest (an origin that doesn't publish one), streaming readers wait for the whole-file hash at commit; a file up to 1 MiB is a single block and always works that way.

### Single-flight and readers

Resolution for a request, after authorization:

1. A fill in progress for the path → join it (`COALESCED`). No origin call.
2. A complete current version within max-age → `HIT`.
3. Otherwise one **origin operation per path** (a promise in a map), conditional on the cached ETag:
   - `304` → `REVALIDATED`, freshness renewed;
   - `200` with a new ETag → start a fill keyed by the new version; the request that started it is `MISS`, all others that joined are `COALESCED`;
   - an origin failure → `STALE` if the namespace policy allows, else an error.

Every reader acquires a reference on the entry and opens **its own file descriptor**. It reads at its own pace, so a slow reader never slows the fill or other readers: the disk is the buffer. A reader that disconnects only releases its own reference. The fill is owned by the node, not by any request, so it continues for the others. A failed fill cuts every attached reader, removes itself from lookup, and the next request starts a new one.

A per-node semaphore caps concurrent origin downloads (16 by default). When a node dies and its keys move, the new owner's misses queue instead of all reaching the origin at once.

### Eviction and admission

Three layers work together:

1. **Watermarks.** Above the high watermark (90% of budget), the evictor removes victims until the low watermark (80%). It runs after every commit and every 2 s. It acts on *managed* bytes: complete entries plus admitted fills. Evicted-but-still-read bytes and rejected-but-still-streaming bytes leave on their own, so evicting useful files to make room for them would be a loss. The first live e2e run caught exactly that bug.
2. **Segmented LRU ordering.** New entries enter probation. A second hit promotes them to the protected segment (80% of the budget), whose overflow is demoted back to probation. Victims come from probation's LRU end first. Superseded versions are demoted to the front of the line.
3. **Size-aware TinyLFU admission.** Every request, hit or miss, increments a Count-Min sketch (4 rows, 4-bit counters, halved every 10×N samples) keyed by `namespace/path`, so a new version inherits its file's popularity. When a fill's size is known and space is needed, the policy lines up the victims SLRU would evict until they cover the size. It admits the file only if it is **more popular than every victim**. A file read once can't displace anything read twice. A file above a fraction of the budget is never admitted.

A rejected file still streams to its readers from a temp file (so concurrent readers still share one download) and is deleted when the last reader finishes.

Trace-driven comparison (`npm run sim`, 60,000 requests, 3,000 small + 40 large files, Zipf 0.9, 12 × 64 MiB scan at the midpoint, 256 MiB cache):

| Policy | Request hit | Byte hit | Request hit after scan | Hot set kept through scan |
|--------|-------------|----------|------------------------|---------------------------|
| LRU | 71.8% | 48.1% | 69.6% | 0% |
| SLRU | 77.3% | 52.6% | 78.1% | 98.5% |
| **TinyLFU + SLRU, each-victim rule (chosen)** | **84.1%** | **57.2%** | **87.4%** | **100%** |
| TinyLFU + SLRU, aggregate rule | 87.8% | 45.0% | 91.3% | 100% |

The aggregate rule (admit only if more popular than all victims combined) protects small files even harder and wins on request hit ratio, but popular large files almost never get in, so it loses to plain LRU on bytes. The each-victim rule wins both metrics at 128, 256 and 512 MiB. Request hit ratio is latency for most reads, and byte hit ratio is origin egress cost. A file cache in front of model weights has to care about both.

### Evicting a file in use

Evicting removes the entry from lookup at once, so new requests become fresh misses with a new file id. If nobody holds a reference, the file is deleted now. Otherwise the entry moves to `evicting`, its bytes move from resident to `pendingFreeBytes`, and the file stays at its path, untouched, until the last reader releases it. Files are never written in place or truncated: a new version is a new file, and a refill after eviction is a new file. A crash while an evicted file is being read is handled by recovery step 3.

### Mutable origin, revalidation and stale-if-error

Each namespace has `max_age_seconds` (serve without asking the origin) and `stale_if_error_seconds` (during an origin failure, serve a version stale by at most this much; 0 means never). Every response carries `X-Cache-Policy: max-age=…, stale-if-error=…`, and a stale response adds `X-Cache: STALE`, `X-Cache-Stale-Seconds`, `Warning: 111 - "Revalidation Failed"` and `X-Origin-Error`. The seeded policies: `tenant-a` 30 s / 600 s, `tenant-b` 30 s / never stale, `shared` 10 s / 120 s.

A client that must read one version across several Range requests sends `If-Match: "<etag>"`. The node serves that version while it is still cached, or answers `412` (a mutable origin can't return an old version).

### Authorization at the cache

The router authenticates the session and forwards an HMAC-signed identity (user, tenant, role, expiry 60 s). The node verifies it, then checks the namespace ACL against its **local snapshot** before it looks at the index. Hot bytes are never served to someone who can't read the namespace. Denials are logged and counted.

The snapshot is versioned by `acl_state.version` in PostgreSQL. Every grant or policy change bumps it in the same transaction and publishes it on a Valkey channel. Nodes reload on the message and also poll the version every second. A revocation therefore applies to new requests within the poll interval in the worst case (28 ms measured with pub/sub working). On reload the node re-checks every open stream and cuts those whose reader lost access. Listings (the objects browser, fill lists on the dashboard) are filtered by the same grants, because an index is a cache of names.

### Distribution: ring, failover and join

The router hashes `namespace/path` onto a ring with 128 virtual nodes per cache node. The **preference list** (owner, then distinct successors clockwise) is deterministic, so every router computes the same one. Membership comes from heartbeats (`fc:node:<id>`, 3 s TTL, written every second).

- **Node dies.** Connections to it are refused. The router marks it suspect locally for 3 s and sends the request to the next node in the preference list. Every router picks the same successor, so concurrent requests for a key still converge on one node and share one fill. Within the TTL, the node leaves every router's ring and its keys belong to that successor. In the e2e: 30 concurrent requests for 6 keys of a killed node, through 2 routers, made exactly 6 origin fetches.
- **Node joins.** It recovers its index from disk, then starts heartbeating. Routers add it to the ring and it takes about 1/N of the keys (32% measured with 3 nodes). Keys it held before the restart are hits again. New keys are misses that go to the origin, coalesced per key.
- **The window.** For up to one refresh interval, two routers can disagree about membership, so one key can be filled on two nodes once. That is a duplicate fetch, never a wrong byte. Production narrows it with node-side forwarding (a node that isn't the owner in its own view proxies to the owner) or leases.

Bounded-load consistent hashing (`ring.boundedOwner`, Mirrokni et al.) is implemented and off by default (`RING_BOUNDED_LOAD_EPSILON`). It spreads a hot key's overflow to the next node, at the price of a second copy and a second origin fetch, which breaks "one owner per key". It is worth turning on when one key's traffic exceeds a NIC.

## Database Schema

PostgreSQL holds who may read what. It never holds bytes or the per-node index.

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  tenant        TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE namespaces (
  name                   TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  display_name           TEXT NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  max_age_seconds        INTEGER NOT NULL DEFAULT 30 CHECK (max_age_seconds >= 0),
  stale_if_error_seconds INTEGER NOT NULL DEFAULT 0 CHECK (stale_if_error_seconds >= 0),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE namespace_grants (
  id             BIGSERIAL PRIMARY KEY,
  namespace      TEXT NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'tenant')),
  principal      TEXT NOT NULL,
  permission     TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read')),
  granted_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (namespace, principal_type, principal)
);
CREATE INDEX idx_grants_principal ON namespace_grants (principal_type, principal);

-- One row; bumped in the same transaction as every grant or policy change.
CREATE TABLE acl_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id         BIGSERIAL PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,       -- grant.add, grant.revoke, namespace.policy, entry.evict, origin.chaos …
  target     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

The node-local journal record for a committed entry:

```json
{"op":"commit","id":"9f2c…-a1b2c3d4","key":"tenant-a/models/encoder-v3.bin@5d41…","ns":"tenant-a","path":"models/encoder-v3.bin",
 "etag":"5d41…","sha256":"e3b0…","size":25165824,"createdAt":1796527005022,"validatedAt":1796527005022,"lastAccess":1796527005022,
 "pinned":false,"superseded":false}
```

## API Design

```
# Data path (router; session cookie)
GET  /api/v1/files/:ns/*path        Range, If-Match, If-None-Match supported
     → 200/206 bytes, X-Cache: HIT|MISS|COALESCED|REVALIDATED|STALE, X-Cache-Node, X-Cache-Route,
       X-Cache-Key, X-Cache-Policy, X-Cache-Admission, ETag, X-Content-Sha256, Age
     → 403 DENIED, 404, 412 VERSION_GONE, 416, 502 ORIGIN_UNAVAILABLE | FILL_FAILED, 503 NO_NODES

# People
POST /api/v1/auth/login | /logout       GET /api/v1/auth/me
GET  /api/v1/dashboard                   fleet totals, per node, ring, origin (fills filtered by your namespaces)
GET  /api/v1/entries?ns&state&node&q     objects browser (namespaces you can read)
GET  /api/v1/reads?limit                 access log (yours; admins see all)
GET  /api/v1/origin/objects?ns           origin listing with the owner node of each path
GET  /api/v1/namespaces                  policies (+ grants and per-node ACL versions for admins)
POST /api/v1/sim/run                     trace-driven policy comparison

# Admin
PATCH  /api/v1/admin/namespaces/:name              { maxAgeSeconds, staleIfErrorSeconds }
POST   /api/v1/admin/namespaces/:name/grants       { principalType, principal }
DELETE /api/v1/admin/namespaces/:name/grants/:id   → { aclVersion, boundMs }
POST   /api/v1/admin/entries/:node/:id/pin|unpin|evict
GET|POST /api/v1/admin/chaos                       origin switches, latency, bandwidth
POST   /api/v1/admin/origin/mutate                 { ns, path }: publish a new version
POST   /api/v1/admin/stats/reset                   new counter epoch on every node
GET    /api/v1/admin/audit

# Cache node (signed identity or internal token)
GET  /files/:ns/*path                    X-FC-Identity: <base64url claim>.<hmac>
GET  /internal/stats | /internal/entries | /internal/access-log?epoch
POST /internal/stats/reset | /internal/entries/:id/pin | /internal/entries/:id/evict

# Origin proxy (internal token only)
GET|HEAD /objects/*key   GET /manifests/:sha256   GET /list?prefix   GET /stat/*key
POST /mutate   GET|POST /chaos   GET /stats   POST /stats/reset
```

## Key Design Decisions

### 1. Block-verified streaming, not "verify at the end"

Readers must be able to stream from a fill in progress, or a 20 GB file makes every concurrent reader wait minutes. But a cache that streams unverified bytes can hand out the wrong file: a truncated download, an origin that changed the object mid-transfer, a proxy that mangled it. Verifying only at the end means a streaming reader may already have received bad bytes. Block manifests make each 1 MiB verifiable on its own, so streaming and correctness stop conflicting. The cost is a manifest the origin has to publish and a second hash pass, about 1 GB/s per core. Without manifests, the fallback is honest: readers wait for the whole-file hash.

### 2. Route by path, version in the key

Routing by `namespace/path` puts every version and every revalidation of a file on one owner, so cross-node single-flight needs no distributed lock: the ring is the lock. Keying entries by `path@etag` lets versions coexist, so a writer at the origin never changes bytes under a reader. The cost: a hot file's traffic lands on one node. Bounded-load hashing or a second-level replica set is the escape hatch.

### 3. Admission, not just eviction

Every eviction policy decides what to throw out. LRU and even SLRU still admit everything, so a scan of large files still churns them. Admission decides whether a file deserves space at all. The sketch costs a few bytes per key and remembers requests for files that aren't cached, which is exactly the information LRU throws away. The each-victim rule was chosen over the aggregate rule because it wins on bytes and requests together (simulation above).

### 4. Reference counts and no in-place writes

The alternative, deleting on eviction and letting readers fail, turns cache pressure into read errors at exactly the busiest moment. Unlinking an open file works on POSIX, but it hides the space from accounting. Here the space stays visible as `pendingFreeBytes` until the last reader is done. Never reusing a file name or writing in place means no reader can see a file change.

### 5. Authorization at the node, with a local snapshot

Checking only at the origin is useless once bytes are cached: the second reader never reaches the origin. Checking at the router alone isn't enough either, because a cache node reachable directly would serve anything, so nodes require a signed identity and decide for themselves. A synchronous ACL call per request would put the ACL service on the hot path. A versioned local snapshot with push plus poll gives a stated revocation bound (1 s) with zero per-request cost.

### 6. Stale-if-error as an explicit per-namespace policy

Serving stale during an outage is right for model weights, which are immutable in practice, and wrong for a revoked credential file or a compliance deletion. One global switch can't serve both. Making it a namespace property that every response announces turns an operational accident into a contract.

## Consistency and Idempotency

- **Reads are idempotent**, and the router retries a request on the next node only when the connection was refused before any response. A GET is safe to repeat.
- **Within a version, content is immutable**, and every served byte matches the version's hash. Across versions, freshness is bounded by `max-age`: a client may see the old version for up to `max-age` after the origin changed. Stale-if-error extends that bound only where the namespace allows, and says so in the response.
- **Monotonic per path on one node**: once a newer version commits, the older one is never "current" again unless the origin itself goes back to it.
- **Cross-node**: during membership changes, two nodes may briefly hold the same version. Both copies are verified, so this costs a duplicate fetch, never inconsistency.
- **Fills are exactly-once visible**: the journal commit is the visibility point, so a fill is either published once or not at all, and a retry after a crash refetches from zero.
- **Admin writes** (grants, policies) are single transactions that also bump the ACL version. A retried request either finds the grant already present (`ON CONFLICT DO NOTHING`) or gets 404 for a revoked id.

## Security / Auth

- Sessions: opaque cookie, session in Valkey, bcrypt passwords. Seed users `alice` (tenant-a), `bob` (tenant-b), `admin`.
- Router → node: HMAC-signed identity, 60 s expiry. A node rejects unsigned or tampered claims (401).
- Node → origin and operator → node: internal bearer token. The origin trusts only the cache fleet, so users can't bypass the cache's ACL by going to the origin.
- Paths are validated (no `..`, a restricted character set) before anything touches the disk or the origin.
- Admin actions are audited.

### Design Review Checklist

1. **Source of truth, and when is a write successful?** The origin is the source of truth for bytes and versions. PostgreSQL is the source of truth for grants and policies. A cache "write", a fill, succeeds when the verified file is renamed into place and its journal record is fsynced. A grant change succeeds at commit, and is in force on every node within one poll interval.
2. **Client retries after losing the response?** Reads are idempotent. A retry is a hit, joins the same fill, or starts a new fill if the first one failed. A retried revoke finds nothing (404); a retried grant is a no-op.
3. **Failure between two important steps?** Crash after writing the temp file but before the rename: recovery deletes the temp file. After the rename but before the journal append: recovery deletes the unjournaled object. After an evict record but before the free: recovery deletes the file. In every case the result is "not cached", never "cached and wrong".
4. **Required ordering or consistency?** Per version, the bytes must match the hash, which is strict. Per path, freshness is bounded by max-age, and stale serving is explicit. Across nodes no ordering is needed, because routing gives each key one owner and duplicates are harmless.
5. **Access with caches and indexes in the way?** Authorization runs on the node before the index is consulted, on every request, hit or miss. Listings and fill views are filtered by the same grants. Revocation cuts open streams.
6. **What breaks first at scale, and what's the evidence?** Origin egress during re-sharding: a node death sends its whole share of keys to the origin once. With 40 nodes × 30 TB, that is up to 750 GB per lost node, which is why per-node origin concurrency limits and peer handoff matter. The local run shows the mechanism at small scale: 30 concurrent requests for 6 moved keys made 6 origin fetches, with the semaphore queueing the rest. Second: one hot key's NIC, since routing gives a key one owner.

## Observability

- **Dashboard** (polled every 2 s): request and byte hit ratios, origin bytes saved, fills in flight with coalesced waiters, evictions by reason, admission rejections, disk used against budget with pending bytes, stale served and refused, per-node table, ring shares and events.
- **Prometheus** `/metrics` on every node (`filecache_requests{status}`, `filecache_bytes_served{status}`, `filecache_disk_bytes{kind}`, `filecache_evictions{reason}`, `filecache_origin{kind}`, `filecache_fills_in_flight`) and default process metrics on the API.
- **Access log** per node, one JSON line per request with the cache status, bytes, policy header and stale age. The live e2e recomputes the dashboard's hit ratios from these files and they match exactly.
- **Structured logs** (pino) for fills failed, recovery results, ACL reloads.

## Failure Handling

### Successful execution trace: four readers, one slow fill

1. Alice requests `shared/models/base-weights.bin`. The router authenticates her session, hashes `shared/models/base-weights.bin`, and forwards to the owner, node-2, with a signed identity.
2. node-2 verifies the signature, checks the `shared` grant for tenant-a in its ACL snapshot (v7), and increments the sketch.
3. No fill in progress, no cached version. It starts the path's origin operation: acquires a download slot, sends `GET` without `If-None-Match`.
4. The origin answers 200 with `ETag`, `Content-Length: 67108864` and `X-Content-Sha256`. node-2 creates entry `…@etag` in `filling`, asks the policy whether to admit 64 MiB, and fetches the manifest.
5. Bob's request for the same path arrives at the other router, which computes the same owner. node-2 finds the fill in progress, so Bob is `COALESCED`. Two more readers join.
6. Each 1 MiB block is written to `tmp/<id>.part`, hashed, compared to the manifest; `verifiedBytes` advances and wakes the readers. Each reader sends headers once the first block is verified, then streams from its own file descriptor at its own speed.
7. At the end: size and whole-file hash match, fsync, rename into `objects/`, journal commit fsynced. The last byte goes out to every reader. The dashboard shows one fill with `+3` coalesced and one origin fetch.

### Failed execution trace: the origin changes the object mid-download

1. node-1 is filling `tenant-b/models/classifier.bin` for bob. 12 blocks are verified and streamed.
2. The origin writes a new version. The rest of the body comes from the new object.
3. Block 12 hashes to a value that isn't `manifest[12]`. The fill throws `block 12 hash mismatch`.
4. node-1 destroys the origin request, marks the fill `failed`, removes it from lookup, and releases its download slot and reserved bytes.
5. Bob's response is cut before its last byte. His client reports a short body and never treats it as complete. A waiter that had no verified bytes yet gets `502 FILL_FAILED`.
6. The temp file is deleted when the last reader lets go. Nothing about the failed version is in the journal.
7. Bob retries. The origin returns 200 with the new ETag, a new fill starts, and the bytes verify against the new manifest.

### Other failures

| Failure | Behaviour |
|---------|-----------|
| Origin down, entry cached | Stale within the namespace's window, with headers; else 502 with `staleAvailable` |
| Origin down, cold | 502 |
| Truncated body / wrong length | Fill fails (short body, manifest size mismatch, or hash); waiters cut or 502; next request retries |
| Node crash mid-fill | Router fails over to the successor; on restart recovery deletes temp files and serves only committed files |
| Node unreachable | Suspected for 3 s by the router; dropped from the ring after the heartbeat TTL |
| PostgreSQL down | Nodes keep the last ACL snapshot; it can't be older than the last change the API managed to commit |
| Valkey down | Sessions fail (sign-in impossible); nodes keep polling PostgreSQL for ACL versions; membership freezes at the last view |
| Disk full | The write fails; the fill fails cleanly; nothing is published |

## Scalability Considerations

- **More nodes**: consistent hashing moves 1/N of keys per change. Add nodes before the working set outgrows the fleet, and drain nodes (stop heartbeating, keep serving in-flight readers) instead of killing them.
- **Peer handoff**: a joining node or a successor fetches from the previous owner (still up during a drain) before the origin, which removes the re-sharding egress spike.
- **Hot keys**: bounded-load routing or replicating the hottest keys to k nodes, with one fill leader per key.
- **Two tiers**: a local cache on each consumer host (the left column of the overview table) in front of the shared fleet. The local tier absorbs repeated reads by one job; the fleet absorbs cross-job sharing.
- **Index size**: millions of entries fit in memory. Billions of small objects would need a log-structured on-disk index (RocksDB) and packing small files into larger segments to save inodes.
- **Range-first fills** for huge files: fetch in chunk-sized pieces keyed `path@etag#chunk` so a reader of the end of a 20 GB file doesn't wait for the beginning. Each chunk is verifiable against the manifest.

## Trade-offs Summary

| Decision | Chosen | Alternative | Rationale |
|----------|--------|-------------|-----------|
| Streaming verification | 1 MiB block manifest, last byte withheld | Whole-file hash at the end | Readers stream without ever receiving unverified bytes |
| Routing key | `namespace/path` | `path@etag` | Versions and revalidations share an owner; single-flight without locks |
| Admission | Size-aware TinyLFU, each-victim rule | Admit everything / aggregate rule | Wins request and byte hit ratio together; resists scans |
| Eviction order | Segmented LRU | Plain LRU | One-hit files churn probation, not the protected set |
| In-use eviction | Refcount, defer delete, account as pending | Unlink and rely on POSIX | No read errors under pressure; space stays visible |
| Watermark input | Managed bytes (resident + admitted fills) | All disk bytes | Never evict useful files for space that frees itself |
| Index | In memory + append-only journal + disk scan | Embedded database | Few entries, simple recovery rules, cheap snapshot |
| Freshness | max-age + If-None-Match | TTL only / always revalidate | 304s are cheap; changes visible within max-age |
| Stale during outage | Per-namespace stale-if-error | Global switch | Weights may be stale; credentials and deletions may not |
| Authorization | At the node, local versioned snapshot | Origin only / per-request ACL call | Hot bytes protected; 1 s revocation bound; no hot-path dependency |
| Membership | Heartbeats with TTL + local suspicion | Consensus (Raft) | Seconds of disagreement cost a duplicate fetch, not correctness |
| Bounded load | Implemented, off by default | Always on | It breaks "one owner per key", the basis of cross-node single-flight |

## Implementation Notes

The local stack: PostgreSQL, Valkey and MinIO in Docker; Node.js + Express processes for two API routers, an origin proxy and three cache nodes; React frontend.

### Production-grade patterns actually implemented

- **Verified atomic fills** (`backend/src/node/fill.ts`): temp file, per-block hash against the manifest, whole-file hash and size, fsync, rename, directory fsync, journal fsync. Readers follow `readableBytes`, which is verified bytes minus the final byte until commit:

  ```ts
  get readableBytes(): number {
    if (this.state === 'committed') return this.entry.size
    return Math.min(this.verifiedBytes, Math.max(0, this.entry.size - 1))
  }
  ```

- **Single-flight per path** (`node/cache-node.ts`, `resolve`/`originOp`) and a per-node origin semaphore (`node/semaphore.ts`).
- **Refcounted eviction and byte accounting** (`node/store.ts`): resident, filling, pending-free and transient bytes, watermarks over managed bytes, pins.
- **Journal and crash recovery** (`node/journal.ts`, `node/recovery.ts`).
- **Policies shared with the simulator** (`policy/`, `sim/`): LRU, SLRU, size-aware TinyLFU with two admission rules.
- **Revalidation, If-Match, stale-if-error** (`node/cache-node.ts`).
- **ACL snapshot with push plus poll, stream revocation** (`node/acl.ts`, `node/acl-pg.ts`); signed identities (`shared/identity.ts`).
- **Consistent hashing, deterministic failover, suspicion, bounded load** (`ring/ring.ts`, `api/services/router.ts`).
- **Observability**: prom-client metrics per node, pino logs, per-node access logs, the dashboard.
- **Chaos**: armed-count origin switches (500, truncate, wrong length, ETag change mid-download, outage), latency and bandwidth (`origin/chaos.ts`, `origin/app.ts`).

### What was simplified or substituted

- **MinIO behind a local proxy** stands in for S3. The proxy adds the latency, bandwidth cap, faults, and the manifest endpoint a real origin wouldn't have. Production would publish manifests at upload time (or use a content-addressed store that already has chunk hashes).
- **Valkey heartbeats** stand in for etcd or a service mesh's membership.
- **The router is a proxy** inside the API service, not a client library.
- **A rejected (bypass) fill still writes a temp file**, so concurrent readers can share it. Its bytes aren't capped locally; production would cap the staging space or stream bypass fills through memory.
- **The demo budget is 64 MiB per node** (default 512 MiB) so pressure and admission are visible with a 416 MiB dataset.
- **Session auth** instead of service identities (mTLS, workload identity).

### What was omitted

- Multi-region, peer handoff on join, replication of hot keys, chunked Range-first fills.
- A background hash scrubber for bit rot.
- Kubernetes, autoscaling, real NVMe tuning (`O_DIRECT`, `fallocate`, I/O scheduling).
- Quotas per tenant inside a node's budget.
