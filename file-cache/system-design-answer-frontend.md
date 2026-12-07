# File Cache — System Design Answer (Frontend Focus)

*Frontend engineer interview · 45 minutes · Clarify → Requirements → Two clients (reader library, operator console) → State and data flow → Key screens → Deep dives → Traces → Scale*

> "Before drawing anything I'd ask whether this cache lives on one machine or is a shared tier for a fleet, because it decides what the operator needs to see. A local cache is one process: hit ratio, disk, maybe a list of files. A distributed cache is a small storage system: several nodes, a ring, fills in flight that many readers share, an origin that can fail, and tenants who must never see each other's files. I'll assume the distributed case, since it contains the local one. Then I'll say what the 'frontend' is here, because there are two. One is the reader, a client library that streams files, uses Range requests and has to notice when a response is incomplete. The other is the operator console that makes the cache's decisions visible. The trap on the backend is an LRU map. The trap on the frontend is the same thing in UI form: a single hit-ratio number. The console has to show both hit ratios, what's being filled and who's waiting for it, why things were evicted, what the origin is doing, and who was denied, because those are the questions people ask when it misbehaves."

| Phase | Time | What the interviewer should leave with |
|-------|------|----------------------------------------|
| Clarify and scope | ~5 min | Local vs distributed; two clients: reader library and operator console |
| Architecture | ~4 min | Console talks only to the router API; nodes and origin stay internal |
| Reader client | ~6 min | Streaming, Range, If-Match, detecting cut responses, retry rules |
| Console state and data flow | ~6 min | Polling over SSE, server-side filtering, Zustand for session only |
| Key screens | ~8 min | Dashboard, objects, reads, policies, chaos, namespaces |
| Deep dives | ~9 min | Showing verified progress honestly; access control in views; the policy page |
| Traces, checklist, scale | ~5 min | One success, one failure; what breaks first in the UI |

---

## 🎯 Requirements and Scope (~5 min)

### Clarifying questions

| Question | Why it matters | Assumption |
|----------|----------------|------------|
| **Local or distributed?** | One process to watch, or a fleet with a ring | Distributed: 2-3 nodes locally, dozens in production |
| Who uses the console? | Operators and tenant users need different views | Tenants (read their own namespaces), admins (everything) |
| What do readers run? | A browser, or a training job | Mostly jobs through a client library; the browser only for trying reads |
| How live must the dashboard be? | Streams vs polling | A few seconds is fine; fills last seconds to minutes |
| Can the UI change behaviour? | Admin actions need confirmation and audit | Yes: pin, evict, ACLs, namespace policy, origin chaos |

> "If it's a local cache, the console collapses to one node's panel. The reader library is identical: it talks HTTP to localhost instead of a router."

### Functional requirements

1. **Reader library**: stream a file, read byte ranges, pin a version across many range reads, detect a cut response, retry safely.
2. **Dashboard**: request and byte hit ratios, origin bytes saved, fills in flight with coalesced waiters, evictions by reason, disk against budget, per-node state, ring membership.
3. **Objects browser**: every cached version with state, refcount, pinned, size, last access, version; admin pin and evict.
4. **Reads log**: recent requests with cache status, policy header, stale age, denials; a "try a read" panel.
5. **Policy comparison**: run the trace simulator and compare LRU, SLRU and TinyLFU on both ratios.
6. **Origin chaos panel**: arm faults, change latency and bandwidth, publish a new version.
7. **Namespaces and ACLs**: policies, grants, revocation, and whether every node enforces the new ACL version yet.

### Non-functional requirements

| Property | Target | What it forces |
|----------|--------|----------------|
| Dashboard freshness | ≤ 2-3 s | Polling one aggregated endpoint |
| Honesty | Never show "complete" before the cache commits | Progress bars show verified bytes, not downloaded bytes |
| Tenant isolation | A tenant never sees another tenant's file names | Filtering on the server, never in the browser |
| Console cost | Opening the dashboard doesn't load the cache | One fan-out per poll, short timeouts, no per-entry calls |
| Screenshot/test friendliness | Pages render without long-lived streams | Polling, a `<main>` per page, stable aria labels |

### Capacity (console side)

