# File Cache — System Design Answer (Full-Stack Focus)

*Full-stack interview · 45 minutes · Clarify local vs distributed → Requirements → Architecture → Data model → Fill path end to end → Eviction → Freshness and ACLs → Distribution → Console → Deep dives → Traces → Scale*

> "The first thing I'd pin down is whether this is a cache on one host or a shared tier in front of the origin, because the prompt doesn't say. On one host, single-flight is a map in the process and a crash is the only failure. In a fleet, single-flight has to come from routing, nodes die and join, and tenants share hot bytes. I'll build a cache node that is a complete local cache, then put several behind consistent hashing, so the answer covers both. The trap is answering with an LRU hash map and a linked list. That's one component of what is really a storage service: half-written downloads, concurrent readers, files evicted while being read, an origin that changes, and authorization in front of shared bytes. I want one rule to run through the whole stack: a byte reaches a client only after it has been verified as part of the version it claims to be. The client and the console should make that rule visible rather than hide it."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Clarify and requirements | ~5 min | Local vs distributed; whole files; correctness first |
| Architecture and data model | ~6 min | Router, nodes with disk, origin, ACL service; entry keyed by version |
| Fill path end to end | ~7 min | Single-flight, verified streaming, atomic commit, reader contract |
| Eviction, freshness, ACLs | ~7 min | Admission + SLRU, refcounts, stale-if-error, ACL at the node |
| Distribution and console | ~6 min | Route by path; console views filtered by grants |
| Deep dives | ~8 min | Verified streaming; admission rule; crash recovery |
| Traces, checklist, scale | ~6 min | One success, one failure; what breaks first |

---

## 🎯 Requirements and Scope (~5 min)

### Clarifying questions

| Question | Assumption |
|----------|------------|
| **Local or distributed?** | Both: the node is a local cache; the fleet adds a ring |
| What files? | 80% under 1 MB, 98% of bytes in 100 MB-20 GB files (weights, datasets) |
| Mutable origin? | Yes, with ETags |
| Tenants? | Yes; namespace ACLs |
| Stale during outages? | A per-namespace decision |
| Who watches it? | Operators (everything) and tenant users (their namespaces) |

| | Local | Distributed |
|---|---|---|
| Single-flight | Map of fills in the process | Route each key to one owner |
| Failure | Process crash → journal recovery | Node death → successor takes its keys |
| Authorization | Often trusted | At every node |

### Functional requirements

1. Stream whole files with Range support; concurrent misses share one download that readers can follow.
2. Verify size and hash before anything is visible as complete; a failed download fails its waiters, the next request retries.
3. Byte budget with watermarks; size-aware admission so a huge file can't flush the small hot set.
4. Refcounted eviction: never truncate under a reader; pinned entries exempt.
5. ETag revalidation; versions coexist; stale-if-error per namespace, announced in headers.
6. ACL checked at the cache on every request; revocation within a second.
7. Consistent hashing; no origin stampede on node death; a joining node takes its share.
8. A console: both hit ratios, fills and waiters, evictions by reason, disk vs budget, per-node stats, objects, reads, policy comparison, chaos, ACLs.

### Non-functional requirements

| Property | Target |
|----------|--------|
| Correctness | Zero served bytes that don't match the version hash |
| Hit latency | p99 < 5 ms to first byte |
| Origin load | ≤ 1 fetch per version per owner |
| Revocation | ≤ 1 s, open streams cut |
| Console freshness | ≤ 2-3 s |

> "Capacity: 40 nodes with 30 TB NVMe and 25 Gbit/s each serve 1 Tbit/s from a 1.2 PB cache. At a 90% byte hit ratio, origin egress drops from 400 to 40 Gbit/s. The index is about two million entries per node, roughly 600 MB in memory, so no embedded database."

### Capacity

| Quantity | Production | Local |
|----------|------------|-------|
| Hot working set | 40 TB | ~420 MB dataset |
| Cache capacity | 40 nodes × 30 TB | 3 nodes × 64 MiB (demo) |
| Peak egress to consumers | 400 Gbit/s | a few hundred MB/s |
| Origin egress at 90% byte hit | 40 Gbit/s | tens of MB/s |
| Index per node | ~2 M entries, ~600 MB | a few hundred entries |
| Console polls | ~1,000 node calls/s from 50 tabs | ~2/s |

---

## 🏗️ High-Level Architecture (~3 min)

