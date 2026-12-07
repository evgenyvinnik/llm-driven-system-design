# File Cache — System Design Answer (Backend Focus)

*Backend engineer interview · 45 minutes · Clarify local vs distributed → Requirements → Architecture → Data model → Fills → Eviction → Freshness → Authorization → Distribution → Deep dives → Traces → Scale*

> "My first question has to be: is this a cache on one machine, or a shared tier in front of the origin for a whole fleet? The prompt doesn't say, and it changes where single-flight lives, who can read what, and what fails. My plan is to design one cache node that is a complete local cache, then put several behind consistent hashing for the distributed case. The node doesn't change; only the layer in front does. I also want to avoid the classic trap. An LRU hash map with a linked list is maybe ten percent of this problem. The other ninety percent is a storage service. What's on disk while a download is half done? Who else is waiting for it? What happens to a reader when its file gets evicted? What does 'fresh' mean when the origin can change? And who is allowed to read bytes that are already hot? One sentence carries this answer: a byte is served only after it has been verified against the version it claims to be, and the version a reader starts with is the version it finishes with."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Clarify and scope | ~5 min | Local vs distributed decided explicitly; whole files, not key-values |
| Architecture and data model | ~6 min | Node = complete local cache; ring in front; origin and ACL service behind |
| Fills | ~6 min | Single-flight per path, temp file, block-verified streaming, atomic commit |
| Eviction and admission | ~5 min | Byte watermarks, SLRU, size-aware TinyLFU; refcounted deletes |
| Freshness and authorization | ~5 min | ETag revalidation, per-namespace stale-if-error, ACL at the node |
| Distribution | ~4 min | Route by path; deterministic failover; no origin stampede |
| Deep dives | ~9 min | Streaming without unverified bytes; admission rule; crash recovery |
| Traces, checklist, scale | ~5 min | One success, one failure; what breaks first |

---

## 🎯 Requirements and Scope (~5 min)

### Clarifying questions (and the answers I'll assume)

| Question | Why it matters | Assumption |
|----------|----------------|------------|
| **Local or distributed?** | Single-flight, failure unit, authorization all change | Both: a node is a local cache; a fleet of nodes shares the key space |
| What files? | Size distribution drives eviction | Model weights, datasets, layers: 80% of files < 1 MB, 98% of bytes in files of 100 MB-20 GB |
| Can the origin change a file? | Freshness and versioning | Yes, in place; it exposes an ETag |
| Who reads? | Authorization | Many tenants share the fleet; each namespace has an ACL |
| What does "incorrect" mean? | Verification | Any byte that doesn't match the version's hash, including a truncated file |
| Is stale acceptable during an outage? | Availability vs correctness | Depends on the data: a per-namespace policy |

> "If the interviewer says 'local only', I drop the ring and the signed identity, and authorization may be trusted. Everything inside the node stays. If they say 'distributed', the node is the same and I add routing and membership."

| | Local cache | Distributed cache |
|---|---|---|
| Single-flight | In-process map of fills | Every key routed to one owner, which coalesces |
| Failure unit | The process; recover from the journal | A node; its keys move to a successor |
| Authorization | Often trusted | Mandatory, at the node |
| What breaks first | Disk size and write bandwidth | Origin egress during re-sharding; hot keys |

### Functional requirements

1. `GET /files/{namespace}/{path}`, with Range support, returns the current version.
2. Concurrent misses share one origin download; readers stream from it, including Range reads of bytes already there.
3. Nothing is visible as complete until size and hash are verified; a failed download fails its waiters, and the next request retries.
4. A byte budget with watermarks; one enormous file can't push out thousands of useful small ones.
5. Evicting a file in use never truncates it; pinned files are exempt.
6. ETag revalidation; versions coexist; stale-if-error is a per-namespace policy shown in headers.
7. ACL check on every request at the cache; revocation within a stated bound.
8. Consistent hashing across nodes; a node dying or joining doesn't stampede the origin.

### Non-functional requirements

| Property | Target | What it forces |
|----------|--------|----------------|
| Correctness | Zero bytes served that don't match the version hash | Verification before visibility, per block when streaming |
| Hit latency | p99 < 5 ms to first byte | Index in memory, no origin call on a fresh hit |
| Origin load | ≤ 1 fetch per (version, owner) | Single-flight keyed by path, routing by path |
| Revocation | ≤ 1 s for new requests, open streams cut | Local versioned ACL snapshot, push + poll |
| Restart | Serving in seconds, never half-written files | Journal, temp files, reconciliation scan |