| Quantity | Local | Production |
|----------|-------|------------|
| Nodes polled per dashboard refresh | 3 + origin | 40 + origin |
| Payload per refresh | ~20 KB | ~250 KB (per-node rows dominate) |
| Open console tabs | 1-2 | ~50 operators and tenant users |
| Calls per second on the fleet from consoles | ~2 | 50 tabs × 41 targets / 2 s ≈ 1,000 small JSON calls/s |
| Cached entries a browser might list | ~500 | ~2 million per node |

> "That last number tells me the objects page can never 'load everything'. It shows notable entries and a search, and pages on the server. The calls-per-second line tells me the router should cache the aggregate for one poll interval once there are many tabs."

---

## 🏗️ High-Level Architecture (~4 min)

```
┌──────────────────────┐        ┌──────────────────────────────────────────┐
│ Training job / CI    │        │ Browser: operator console (React)        │
│ reader client lib    │        │ routes · Zustand (session) · usePoll     │
└──────────┬───────────┘        └──────────────────┬───────────────────────┘
           │ GET /files/ns/path (Range, If-Match)  │ JSON: /dashboard /entries /reads
           ▼                                       ▼          /namespaces /admin/*
┌────────────────────────────────────────────────────────────────────────────┐
│ Router API (×2): session auth, hash ring, failover, fan-out aggregation   │
└──────────┬─────────────────────────────────────────────┬──────────────────┘
           │ signed identity                              │ internal token
           ▼                                              ▼
┌──────────────────────┐  ┌──────────────────────┐  ┌──────────────────────┐
│ cache node-1         │  │ cache node-2         │  │ origin proxy (chaos) │
│ /files · /internal/* │  │ /files · /internal/* │  │ /stats · /chaos      │
└──────────────────────┘  └──────────────────────┘  └──────────────────────┘
```

> "The browser never talks to a node or to the origin. The router aggregates node stats in one request and applies the user's grants before anything leaves the server. That keeps the client simple and keeps tenant isolation in one place."

---

## 📚 The Reader Client (~6 min)

The reader library is the frontend most traffic goes through, and it carries half the correctness story.

| Concern | Behaviour |
|---------|-----------|
| Streaming | Reads the body incrementally; never buffers a 20 GB file in memory |
| Completeness | Compares bytes received to `Content-Length`; a short body is an error, never a file |
| Integrity | Optionally hashes the stream and compares with `X-Content-Sha256` at the end |
| Range reads | `Range: bytes=a-b`; expects 206 and checks `Content-Range` |
| One version across many reads | Sends `If-Match` with the ETag from the first response; a 412 means "that version is gone, restart" |
| Retry | Idempotent: retry on connection errors, 502, 503, with jittered backoff; never resume a body across versions |
| Staleness | Reads `X-Cache` and `X-Cache-Policy`; a caller that can't accept stale data rejects `X-Cache: STALE` |
| Denial | 403 is final, never retried |

> "The cache withholds the final byte of a streamed file until it has committed the verified file. So the client's only job is to treat a short body as a failure. That rule, plus If-Match for multi-request reads, is the whole client contract. I'd put it in the library so no job has to get it right on its own."

---

## 🧠 Console State and Data Flow (~6 min)

| State | Where | Why |
|-------|-------|-----|
| Session user (namespaces, role) | Zustand store | Needed everywhere: nav, admin controls |
| "Try a read" results | Zustand store | Survive navigating away and back |
| Dashboard, entries, reads, chaos, namespaces | Local component state via a polling hook | Server-owned; refetched every 2-4 s |
| Filters (namespace, state, path) | Component state, part of the poll key | Changing a filter refetches immediately |

### Component tree

```
__root (auth gate: redirects in an effect, never renders <Navigate>)
├── /login                     LoginForm (username, password)
└── AppShell (sticky sidebar, document scrolls)
    ├── /                      TotalsTiles · EvictionsCard · RingCard · FillsTable · NodesTable
    ├── /objects               Filters · EntriesTable (admin: pin, unpin, evict)
    ├── /reads                 TryRead (Zustand history) · ReadsTable
    ├── /policies              SimForm · ResultsTable · Timeline ×2 (SVG)
    ├── /chaos (admin)         SwitchesPanel · OriginSettings · MutateForm · OriginRequests
    └── /namespaces            AclStatus (admin) · NamespaceCard ×N · AuditList (admin)
```