```
┌───────────────┐  ┌──────────────┐
│ Jobs (reader  │  │ Browser      │
│ client lib)   │  │ console      │
└──────┬────────┘  └──────┬───────┘
       │ /files (Range,    │ /dashboard /entries /reads /namespaces /admin/*
       │ If-Match)         │
       ▼                   ▼
┌───────────────────────────────────────────────┐      ┌───────────────────────┐
│ Router API ×2: session auth, hash ring,       │◀────▶│ Valkey: sessions,     │
│ failover, signed identity, fan-out views      │      │ heartbeats, ACL pings │
└──────┬───────────────────────────┬────────────┘      └───────────────────────┘
       ▼                           ▼
┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐   ┌──────────────────┐
│ node-1 (disk)   │  │ node-2 (disk)   │  │ node-3 (disk)   │──▶│ Origin proxy →   │
│ authorize·index │  │ journal·objects │  │ tmp·fills       │   │ MinIO (S3)       │
└────────┬────────┘  └─────────────────┘  └─────────────────┘   └──────────────────┘
         └──── ACL snapshot ◀── PostgreSQL (namespaces, grants, acl_version)
```

---

## 💾 Data Model (~3 min)

| Store | Contents | Notes |
|-------|----------|-------|
| Node memory + journal | Entries: key `ns/path@etag`, id, size, sha256, state, admitted, refCount, pinned, superseded, validatedAt, lastAccess | Journal: commit, evict, free, pin, supersede, touch |
| Node disk | `objects/ab/<id>` committed, `tmp/<id>.part` in progress, `access.log` | Files never written in place |
| PostgreSQL | namespaces (max_age, stale_if_error), namespace_grants (user or tenant), acl_state (version), users, audit_log | Version bumped with every change |
| Valkey | Sessions, node heartbeats (3 s TTL), ACL change channel | Nothing authoritative |
| Origin | Objects with an ETag and a content hash; block manifests by hash | Source of truth for bytes |

| Endpoint | Purpose |
|----------|---------|
| `GET /api/v1/files/:ns/*path` | Data path; returns `X-Cache`, `X-Cache-Policy`, `ETag`, `X-Content-Sha256` |
| `GET /api/v1/dashboard`, `/entries`, `/reads`, `/namespaces` | Console views, filtered by the caller's grants |
| `POST /api/v1/admin/entries/:node/:id/pin\|unpin\|evict` | Admin actions |
| `PATCH/POST/DELETE /api/v1/admin/namespaces/...` | Policy and grants |
| `POST /api/v1/sim/run` | Policy comparison |

---

## 📥 The Fill Path, End to End (~7 min)

1. **Client** sends `GET /files/shared/models/base-weights.bin`. The library will treat a short body as failure.
2. **Router** authenticates the session, hashes `shared/models/base-weights.bin`, and forwards to the owner with an HMAC-signed identity.
3. **Node** verifies the identity and checks the ACL snapshot before the index, then counts the request in the frequency sketch.
4. **Resolution**: a fill in progress → join it (COALESCED). A fresh complete version → HIT. Otherwise one origin operation per path, conditional on the cached ETag: 304 REVALIDATED, 200 a new fill (MISS, joiners COALESCED), failure STALE if allowed.
5. **Fill**: write to `tmp/<id>.part`; hash each 1 MiB block against the origin's manifest; advance `verifiedBytes`; at the end check size and whole-file hash, fsync, rename into `objects/`, journal commit fsynced.
6. **Readers**: each has its own descriptor and reads up to `verifiedBytes` at its own pace. Headers go out once the first block is verified. The last byte is withheld until commit. A disconnecting reader releases only itself. A failed fill cuts everyone and disappears.
7. **Console**: the dashboard's fills table shows the row with written vs verified progress, readers and coalesced waiters. The reads log gets one MISS and N COALESCED.

> "Single-flight is keyed by path, because on a cold miss no one knows the ETag yet. Entries are keyed by path plus ETag, so a new version never touches readers of the old one."

### The same path as a timeline

```
client        router            node (owner)                         origin
  │ GET ───────▶│ auth, hash ──────▶│ verify identity, ACL, sketch++     │
  │             │                   │ no fill, not fresh → origin op ───▶│ GET (If-None-Match)
  │             │                   │◀────────────── 200 ETag, length, hash
  │             │                   │ admit? reserve · fetch manifest ──▶│
  │             │                   │ block 0 ok → headers ◀─────────────│ bytes
  │◀────────────│◀── 200, verified bytes as blocks pass                  │
  │ (2nd client joins: COALESCED, own descriptor, own pace)             │
  │             │                   │ end: size+hash ok, fsync, rename, journal
  │◀── last byte│◀──────────────────│ committed                          │
```

---

## 🗑️ Eviction, Freshness and Authorization (~7 min)