### Capacity

> "Say 20,000 consumer hosts, 2 PB at the origin, a 40 TB hot set, 400 Gbit/s peak to consumers. Forty nodes with 30 TB NVMe and 25 Gbit/s NICs give 1.2 PB of cache and 1 Tbit/s of serving. At a 90% byte hit ratio, origin egress drops from 400 to 40 Gbit/s, and that difference is why anyone pays for this. Per node: 30 TB of mostly large files is about two million entries, ~600 MB of index in memory, plus a 20 MB frequency sketch. The index fits in RAM, so I don't need an embedded database. A journal is enough."

---

## 🏗️ High-Level Architecture (~3 min)

```
┌────────────┐   ┌──────────────────────┐   ┌──────────────────────────────────────┐
│ Consumers  │──▶│ Router / client lib  │──▶│ Cache node = owner of hash(ns/path)  │
│ (jobs, CI) │◀──│ authn, hash ring,    │◀──│ authorize → index → serve or fill    │
└────────────┘   │ failover order,      │   │ NVMe: journal · objects/ · tmp/      │
                 │ signed identity      │   └───────────────┬──────────────────────┘
                 └──────────┬───────────┘                   │ conditional GET, ≤ N per node
                            │ heartbeats                     ▼
                 ┌──────────▼───────────┐        ┌──────────────────────┐
                 │ Membership (etcd /   │        │ Origin (S3)          │
                 │ heartbeats with TTL) │        │ objects + manifests  │
                 └──────────────────────┘        └──────────────────────┘
                 ┌──────────────────────┐
                 │ ACL service (Postgres│── version push + poll ──▶ every node
                 │ grants, acl_version) │
                 └──────────────────────┘
```

> "The router authenticates; the node authorizes. The router can be a library inside the consumer, which saves a hop, or a thin proxy tier, which is easier across languages. Either way it computes the same ring and the same preference list."

---

## 💾 Data Model (~3 min)

### Node-local entry (in memory, journaled)

| Field | Purpose |
|-------|---------|
| key | `namespace/path@etag`: one entry per version, so versions coexist |
| id | Hash of the key plus a random suffix: the file name; never reused |
| size, sha256 | Verified length and content hash |
| state | filling → complete → evicting → freed, or filling → failed |
| admitted | False if the admission filter rejected it: streamed, then deleted |
| refCount | Readers streaming it right now |
| pinned, superseded | Exempt from pressure; newer version exists |
| validatedAt, lastAccess, hits | Freshness, recency, popularity |

### On disk, per node

| Path | Contents |
|------|----------|
| `journal.log` | Append-only records: commit, evict, free, pin, supersede, touch |
| `objects/ab/<id>` | Committed files, never written in place |
| `tmp/<id>.part` | Fills in progress; all orphans after a crash |

### Control plane (PostgreSQL)

| Table | Key columns | Notes |
|-------|-------------|-------|
| namespaces | name (PK), max_age_seconds, stale_if_error_seconds | The freshness contract per namespace |
| namespace_grants | namespace, principal_type (user/tenant), principal | Unique per triple |
| acl_state | one row: version | Bumped in the same transaction as every change |
| users | id, username, tenant, role | Sessions live in Valkey |
| audit_log | actor, action, target, detail | Grants, policies, evictions, chaos |

> "There is no global index. The ring is the directory: a key's owner is a pure function of the key and the member list."

---

## 🔌 API Design (~2 min)

```
GET  /api/v1/files/:ns/*path        Range, If-Match (pin a version), If-None-Match
     → 200/206 + X-Cache: HIT|MISS|COALESCED|REVALIDATED|STALE, X-Cache-Policy,
       ETag, X-Content-Sha256, X-Cache-Node, X-Cache-Route
     → 403 DENIED · 412 VERSION_GONE · 502 ORIGIN_UNAVAILABLE | FILL_FAILED
GET  /api/v1/dashboard · /entries · /reads · /namespaces
PATCH/POST/DELETE /api/v1/admin/namespaces/:name[/grants/:id]
POST /api/v1/admin/entries/:node/:id/pin|unpin|evict
```

> "`X-Cache-Policy` goes on every response, so a client always knows whether it might be looking at stale data and how stale it could be."

---

## 📥 The Fill Pipeline (~6 min)

### Resolution, in order

