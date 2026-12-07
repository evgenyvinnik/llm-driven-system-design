# File Cache - Development with Claude

## Project Context

**Prompt.** Applications repeatedly read large files from a slow origin; add a byte-bounded cache that speeds up reads without ever serving incorrect content ([ROADMAP entry 13](../ROADMAP.md#13-file-cache)).

**Signal.** Anthropic (candidate report). The question doesn't say whether the cache is local or distributed, so every document opens by asking, and the design covers both: a node is a complete local cache, and the fleet puts a ring in front of nodes.

**The trap.** Answering with an LRU hash map and a linked list. Where the rest of the storage service lives: fills and verification in `backend/src/node/fill.ts`, refcounts and accounting in `node/store.ts`, recovery in `node/recovery.ts`, freshness and ACLs in `node/cache-node.ts`, routing in `api/services/router.ts`. The policy itself (`policy/`) is the smallest part.

The design is in [architecture.md](./architecture.md). This file records how it was built, what changed when it ran, and what's still open.

## Architecture at a Glance (what actually runs)

| Process | Default port | Entry point | Notes |
|---------|--------------|-------------|-------|
| API router | 3000 (3001 via `dev:server1`) | `backend/src/api/index.ts` | Sessions, hash ring, failover, fan-out views, admin. Stateless |
| Origin proxy | 3100 | `backend/src/origin/index.ts` | MinIO + latency, bandwidth cap, armed faults, block manifests |
| Cache nodes | 3101-3103 | `backend/src/node/index.ts` | Disk cache, journal, fills, eviction, ACL snapshot; `/metrics` on the same port |
| Frontend | 5173 | `frontend/` | `VITE_PORT`, `API_TARGET` |
| PostgreSQL 16 | 5432 | `backend/src/db/init.sql` | Users, namespaces, grants, ACL version, audit |
| Valkey 7 | 6379 | | Sessions, heartbeats, ACL channel; named `redis` in compose for the repo scripts |
| MinIO | 9000, 9001 | | The origin's store (420 MB seeded) |

Compose host ports are overridable (`FILECACHE_PG_PORT`, `FILECACHE_VALKEY_PORT`, `FILECACHE_MINIO_PORT`, `FILECACHE_MINIO_CONSOLE_PORT`).

## Development Phases

1. **Policies and the simulator first** (`policy/`, `sim/`). The first TinyLFU used the aggregate rule from the size-aware literature (candidate more popular than all victims combined). The simulator showed it had the best request hit ratio and a byte hit ratio *below plain LRU*. The each-victim rule beat LRU and SLRU on both, at 128, 256 and 512 MiB, so it became the default and the aggregate rule stayed as a fourth policy to show the trade-off.
2. **Origin proxy and the node core**: journal, recovery, store, fill, resolution, ACL snapshot. The node took a manual smoke test on the first run: MISS then HIT, 1 MISS + 3 COALESCED with one origin fetch, Range 206, cross-tenant 403.
3. **Integration tests with the real origin code.** `origin/memory-blobstore.ts` has the same exports as `blobstore.ts`. Tests `vi.mock` one with the other, so the real proxy (chaos, throttling, 304s) runs without MinIO, in front of real nodes on temp dirs.
4. **Router, API, load generator, demo story.**
5. **Frontend**, then a live e2e (scratch, not committed): 13 sections, 101 checks against the real stack, including SIGKILLed nodes, planted orphans, dedicated LRU and TinyLFU nodes for the scan comparison, and recomputing the dashboard from access logs.
6. **Docs, screenshots, smoke tests.**

## Key Implementation Decisions (and why)

- **Block manifests published by the origin.** Streaming from a fill in progress and "never serve incorrect content" conflict unless each block is verifiable on its own. The proxy stores a manifest per object, addressed by content hash. Without one the node falls back to whole-file verification and readers wait.
- **The last byte is withheld until commit; headers wait for the first verified block.** The first rule makes a cut connection the only possible failure after bytes have gone out. The second gives early failures a clean 502 instead of a truncated 200.
- **Single-flight key = path, entry key = path@etag.** On a cold miss nobody knows the ETag, so coalescing has to be by path. Entries have to be by version so versions coexist.
- **The fill stays the path's lookup target until the journal commit returns.** The first draft cleared it before the rename and journal append, which opened a window where a new request would start a second origin fetch.
- **Every reader opens its own file descriptor**, and `entry.file` moves from the temp path to the final path at rename. A reader racing the rename retries the open.
- **Watermarks act on managed bytes (resident + admitted fills), not all disk bytes.** Found by the live scan test (iteration log 3).
- **Frequency is counted per path, not per version**, so a new version inherits its file's popularity at admission.
- **Router failover only on refused or reset connections before a response.** A slow node isn't a dead node: a fill can legitimately make a reader wait.
- **The ring rebuilds when any (id, url) pair changes**, not just the id set. Found by a unit test (iteration log 2).
- **Dashboard fill lists, entries and reads are filtered on the server** by the same grants the nodes enforce. A cache's index of names leaks as easily as its bytes.
- **Polling, no SSE.** Fill progress changes on the scale of seconds, and polling keeps the screenshot harness fast.
- **Scan and pin test nodes use their own `KEY_PREFIX`**, so they never join the main ring's membership.

## Deviations from Repo Defaults

| Default | Here | Why |
|---------|------|-----|
| RabbitMQ or Kafka | None | Nothing is queued; fills are owned by the node that routes them |
| 512 MiB budget per node in demos | 64 MiB for the demo stack | The dataset (420 MB) fits in three 512 MiB nodes, so nothing would ever be evicted or refused. The code default stays 512 MiB |
| `@tanstack/router-plugin` with a caret range | Tilde pin, `~1.168.48` | 1.169.0 requires Vite ≥ 6; lockfiles are gitignored, so the pin lives in `package.json` |

## Iteration & Repair Log

1. **Aggregate admission lost on bytes.** See phase 1. Kept as `tinylfu-av` in the comparison because the failure is instructive.
2. **Ring kept a stale URL.** The router rebuilt the ring only when the set of node ids changed, so a node restarting at a different address kept its old URL. Caught by the router failover test.
3. **Transient bytes triggered evictions of hot files.** In the first live run, the TinyLFU node kept only 63% of the hot set through the scan. A rejected scan file's temp bytes counted in `usedBytes`, the watermark evictor saw the node "over budget", and it evicted protected hot entries to make room for bytes that would vanish when the stream ended. Eviction and admission now use `managedBytes`. After the fix: 100% kept, three scan files refused.
4. **Two e2e checks were wrong, not the cache.** The hot-set check counted only `HIT`, but the TinyLFU pass ran past tenant-a's 30 s max-age, so hits came back `REVALIDATED` (still cached, no body). The pinned-under-pressure check expected evictions, but TinyLFU met pressure by refusing admissions. A dedicated LRU node now proves the pin survives 241 evictions. Correctness checks were fixed for meaning, never retried to pass.
5. **Listener pile-up under backpressure.** `once('drain').once('close')` per write accumulated close listeners. Replaced with a `waitDrain` that removes both.
6. **Full-page screenshots.** The sidebar's dark column stopped at the first viewport, and the reads page (120 wrapping rows) was 14,000 px tall. Now a full-height sidebar column, 50 non-wrapping rows, and the objects view is capped at 80 rows with notable entries first.

7. **The first clean-copy test run failed 2 of 52 tests; the rerun passed.** It ran while the full stack, a held demo and another project's stack were loading the machine (an eviction test took 2.1 s instead of 0.4 s), against vitest's 5 s default and 2 s harness waits. The waits and the test timeout are now stall-tolerant (30 s per test, 10-15 s polls). No assertion changed, and the check was re-run in full rather than counted as a pass.

## Open Questions

- **Bypass staging space isn't capped.** A rejected file still streams through a temp file so readers can share it. Production would cap that space or stream bypass fills through memory.
- **The sketch is lost on restart.** Cheap to checkpoint next to the journal.
- **Peer handoff on join** (fetch from the previous owner before the origin) isn't built, so a rejoin sends new keys to the origin.
- **No background scrubber**: recovery trusts files in `objects/` because they were verified before the rename.
- **Bounded-load routing is off.** It breaks one owner per key; turning it on would need peer fills to keep cross-node single-flight.
- **Scale predictions are arithmetic**, not measurement. Nothing here ran beyond three nodes and a few hundred MB/s.

## Verification Environment Notes

- **Ports for parallel stacks:** compose ports, `PORT`, `ORIGIN_PORT`/`ORIGIN_URL`, `NODE_PORT`, `VITE_PORT`/`API_TARGET` are all overridable. Test nodes started outside the ring need a different `KEY_PREFIX`.
- **The seed skips objects already in MinIO** (same size, hash metadata present). A mutated object (from the chaos page or the e2e) keeps its new content until `SEED_RESET_ORIGIN=1 npm run db:seed`.
- **The e2e changes origin content** (vocab and classifier get new versions), so expected hashes come from the origin's `/stat`, not from the deterministic generator.
- **`demo:story` with `HOLD_SECONDS`** keeps a slow fill (four readers on one download) and an in-use eviction open long enough for screenshots. Run the screenshot harness while it holds.
- **The Mac can sleep.** Timing checks (the revocation bound) are skipped when the host stalled; correctness checks aren't retried.
- **Stopping servers:** killing an `npx tsx` PID doesn't kill the node listener. Stop by port: `lsof -ti tcp:<port> -sTCP:LISTEN | xargs kill`.