### Eviction and admission

- **Watermarks**: above 90% of budget, evict to 80%, counting managed bytes (complete plus admitted fills). Bytes still held by readers of evicted files, and rejected files still streaming, free themselves.
- **SLRU**: probation, then protected after a second hit; victims from probation first; superseded versions first in line.
- **Size-aware TinyLFU admission**: a sketch counts every request per path; a file enters only if it is more popular than every victim it would displace. Scanned files stream through and are deleted afterwards.
- **Refcounts**: eviction removes an entry from lookup immediately; the file stays until its last reader finishes; its bytes are counted as pending free (amber on the dashboard bar). Pinned entries are exempt.

### Freshness

| Namespace | max-age | stale-if-error |
|-----------|---------|----------------|
| tenant-a | 30 s | 600 s |
| tenant-b | 30 s | never |
| shared | 10 s | 120 s |

Every response carries `X-Cache-Policy`. A stale one adds `X-Cache: STALE`, `X-Cache-Stale-Seconds` and `Warning: 111`. A refused one is a 502 with `staleAvailable: true`. `If-Match` pins a version across Range reads, or returns 412.

### Authorization

The node checks a local ACL snapshot versioned in PostgreSQL. A change bumps the version, publishes it on Valkey, and nodes also poll every second. Measured in the live run: 11-28 ms. On reload, open streams that lost access are cut. The console's listings use the same grants on the server, so tenant-b's browser never receives tenant-a's file names.

---

## 🌐 Distribution and the Console (~6 min)

### Ring

- 128 virtual nodes per node, key `namespace/path`, heartbeats with a 3 s TTL.
- **Death**: the router gets a refused connection, suspects the node for 3 s, and uses the next node in the deterministic preference list. All routers agree on it, so concurrent requests still meet on one node. Live: 30 concurrent requests for 6 moved keys, through 2 routers, made 6 origin fetches.
- **Join**: the node recovers its index and starts heartbeating. It takes about a third of the keys (32% measured), and its old keys are hits again.

### Console

| Page | Shows |
|------|-------|
| Dashboard | Request and byte hit ratios, origin bytes saved, fills in flight + coalesced, stale/denied, disk vs budget; evictions by reason; ring and origin; per-node rows |
| Objects | Every version: state, refs, pinned, segment, frequency, size, last access; notable entries first; admin pin/evict |
| Reads | Merged access logs with cache status, policy header, stale age, denials; "try a read" |
| Policies | Simulator: LRU vs SLRU vs TinyLFU on a Zipf + scan trace |
| Chaos | Armed faults, origin speed, publish a new version |
| Namespaces | Policies, grants, audit, ACL version per node |

> "The console polls one aggregated endpoint every two seconds instead of holding a stream per node. Fills last seconds to minutes, and a dead node becomes a 'down' row instead of a hung page."

### Security and observability in one place

| Concern | How |
|---------|-----|
| Who you are | Session cookie at the router; HMAC-signed identity (60 s) to the node |
| What you may read | Node-local ACL snapshot, versioned; same grants filter console listings |
| Bypassing the cache | The origin only accepts the fleet's internal token |
| Path abuse | Strict path validation before disk or origin access |
| Audit | Grants, policy edits, pins, evictions and chaos actions are logged |
| Metrics | Per-node Prometheus gauges: requests and bytes by cache status, disk by kind, evictions by reason, origin traffic, fills in flight |
| Access logs | One JSON line per request; the dashboard's ratios recompute exactly from them |

---

## 🔧 Deep Dives (~8 min)

### Deep dive 1: Verified streaming, across the stack

**Decision.** Nodes stream only bytes from blocks verified against the origin's manifest, withhold the last byte until the commit is durable, and send headers only after the first verified block. The client library treats a short body as failure. The console shows verified progress, not downloaded progress.

**Why it works.** Readers of a cold 20 GB file get data minutes before the download ends, and every byte they get is correct for the version in the ETag. If the origin truncates, sends a wrong length, or changes the object mid-transfer, the fill fails at the first bad block. Readers who got nothing yet see a clean 502, and readers mid-stream see a cut connection their library rejects. In the live run, an ETag change mid-download was caught by a block hash, and the retry served the new version. The console shows the same truth: a fill that fails turns into "failed: block-hash" instead of a bar that reached 100%.

**Why the alternatives fail.** Streaming unverified bytes can hand a job half of one version and half of another with a valid length, which no client check can catch. Verifying only at the end and making readers wait turns a cache into a queue on every cold large file.