1. **Authorize** against the node's ACL snapshot. A denial never touches the index.
2. **Count** the request in the frequency sketch (hit or miss).
3. **A fill in progress** for this path? Join it: `COALESCED`, no origin call.
4. **A complete current version within max-age?** `HIT`.
5. Otherwise **one origin operation per path**, conditional on the cached ETag:
   - 304 → `REVALIDATED`;
   - 200 with a new ETag → a new fill under the new key; the requester is `MISS`, everyone who joined is `COALESCED`;
   - failure → `STALE` if policy allows, else an error.

> "The single-flight key is the path, not the version, because on a cold miss nobody knows the version yet. The entry key includes the version, so the new version never disturbs readers of the old one."

### Writing and verifying

A fill writes to `tmp/<id>.part`, never to the final path. The origin publishes, next to each object, a manifest with the SHA-256 of every 1 MiB block and of the whole file. Each block is hashed as it lands. `verifiedBytes` advances only past blocks that match. At the end, size and whole-file hash are checked, the file is fsynced and renamed into `objects/`, the directory is fsynced, and a commit record is appended and fsynced. Only then is the entry complete.

### Readers

Every reader takes a reference and opens its own file descriptor. It sends bytes up to `verifiedBytes` and waits when it catches up. The disk is the buffer, so a slow reader slows nobody. Two rules protect correctness:

- Headers go out only once the first block is verified, so a fill that fails early gives clean `502`s.
- The last byte of the file is withheld until the commit is durable, so no client ever receives a complete response for a fill that later fails.

A reader that disconnects releases only its own reference. The node owns the fill, so it carries on for the others. A failed fill cuts every attached reader mid-stream and disappears from lookup, and the next request starts over.

> "A per-node semaphore caps concurrent origin downloads. When a node dies and its keys land on a successor, the successor's misses queue instead of all reaching the origin at once."

---

## 🗑️ Eviction and Admission (~5 min)

| Layer | What it does |
|-------|--------------|
| Watermarks | Above 90% of the budget, evict down to 80%, after every commit and periodically |
| Segmented LRU | New entries go to probation; a second hit promotes them to protected (80%); victims come from probation first; superseded versions go to the front of the line |
| Size-aware TinyLFU | A Count-Min sketch counts every request per path; a new file is admitted only if it is more popular than every victim it would displace |
| Max object size | Files over a fraction of the budget are never admitted |

> "A file the filter rejects still streams to its readers from a temp file, so concurrent readers still share one download. It's deleted when the last reader finishes."

> "Watermarks act on managed bytes: complete entries plus admitted fills. Bytes of evicted-but-still-read files and rejected-but-still-streaming files leave on their own. My first live test counted them, and the evictor threw out hot files to make room for bytes that were about to disappear anyway."

**Evicting a file in use**: eviction removes the entry from lookup at once, so new requests become fresh misses with a new file. If readers hold it, the file stays where it is, untouched, and its bytes are counted as pending free until the last reader releases it. No file is ever truncated or rewritten in place.

---

## 🔄 Freshness and the Stale Policy (~3 min)

| Namespace | max-age | stale-if-error | Why |
|-----------|---------|----------------|-----|
| tenant-a (weights) | 30 s | 600 s | Immutable in practice; availability matters more |
| tenant-b | 30 s | 0 | Contractual: never serve a version the origin may have withdrawn |
| shared | 10 s | 120 s | Changes more often; short stale window |

- Within max-age: serve without asking.
- After max-age: conditional GET with `If-None-Match`; a 304 renews freshness for the cost of a round trip.
- Origin failure: serve stale only if it is stale by no more than `stale-if-error`, and say so with `X-Cache: STALE`, `X-Cache-Stale-Seconds` and `Warning: 111`. Otherwise 502, with `staleAvailable: true` so the client knows the policy refused, not the cache.
- A client reading one file across many Range requests sends `If-Match` with the ETag. It gets that version while it is cached, or a 412.

---

## 🔐 Authorization at the Cache (~2 min)

> "Checking only at the origin is meaningless once bytes are cached, because the second reader never reaches the origin. So the node decides, on every request, before it looks at its index."

- The router authenticates the session and forwards an HMAC-signed identity (user, tenant, role, 60 s expiry). A node rejects unsigned or tampered identities, so reaching a node directly gets you nothing.
- The node checks a **local ACL snapshot** versioned by `acl_state.version`. A grant change bumps the version in its transaction and publishes it. Nodes reload on the message and also poll every second. Worst case one second; measured 28 ms.
- On reload the node re-checks every open stream and cuts those that lost access.
- The origin only trusts the cache fleet's token, so nobody can go around the cache.
- Listings (the objects browser, fill views) use the same grants: an index of names is a cache too.