| Route | Data | Poll |
|-------|------|------|
| `/` | `/dashboard` (fan-out to nodes and origin) | 2 s |
| `/objects` | `/entries?ns&state&q` (filter is part of the poll key) | 2.5 s |
| `/reads` | `/reads?limit=50` | 2.5 s |
| `/policies` | `POST /sim/run` on load and on submit | none |
| `/chaos` | `/admin/chaos` | 2.5 s |
| `/namespaces` | `/namespaces` + `/admin/audit` | 2.5 s / 4 s |

### Polling, not streams

> "I poll one aggregated endpoint every two seconds. A stream per node would mean three to forty connections per open tab, reconnection logic, and merging partial updates. And the numbers only change on the scale of seconds anyway. Polling also pauses when the tab is hidden, and screenshot tools and smoke tests don't hang on a connection that never closes."

### Fan-out on the server

The dashboard call asks every node for its stats with a 1.5 s timeout, in parallel, and returns totals plus per-node rows. A dead node shows up as a "down" row instead of stalling the page. Totals are computed from the same counters as the per-node rows, so they always add up.

### Admin actions

Pin, unpin and evict are `POST`s that reload the view after the request returns. Evicting an entry that is being read shows an explicit note: "2 readers keep it readable; its space is freed when they finish." The UI explains the refcount instead of hiding it.

---

## 🖥️ Key Screens (~8 min)

### Dashboard

```
┌ Request hit ┐┌ Byte hit ┐┌ Origin saved ┐┌ Fills in flight ┐┌ Stale/denied ┐┌ Disk/budget ┐
│   99.1%     ││  91.4%   ││   6.3 GiB    ││ 1 · 3 waiting   ││    1 / 3     ││ ███▒░ 91%  │
└─────────────┘└──────────┘└──────────────┘└─────────────────┘└──────────────┘└────────────┘
┌ Evictions by reason ──────────────┐ ┌ Ring and origin ─────────────────────────────┐
│ capacity 23 · admission 0 · …     │ │ node-1 35% node-2 33% node-3 32% · events    │
│ rejected by admission filter 17   │ │ origin 120 ms, 24 MiB/s · outage armed ×998  │
└───────────────────────────────────┘ └──────────────────────────────────────────────┘
┌ Fills ──────────────────────────────────────────────────────────────────────────┐
│ shared/models/base-weights.bin  node-1  filling  ████▒▒  52/64 MiB  4 readers +3 │
└─────────────────────────────────────────────────────────────────────────────────┘
┌ Cache nodes: status, share, hit ratios, disk bar with watermarks and pending ──┐
```

- **Both hit ratios, side by side.** A cache that keeps thousands of small files has a great request ratio and may still pay most of the origin bill. One number would hide that.
- **Fills** show readers and coalesced waiters, admission (admitted or bypass) and how the fill is verified (blocks, whole file, size only).
- **Disk bars** mark the high and low watermarks and color pending-free bytes amber: space held by readers of evicted files.

### Objects browser

One row per cached version (`path@etag`), sorted with notable entries first: fills, evicted entries still being read, streaming-only files, pinned, superseded versions, then most recently used. Columns: version, node, state, size, refs, pinned, SLRU segment and sketch frequency, hits, last access, last validated. Tenants see only their namespaces.

### Reads log

The last 50 requests from every node's access log, merged by time: user, file, HTTP status, cache status chip, bytes, node, the `X-Cache-Policy` the response carried, and detail (stale age, denial reason, origin error). DENIED rows are tinted rose and STALE rows amber. Tenants see only their own requests. The "try a read" panel issues a real request from the browser and shows the same headers.

### Policy comparison

A form (cache size, Zipf skew, scan size, requests, seed), a table of both ratios overall and after the scan plus hot-set survival, and two timelines with the scan marked. It runs the same policy classes the nodes run.

### Chaos panel and namespaces