**What I give up.** The origin must publish block manifests, or readers wait for the whole-file hash. Hashing costs CPU, and the client library has a contract every job must use.

### Deep dive 2: Admission, and proving the choice

**Decision.** SLRU ordering with a size-aware TinyLFU admission filter using the each-victim rule, plus a console page that replays a trace through the same classes.

**Why it works.** On a Zipf trace with a 12 × 64 MiB scan and a 256 MiB cache: LRU 71.8% request / 48.1% byte hit and 0% of the hot set kept; SLRU 77.3 / 52.6 and 98.5%; TinyLFU each-victim 84.1 / 57.2 and 100%. Against the live cluster, a dedicated LRU node kept 0% of a 120-file hot set through a 4 × 48 MiB scan, and the TinyLFU node kept 100% and refused three scan files at admission.

**Why the alternatives fail.** LRU evicts exactly the files read before the scan. SLRU still admits every scanned file and, with a big enough scan, flushes probation and then demotes protected files. The aggregate rule ("more popular than all victims combined") has the best request hit ratio (87.8%) and the worst byte ratio (45.0%), because popular large files never get in, and bytes are the egress bill.

**What I give up.** New popular files are rejected until their count passes their victims', which costs a few early misses. Frequency per path, not per version, softens this for new versions. The sketch is lost on restart.

### Deep dive 3: Crash recovery and in-use eviction

**Decision.** Index in memory, append-only journal, files never written in place, a reconciliation scan at start, refcounted deletes.

**Why it works.** Half-written bytes live only in `tmp/`, which recovery empties. A file reaches `objects/` only after verification and fsync, and becomes indexed only after its commit record is fsynced. An object without a record is deleted, and an evicted file whose free record is missing is deleted. Live: a node killed mid-fill and restarted with planted orphans removed two temp files and one orphan in 14 ms, kept every committed entry, and refetched the interrupted file in full. Refcounts mean pressure never breaks a reader: in the e2e, a 32 MiB file evicted mid-read finished intact, took no new readers, and its space was freed after.

**Why the alternatives fail.** Writing in place lets readers see bytes change. Unlinking evicted files hides used space. Failing readers on eviction turns load into errors at peak.

**What I give up.** Disk can exceed the budget by bytes held by readers (shown as pending free). Recovery doesn't re-hash files, so bit rot needs a scrubber.

---

## 📜 Execution Traces (~3 min)

### Successful trace: a coalesced slow fill, seen from both sides

1. Alice's job requests `shared/models/base-weights.bin`. The router forwards to node-1 with her signed identity.
2. node-1 allows tenant-a on `shared`, starts the origin GET, gets a 64 MiB 200 with ETag and hash, rejects it at admission (too big to keep), and fetches the manifest.
3. Bob and two more readers arrive through both routers and coalesce onto the fill.
4. Blocks verify; each reader streams at its own pace; the console row shows 4 readers, +3, bypass, a verified bar advancing.
5. The fill commits; readers get the last byte; the temp file is deleted when the last reader finishes (it was never admitted). The origin shows one body fetch.

### Failed trace: Bob reads a hot tenant-a file

1. Alice has read `tenant-a/configs/file-0001.bin` many times; it's a HIT on node-2.
2. Bob requests it. The router authenticates him and forwards with his identity, because routing doesn't decide access.
3. node-2 checks its ACL snapshot before the index: tenant-b has no grant on `tenant-a`. It returns 403, `X-Cache: DENIED`, and a JSON error with no file bytes.
4. The access log records the denial. Bob's reads page shows it, and Alice's doesn't. The admin's dashboard counts it.
5. Bob's client library treats 403 as final and doesn't retry.

---

## ✅ Design Review Checklist (~1 min)

| Question | Answer |
|----------|--------|
| Source of truth; successful write? | Origin for bytes, PostgreSQL for grants. A fill succeeds when the verified file is renamed and the commit record fsynced; the console shows it after the next poll |
| Retry after losing the response? | Reads are idempotent; admin actions idempotent in effect |
| Failure between steps? | Temp without rename, rename without journal, evict without free: recovery deletes the file. "Not cached", never wrong |
| Required consistency? | Strict per version; bounded by max-age per path; If-Match for multi-request reads; none across nodes |
| Access with caches and indexes? | Node checks before the index; console listings filtered on the server; revocation cuts open streams |
| What breaks first? | Origin egress on node loss and hot keys on one owner; in the UI, the dashboard fan-out per poll |

---

## ❓ Follow-ups the Answer Must Handle