---

## 🌐 Distribution (~4 min)

- **Ring**: 128 virtual nodes per cache node; the key is `namespace/path`.
- **Membership**: heartbeats with a 3 s TTL; routers refresh every second.
- **Node dies**: connections are refused; the router suspects it for 3 s and goes to the next node in the preference list. That list is deterministic, so every router picks the same successor, and concurrent requests for a key still meet on one node and share one fill. In my run, 30 concurrent requests for 6 keys of a killed node, through 2 routers, made exactly 6 origin fetches.
- **Node joins**: it recovers its index, then heartbeats. It takes about 1/N of the keys (32% measured with 3), its old keys are hits again, and new keys are coalesced misses.
- **The window**: for up to a second, two routers may disagree, so one version may be fetched twice, once per node. That is a duplicate fetch, never a wrong byte.

> "Bounded-load hashing is implemented and off by default. It sends a hot key's overflow to the next node, which breaks 'one owner per key', which is what gives me cross-node single-flight for free. I'd turn it on only when one key's traffic exceeds a NIC."

---

## 🔧 Deep Dives (~9 min)

### Deep dive 1: Streaming from a fill without ever serving unverified bytes

**Decision.** Readers stream from a fill in progress, but only bytes whose 1 MiB block has matched the origin's manifest. The last byte is withheld until the verified file is renamed and journaled.

**Why it works.** A 20 GB weight file takes minutes to download. If readers had to wait for completion, every job behind the first one would stall for the whole download, and the cache would be slower than the origin on a cold start. Block manifests make every block checkable on its own, so a reader can be minutes ahead of the end of the download and still have received only correct bytes. A body spliced across two versions fails at the first bad block. In my test that meant failing about halfway, not after the whole download. Withholding the final byte closes the last gap: a response with a Content-Length is never complete until the commit is durable.

**Why the alternatives fail.** "Verify at the end, stream in the meantime" serves bytes nobody has checked. If the origin truncates, the reader's HTTP client may notice. If the origin changes the object mid-transfer and the lengths match, the reader gets a well-formed file that is half one version and half another, and it may load it into a training run. "Verify at the end, readers wait" is correct but turns a cache into a queue: N readers of a cold 20 GB file all wait minutes, and Range readers of the first megabyte wait for the last.

**What I give up.** The origin must publish manifests. That's free for content-addressed stores and needs an upload hook for S3. Without one, the fallback is the honest version: readers wait for the whole-file hash. Hashing twice (per block and whole file) costs about a core per GB/s. And the block size bounds how far a reader can trail: a 1 MiB granularity is fine for files, too coarse for latency-sensitive tiny reads, which are single-block files anyway.

### Deep dive 2: Admission, and which admission rule

**Decision.** Segmented LRU for ordering, plus a size-aware TinyLFU admission filter. A file is admitted only if it is more popular than every victim it would displace.

**Why it works.** A file cache sees a mix of thousands of small hot files and occasional enormous one-time reads: a dataset scan, an evaluation sweep. Eviction policies only decide what leaves. Admission decides whether a file deserves space at all, and that is the decision that protects the small hot set. The sketch costs 4 bits × 4 rows per key and remembers how often files were requested even when they aren't cached, which is exactly what LRU forgets. I compared four policies on one trace (60k requests, 3,000 small and 40 large files, Zipf 0.9, a 12 × 64 MiB scan at the midpoint, 256 MiB cache):

| Policy | Request hit | Byte hit | Hot set kept through scan |
|--------|-------------|----------|---------------------------|
| LRU | 71.8% | 48.1% | 0% |
| SLRU | 77.3% | 52.6% | 98.5% |
| ✅ TinyLFU + SLRU, each-victim rule | 84.1% | 57.2% | 100% |
| ❌ TinyLFU + SLRU, aggregate rule | 87.8% | 45.0% | 100% |

**Why the alternatives fail.** LRU admits the scan and evicts the oldest entries, which are exactly the hot set read before the scan: zero survived. SLRU protects twice-read files, but it still admits every scanned file into probation. A big enough scan flushes probation, then demotes protected files, and at 128 MiB it kept only 72% of the hot set. The aggregate rule (more popular than all victims combined) looks attractive because it maximizes request hit ratio. But a popular 30 MB file must beat the sum of hundreds of small files' counts, and with 4-bit counters it almost never can. Its byte hit ratio fell below plain LRU, and byte hit ratio is the origin egress bill.