The chaos panel has one row per fault (500, truncate, wrong length, ETag change mid-download, outage), each with an armed count and a path filter, plus origin speed and "publish a new version". Namespaces shows each policy as the literal header (`max-age=30, stale-if-error=600`), grants with revoke buttons, an audit list, and **ACL propagation**: the version each node enforces.

### Rendering large tables

- Tables are plain semantic `<table>`s with `aria-label`s, so screen readers, smoke tests and screenshot tools find them by name.
- The objects view is capped at 80 rows, sorted with what an operator acts on first. In production I'd switch to row virtualization (`@tanstack/react-virtual`) and server-side cursors before going past a few hundred rows.
- Row keys are `node/id` for entries and `node-ts-index` for reads, so a poll that changes one row doesn't re-mount the table.
- Numbers use tabular figures, so columns don't jitter between polls.

### Empty, loading and error states

| State | Rendering |
|-------|-----------|
| First load | A centred "Loading…" inside `<main>` |
| Poll error with data already shown | A rose note above the last good data; polling continues |
| No entries / no reads | A single row saying so, in the table, so layout doesn't jump |
| Node unreachable | Its row says "down" with the error as a tooltip |
| Not an admin on an admin route | Redirect to the dashboard (the API would return 403 anyway) |

> "Red-family colours are reserved for real errors, and status chips use rose and amber, so a denied read in a table never looks like the page itself failed."

---

## 🔐 Admin Actions and Their Feedback (~2 min)

| Action | Where | What the UI says afterwards |
|--------|-------|-----------------------------|
| Pin / unpin | Objects row | The pinned chip appears on the next poll; the entry leaves the SLRU segments |
| Evict | Objects row | "Evicted; N readers keep it readable; space freed when they finish" if refCount > 0, and the row turns amber ("evicted, in use") |
| Revoke a grant | Namespace card | "ACL version is now vN; nodes enforce it within about a second", then per-node chips turn green |
| Change max-age or stale-if-error | Namespace card | The literal `X-Cache-Policy` line updates; responses carry it from the next request |
| Arm a fault | Chaos row | "armed ×N on path", and the fired counter climbs as requests hit it |
| Publish a new version | Chaos panel | New version number and ETag; readers of the old version are unaffected |
| Reset counters | Dashboard | A new epoch on every node; ratios restart from zero |

> "Every action is a server call followed by a reload of the view; nothing is applied optimistically. Each one is also written to the audit log, which the namespaces page shows, so 'who evicted that?' has an answer."

---

## 🔧 Deep Dives (~9 min)

### Deep dive 1: Showing fill progress honestly

**Decision.** Progress bars show two layers, bytes written and bytes verified, and the label shows the verified number. "Committed" only appears after the server's commit.