- **"Only one machine?"** Drop the ring and the signed identity. The node is unchanged: in-process single-flight, journal recovery, the same console with one node.
- **"The origin publishes no manifests?"** Readers wait for the whole-file hash; correct, slower on cold large files.
- **"A job reads a changing file with many Range requests?"** `If-Match` with the first ETag: the old version while cached, else 412, never a mix.
- **"Two routers disagree about membership?"** For up to a second a version may be fetched twice, once per node. That's a duplicate, not an inconsistency.
- **"Disk full mid-fill?"** The write fails, the fill fails cleanly, nothing is published.
- **"How does a tenant know they got stale data?"** `X-Cache: STALE` plus the stale age and the policy header; the reads page shows the same.

---

## 🚨 Failure Handling (~1 min)

| Failure | Backend | What the console shows |
|---------|---------|------------------------|
| Origin down, file cached | STALE within policy, else 502 | Stale/denied tile, amber rows in reads |
| Truncated or spliced body | Fill fails at the size or block check | Fill row "failed: block-hash"; next fill as a new row |
| Node crash | Failover to successor; recovery on restart | Node row "down", ring events, recovery counts |
| Revocation | Snapshot reload, open streams cut | ACL chips per node turn to the new version |
| API poll error | n/a | Rose note above the last good data |

---

## 🧪 How I'd Verify It (~1 min)

| Property | Test |
|----------|------|
| Single-flight | N concurrent misses → exactly one origin fetch, 1 MISS + (N-1) COALESCED |
| Streaming correctness | Range reads answered before the fill ends, bytes equal to the verified file |
| Verification | Armed truncate, wrong length and mid-download ETag change → no complete wrong body; retry succeeds |
| Scan resistance | Same scan on an LRU node and a TinyLFU node; hot-set hits after the scan |
| In-use eviction | Evict under a slow reader: reader finishes intact, no new readers, space freed after |
| Recovery | SIGKILL mid-fill plus planted orphans; restart serves only committed files |
| Ring | Kill the owner under concurrent load: one origin fetch per moved key; join takes ~1/N |
| Dashboard truth | Recompute hit ratios from access logs; must match exactly |

---

## 📈 What Breaks First and How It Scales (~2 min)

1. **Re-sharding egress**: drain instead of kill, peer handoff, per-node origin concurrency limits (built in).
2. **Hot keys**: bounded-load routing (implemented, off) or k replicas with one fill leader.
3. **Huge files**: chunked fills keyed by chunk, each verifiable against the manifest.
4. **Console fan-out**: cache the aggregate for one poll, or read from Prometheus.
5. **Listings**: server-side pagination on nodes, virtualized tables.

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Streaming correctness | Block manifest + withheld last byte | Verify at end | Readers stream only verified bytes |
| Single-flight | Per path; routing by path | Distributed lock | No lock service on the hot path |
| Admission | TinyLFU, each-victim | Admit all / aggregate | Best on both ratios; scan-proof |
| In-use eviction | Refcount + pending accounting | Unlink / fail readers | No errors, honest disk numbers |
| Stale | Per-namespace policy in headers | Global switch | Data differs in what staleness costs |
| ACLs | Node-local versioned snapshot | Origin-only / per-request RPC | Protects hot bytes; 1 s bound |
| Console updates | Polling an aggregate | Streams per node | Simple, robust, test-friendly |
| Console isolation | Server-side filtering | Client-side | Names never reach other tenants |

---

## 📝 Wrap-up (~1 min)

> "Clarify local versus distributed first, then build one node that is a complete local cache and put a ring in front of it. Verify before serving, and never change a file under a reader. Admit by popularity, evict by refcount, revalidate by ETag, and let each namespace choose its staleness. Check access at the node before the index. Then make all of that visible: verified progress, coalesced waiters, eviction reasons, both hit ratios, filtered to what each person may see."

### How the local implementation compares

| Production | Local |
|------------|-------|
| S3 with manifests published at upload | MinIO behind an origin proxy that publishes manifests and injects faults |
| etcd membership | Valkey heartbeats with a 3 s TTL |
| Router tier or client library | Router inside the API service (two instances) |
| 30 TB NVMe per node | A data directory per node, 64 MiB budget in the demo (512 MiB default) |
| Service identities | Session cookies at the router, HMAC identity to nodes |

Three Express cache nodes on local disk, two API routers, an origin proxy over MinIO with armed faults, PostgreSQL and Valkey; React console with seven pages. A live end-to-end script runs 101 checks against the real stack, covering every behaviour above. Simplified: the proxy publishes manifests; heartbeats in Valkey instead of etcd; 64 MiB per node in the demo; no peer handoff, chunked fills or scrubber.