**What I give up.** A new file that will become popular is rejected on its first few requests while the cache is full. It streams through until its count passes its victims'. That costs some early misses on popular new versions, softened because frequency is counted per path, not per version, so a new version inherits its file's popularity. The sketch also resets on restart; persisting it is cheap and I'd add it.

### Deep dive 3: Crash recovery and evicting a file in use

**Decision.** The index is in memory, rebuilt from an append-only journal plus a disk scan. Files are never written in place, and eviction defers deletion until the last reader releases the file.

**Why it works.** Every risky state has exactly one place on disk. Half-written data only ever exists in `tmp/`, and recovery deletes all of it. A file reaches `objects/` only after verification and fsync, and becomes known only after its commit record is fsynced. Crash between rename and journal append: an unnamed file in `objects/`, deleted by the scan. Crash after an evict record but before the free: the file is deleted at start, since no reader survived the crash. So after any crash the answer is "not cached", never "cached and wrong". My restart test, with two orphaned temp files and an orphaned object, recovered in 18 ms and served every previously committed file as a hit.

For eviction, refcounts mean pressure never turns into read errors. The entry leaves lookup immediately, so no new readers find it, and it stays on disk until the last reader finishes. Its bytes are visible as pending free, so the dashboard never lies about disk use.

**Why the alternatives fail.** Writing in place, or reusing a file name for a refill, means a reader with an open descriptor can see bytes change under it. Unlinking an evicted file and relying on POSIX to keep the inode alive works for the reader but hides the space: disk fills while accounting says it's empty. Deleting on eviction and letting readers fail turns cache pressure, which peaks during the busiest moment, into errors for the jobs causing that pressure. An embedded database for the index would work, but it adds a second source of truth to reconcile with the files and buys little at two million entries.

**What I give up.** The disk can exceed the budget by the bytes of evicted files still being read and of rejected files still streaming. That is bounded by in-flight reads, and the dashboard shows it. Recovery doesn't re-hash files, so bit rot needs a background scrubber. Recovery time grows with the journal, which is why it's compacted at every start.

---

## 📜 Execution Traces (~3 min)

### Successful trace: four readers, one slow fill

1. Alice requests `shared/models/base-weights.bin`. The router authenticates her, hashes the path, and forwards to node-2 with a signed identity.
2. node-2 verifies the identity, checks the `shared` grant for tenant-a (ACL v7), increments the sketch.
3. Nothing in flight, nothing cached. One origin operation starts, takes a download slot, sends a GET.
4. 200 with ETag, Content-Length 64 MiB, content hash. Entry `…@etag` is created in `filling`, the policy admits it, the manifest is fetched.
5. Bob's request goes through the other router, which computes the same owner. node-2 finds the fill: `COALESCED`. Two more readers join.
6. Each block is written, hashed, matched; `verifiedBytes` advances; readers stream from their own descriptors at their own pace.
7. Size and hash match, fsync, rename, journal commit. The last byte goes out. The dashboard shows one fill, +3 coalesced, one origin fetch.

### Failed trace: the object changes mid-download

1. node-1 is filling `tenant-b/models/classifier.bin` for Bob; 12 blocks verified and streamed.
2. The origin writes a new version; the rest of the body is from the new object.
3. Block 12 doesn't match `manifest[12]`; the fill fails with a block-hash mismatch.
4. node-1 aborts the origin request, removes the fill from lookup, releases its slot and reservation.
5. Bob's response is cut before its last byte; his client reports a short body. A reader still waiting for its first verified block gets `502 FILL_FAILED`.
6. The temp file goes when the last reader lets go. The journal never mentions the failed version.
7. Bob retries; the origin returns the new ETag; a new fill verifies against the new manifest.

---

## ✅ Design Review Checklist (~1 min)

| Question | Answer |
|----------|--------|
| Source of truth; when is a write successful? | Origin for bytes and versions, PostgreSQL for grants. A fill succeeds when the verified file is renamed and its commit record fsynced |
| Client retries after losing the response? | Reads are idempotent: a retry hits, joins the fill, or starts a fresh one |
| Failure between two steps? | Temp without rename → deleted; rename without journal → deleted; evict without free → deleted. Always "not cached", never wrong |
| Ordering/consistency required? | Strict per version (bytes match the hash); bounded by max-age per path; none across nodes |
| Access with caches and indexes involved? | Checked at the node before the index, every request; listings filtered; revocation cuts open streams |
| What breaks first at scale? | Origin egress when a node dies (its whole share refetched once) and hot keys on one owner. Evidence: 6 fetches for 6 moved keys with 30 concurrent requests |