**Why it works.** The cache streams to readers only verified bytes and withholds the last byte until the commit is durable. An operator watching a 64 MiB fill needs to know how far readers can actually get, which is the verified count, not how much the origin has sent. Two layers make the gap visible. If the origin is fast but verification is stuck (a manifest that won't load), the light bar races ahead and the dark one doesn't. When a fill fails, the row turns into "failed: block-hash" with the reason, and the next fill of the same file appears as a new row. That is exactly what happened on the server.

**Why the alternative fails.** A single "downloaded" percentage reaches 100% before the cache has verified, renamed and journaled the file. If verification then fails, the UI has told the operator something false at exactly the moment they're debugging corruption. A spinner with no numbers hides coalescing, which is the thing that makes a cache valuable during a stampede.

**What I give up.** Two layers are denser and need a legend (a tooltip). The numbers come from a poll, so a fast fill can go from "not started" to "committed" between two polls. The "recent fills" list keeps finished fills so that nothing is invisible.

### Deep dive 2: Access control in a view of a shared cache

**Decision.** Every listing is filtered on the server by the same grants the cache nodes enforce: entries, reads, in-flight fills on the dashboard, origin listings. The browser receives only what the user may see. Admin-only routes are guarded in the router and in the API.

**Why it works.** The cache is shared across tenants, so the dashboard naturally has other tenants' file names in it: fills in flight, recent reads. "Hide it in the UI" would still ship the names to the browser, where anyone can open the network tab. Filtering on the server means the response for Bob simply contains no tenant-a paths. The UI's guard on `/chaos` is a courtesy that redirects members to the dashboard. The API's 403 is the actual rule.

**Why the alternative fails.** Client-side filtering leaks names through the network panel and through any developer who forgets the filter on a new view. Separate dashboards per tenant would duplicate code and still need the same filter for shared nodes. Hiding the whole dashboard from tenants would remove the most useful thing they can see, whether their reads are hits.

**What I give up.** Fleet totals (hit ratio, disk) are shown to everyone, and they include other tenants' traffic volume. I accept that as non-sensitive. The server does a grants lookup per poll, which is a cheap indexed query and could be cached for a few seconds.

### Deep dive 3: A policy page that runs the real code

**Decision.** The policy comparison page posts parameters to the server, which replays a synthetic trace through the same policy classes the nodes use and returns ratios and timelines. Charts are inline SVG.

**Why it works.** Eviction policy is the part of a cache people argue about from intuition. A page that runs LRU, SLRU and two TinyLFU variants on one trace turns the argument into numbers. On the default trace, LRU keeps 0% of the hot set through a scan, SLRU 98.5%, and TinyLFU 100%, and TinyLFU wins both request hit ratio (84.1% vs 71.8%) and byte hit ratio (57.2% vs 48.1%). The aggregate-rule variant shows the trap: best request ratio, worst byte ratio. Running on the server means the browser never ships a second implementation that could drift from what the nodes do. A run takes about 100 ms.

**Why the alternative fails.** A static chart in the docs goes stale the moment the policy changes. A client-side reimplementation in TypeScript would be a second policy that nobody tests against the first. Running the comparison against the live cluster would take minutes, need gigabytes of traffic, and disturb real users.

**What I give up.** The trace is synthetic. Real traces have temporal locality and correlated bursts the generator doesn't model. The next step is replaying a sample of the real access logs, which the nodes already write.

---

## 📜 Execution Traces (~3 min)

### Successful trace: an operator watches a coalesced fill

1. The admin opens the dashboard. The poll hook calls `/dashboard`. The router fans out to three nodes and the origin, and returns totals, rows, fills and the ring.
2. Alice and Bob start reading `shared/models/base-weights.bin`. On the next poll a row appears: node-1, filling, 4 readers, +3 coalesced, bypass (too large to keep), verified by blocks.
3. Every 2 s the dark bar advances by verified megabytes. The "Fills in flight" tile says "1 · 3 coalesced waiters now".
4. The origin stats in the ring card show one body fetch for the file.
5. The fill commits. The row turns "committed", the tile drops to 0, the readers' rows appear in the reads log as one MISS and three COALESCED.

### Failed trace: an origin outage, seen from the console

1. The admin arms "outage" on the chaos panel with a path filter `configs/file-0007.bin`. The ring card shows "outage ×1000".
2. Alice reads a tenant-a file past its max-age. The node can't reach the origin, and tenant-a allows 600 s of staleness. The try-a-read panel shows 200 STALE, "stale by 25s".
3. Bob reads the same path in tenant-b, whose policy is never-stale. He gets 502. The reads log row says `ORIGIN_UNAVAILABLE`, and the policy column reads `max-age=30, stale-if-error=0`.
4. The dashboard's stale/denied tile shows one stale served and one refused by policy.
5. The admin disarms. The next read revalidates (REVALIDATED) and the row turns green.

---

## ✅ Design Review Checklist (~1 min)

| Question | Answer (console and client) |
|----------|-----------------------------|
| Source of truth; when is a write successful? | Nodes and PostgreSQL. The UI shows a change only after the API confirms it (the next poll), never optimistically for ACLs or evictions |
| Client retries after losing the response? | Reads are idempotent. Admin actions are idempotent in effect: pin twice is pinned, revoke a gone grant is 404 |
| Failure between two steps? | A reader cut mid-stream gets a short body and retries. A failed admin call leaves the view as it was and shows the error |
| Ordering or consistency required? | Per-version consistency via If-Match; dashboards are eventually consistent within one poll |
| Access with caches and indexes involved? | Listings filtered on the server by the same grants the nodes enforce; admin routes guarded in the API |
| What breaks first at scale? | The dashboard fan-out (one call per node per poll per tab) and entry listings with millions of rows |

---

## ❓ Follow-ups the Answer Must Handle

- **"What if it's a local cache?"** The console collapses to one node's view: no ring card, no per-node table. The reader library talks to localhost. The fill, eviction and freshness views are unchanged.
- **"How does a job read one version across a thousand Range requests?"** The library stores the ETag from the first response and sends `If-Match`. A 412 means the version was evicted, and the job restarts the file instead of mixing versions.
- **"How would you show a revocation taking effect?"** The namespaces page lists the ACL version each node enforces; after a revoke, every chip turns green within a second. The reads log shows the denied requests right after.
- **"Why not optimistic updates for pin and evict?"** Eviction of an in-use file has a non-obvious outcome (it stays until readers finish). Showing the server's answer is more honest than guessing.
- **"Could tenants see the dashboard at all?"** Yes, with fill and read lists filtered to their namespaces. Fleet totals are shared and contain no names.
- **"How do you test this UI?"** Stable aria labels per page, a `<main>` element everywhere, no long-lived connections. Generated smoke tests sign in as each user and check each page renders.

---

## 🚨 Failure Handling (~1 min)

| Failure | What the UI does |
|---------|------------------|
| A node is down | Its row says "down", its ring chip turns rose; the page still renders |
| Origin unreachable | The ring card shows "origin unreachable"; the chaos page explains |
| API error on poll | A rose note above the last good data; polling continues |
| Session expired | The root route redirects to login in an effect |
| Truncated read in "try a read" | Shows the byte count against the size and the error |

---

## 📈 What Breaks First and How It Scales (~2 min)

1. **Fan-out per poll.** Forty nodes × every open tab × every 2 s. Fix: the router caches the aggregated dashboard for one poll interval, or nodes push stats to a metrics store (Prometheus) and the dashboard reads that.
2. **Objects lists.** Two million entries per node. Fix: server-side pagination and search on the node, virtualized rows in the browser, and the default view limited to notable entries.
3. **Reads log.** Thousands of requests per second. Fix: sample, aggregate by status per minute, and keep a searchable log in a store built for it.
4. **Many tenants.** The grants lookup per poll becomes noticeable. Fix: cache readable namespaces in the session for a few seconds; nodes still enforce live.

---

## ⚖️ Trade-offs Summary

| Decision | ✅ Chosen | ❌ Alternative | Why |
|----------|----------|---------------|-----|
| Live updates | Polling one aggregated endpoint | SSE/WebSocket per node | Seconds-scale data; no reconnection logic; test-friendly |
| Isolation in views | Server-side filtering | Client-side filtering | Names never reach the browser |
| Fill progress | Written vs verified layers | One percentage | Never show "complete" before the commit |
| Hit ratio | Request and byte, side by side | One number | They diverge, and both matter |
| Policy page | Server runs the real policies | Static chart / JS reimplementation | One implementation, always current |
| Client correctness | Library checks length, If-Match | Leave it to each job | One contract, applied everywhere |
| State | Zustand for session, polled server state locally | Global store for everything | Server owns the data; less to invalidate |

---

## 📝 Wrap-up (~1 min)

> "There are two frontends. The reader library makes the cache's correctness guarantees usable: treat a short body as failure, pin a version with If-Match, never retry a denial. The console makes the cache's decisions visible: verified progress, coalesced waiters, eviction reasons, both hit ratios, which version of the ACL each node enforces. It shows tenants only what the nodes would let them read."

### How the local implementation compares

| Production idea | Local implementation |
|-----------------|----------------------|
| Reader client library | Streaming reads in the e2e script and the "try a read" panel (length, hash, If-Match checks) |
| Dashboard backed by a metrics store | The router fans out to node `/internal/stats` per poll |
| Virtualized, paginated object lists | Notable-first ordering, capped at 80 rows |
| Per-tenant views | Server-side filtering by the caller's grants |

React 19, Vite, TanStack Router (file-based), Zustand and Tailwind. Seven pages (login, dashboard, objects, reads, policies, chaos, namespaces), polling every 2-4 s, icons as components, server-side filtering for every listing. The reader library is represented by the API's streaming behaviour and the e2e script's checks (length, hash, If-Match); a packaged client library is not built.