---

## ❓ Follow-ups the Answer Must Handle

- **"What if it's just one machine?"** Same node, no ring, no signed identity. Single-flight is the in-process map; the failure unit is the process, handled by journal recovery.
- **"What if the origin has no manifests?"** Readers wait for the whole-file hash at commit. Correct, slower on cold large files.
- **"A reader reads a 20 GB file with Range requests over an hour, and the file changes."** `If-Match` on the ETag. It gets the old version while that's cached, or a 412, never a mix.
- **"Disk full mid-fill?"** The write fails, the fill fails cleanly, nothing is published, readers get 502 or a cut stream.
- **"Why not a distributed lock for single-flight?"** Routing already gives each key one owner. A lock service is another dependency on the hot path, and its failure modes (lease expiry during a long fill) are worse than a rare duplicate fetch.
- **"How do you warm a new node?"** Peer handoff: on join, the new owner fetches a key from the previous owner before the origin.

---

## 🚨 Failure Handling (~1 min)

| Failure | Behaviour |
|---------|-----------|
| Origin down, cached | Stale within the namespace window, labelled; else 502 with `staleAvailable` |
| Truncated or wrong length | Fill fails at the size or manifest check; waiters cut or 502; next request retries |
| Node crash mid-fill | Router fails over; restart deletes temp files, serves committed files |
| PostgreSQL down | Nodes keep the last ACL snapshot, no older than the last committed change |
| Membership disagreement | Possible duplicate fetch for a second; never wrong bytes |

---

## 📈 What Breaks First and How It Scales (~2 min)

1. **Re-sharding egress.** Losing a 30 TB node sends its share back to the origin. Fix: drain instead of kill, peer handoff, per-node origin concurrency limits (already there).
2. **Hot keys.** One owner per key caps a key at one NIC. Fix: bounded load, or replicate the top keys to k nodes with one fill leader.
3. **Small-file overhead.** Billions of tiny objects exhaust inodes and the in-memory index. Fix: pack small files into segments, move the index to an LSM store.
4. **Huge files.** A reader of the end of a 20 GB file waits for the beginning. Fix: chunked fills keyed `path@etag#chunk`, each verifiable against the manifest.
5. **Two tiers.** A local cache on each consumer host in front of the fleet absorbs repeat reads by one job.

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Streaming correctness | Block manifest + withheld last byte | Verify at end | Stream without unverified bytes |
| Single-flight scope | Per path; routing gives one owner | Distributed lock | No hot-path dependency |
| Entry key | `path@etag` | `path` | Versions coexist; readers never see a change |
| Admission | TinyLFU, each-victim rule | Admit all / aggregate rule | Best request *and* byte hit ratio; scan-proof |
| In-use eviction | Refcount + pending accounting | Unlink or fail readers | No errors under pressure; honest disk numbers |
| Index | Memory + journal + scan | Embedded DB | One source of truth with the files |
| Stale | Per-namespace stale-if-error | Global switch | Weights vs withdrawn data differ |
| ACL enforcement | Node-local versioned snapshot | Per-request call / origin only | Hot bytes protected; 1 s bound; no hot-path RPC |
| Membership | Heartbeats + local suspicion | Consensus | Disagreement costs a duplicate fetch only |

---

## 📝 Wrap-up (~1 min)

> "The cache is a storage service, not a data structure. Everything follows from refusing to serve a byte I haven't verified and refusing to change a file under a reader. Verified blocks let readers stream while that holds. Keying by version and never writing in place make versions coexist. Refcounts make eviction safe. The journal and the temp directory make crashes boring. Admission keeps the hot set alive through scans. The node checks the ACL before the index because a cache is a copy of someone else's data. And routing by path turns single-flight into a property of the ring."

### How the local implementation compares

The repository runs this design with three cache nodes (Express, local disk), two API routers, an origin proxy in front of MinIO that injects latency, a bandwidth cap and armed faults, PostgreSQL for grants and Valkey for sessions and heartbeats. A live end-to-end script exercises every behaviour above against it. Simplified: manifests come from the proxy rather than an upload hook; membership is Valkey, not etcd; the demo uses 64 MiB per node so pressure is visible; there is no peer handoff, chunked fill, or scrubber.
