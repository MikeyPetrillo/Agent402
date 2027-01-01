---
paths:
  - "src/x402-index.js"
  - "src/index-parts.js"
  - "src/index-work-turns.js"
  - "src/seller-tool-cap.js"
  - "src/seller-docs-url.js"
  - "src/router-*.js"
  - "src/tools/route-execute.js"
  - "src/*-buyer.js"
  - "src/base-unproven.js"
  - "src/algorand-sellers.js"
  - "src/discovery*.js"
  - "src/tool-reliability.js"
  - "src/find.js"
  - "src/seller-lookup.js"
  - "src/listing-screen.js"
  - "src/dispatch-eligibility.js"
  - "src/own-wallets.js"
  - "src/evidence-binding.js"
  - "src/seller-funding.js"
  - "src/shared-paytos.js"
  - "src/external-spend-guard.js"
  - "src/router-spend-window.js"
  - "src/upstream-buyer-status.js"
  - "src/seller-load.js"
  - "src/user-agents.js"
  - "src/operator-key.js"
  - "src/seller-eye.js"
  - "src/operation-rows.js"
---

# Seller index, router and route-execute

Loaded when an index, discovery, router or buyer file is read.

- Self-serve submissions (`POST /api/index/register`) hold at most `INDEX_MAX_SUBMITTED_SEEDS`
  slots (default 8000; unset or 0 reads as the default; `INDEX_TUNNEL_SUBMISSION_SHARE`, 0.25,
  of them for quick tunnels); a slot is released after `INDEX_RELEASE_AFTER_DAYS` (30) with no
  successful probe, `INDEX_SETTLED_RELEASE_AFTER_DAYS` (90, never below the plain window) for a
  seller that has settled, `INDEX_TUNNEL_RELEASE_AFTER_DAYS` (3) for a tunnel. MPP submissions
  (2000 slots) free one the same way at the cap: an origin whose latest probe failed and whose
  last good probe (`okAt` in its stored seed row) is past `INDEX_RELEASE_AFTER_DAYS`, never while
  most latest probes fail (`selectReleasableMppSeeds`, `src/mpp-index.js`). The operator
  seeds past the cap with `POST /__operator/index/seed`. `submissionSlots` on `/api/gateway-status`
  (`submissionSlotsStatus`) reads ok, low (free slots under 10% of the cap), full (origins wait in line
  and no slot is free) or unknown (the stored list is not read yet), one word on every view; low and full
  page: raise `INDEX_MAX_SUBMITTED_SEEDS`, after a look at the process's memory. `directorySaving`
  (`directorySavingStatus`, the stored tool directory of `src/index-listings-pg.js`) reads ok, starting (the first
  pass after a restart), stuck or off; stuck pages under the seller-listings issue: that pass has not landed 45 minutes after the warm load, a write
  has waited 30 minutes with nothing landing, no flush landed anything for 30 minutes, 25 origins are refused three
  times in a row, the warm load has not landed 90 minutes after boot, or starting has gone on for 3 hours over restarts
  with no pass completed (`src/directory-pass-clock.js`, kept in the state store). The operator view carries the reasons, counts and last error. A refused origin is tried last, on
  its own wait (1 to 10 minutes), and never ends a flush while the database takes writes; a lock wait that ran out or a
  lost connection is no refusal; `scripts/bench-index-listings-pg.js` times the store at its real size by hand. A registration naming one of our own
  hosts (the base URL, a www or trailing-dot twin, our Railway domain, or a host listed in
  `SELF_SELLER_HOSTS`) is refused, and no buyer ever pays one of our own wallets
  (`src/own-wallets.js`, checked by route-execute and again by each buyer before it signs).
- **Index parts and tool cap:** A seller with more than `PART_TOOLS` tools (`src/index-parts.js`, 2000) is stored as a header row
  under its origin naming content-addressed part rows (`x402-index-parts`, about 2000 tools each);
  a save writes only the parts the table lacks and then the header, a reader accepts only the parts
  the header names (else it re-reads the header or keeps its copy), and unnamed parts are swept after
  `INDEX_PARTS_ORPHAN_GRACE_MS` (default 10 minutes). `INDEX_PART_TOOLS` moves the threshold. A build
  from before the parts format reads a header row as a seller with no tools, so before rolling back
  past it set `INDEX_PART_TOOLS` very high and wait one crawl cycle (each seller rewrites as one row on
  its next changed save); otherwise fix forward. The index keeps at most `INDEX_SELLER_TOOL_CAP` tools per seller
  (`src/seller-tool-cap.js`, default 5000; described tools first, then listing order), applied once in
  `IndexCache.set` before the route index, the persist and the replica read the entry; a cut entry
  carries `toolsTotal` and `toolsCapped`, shown beside `toolCount` on `/api/index` rows, the `?seller=`
  detail (with `toolCap` and `toolCapLegend`) and the `index` block of `/__operator/heap.json`
  (`cappedSellers`, `toolsDropped`). A registry-only fallback crawl whose listing passes the cap takes
  the same rows before its whole-list passes (`registryRowsUnderCap`: a step of rows at a time in the
  crawl lane, replacing a row a probe drops) and hands `IndexCache.set` the cut list with its
  `toolsTotal`; any fallback list past 2,000 rows runs each pass in the lane. Such a crawl logs one
  `[x402-index] fallback passes <listed> rows (kept <n>) <origin hash>: pick= copy= vouch= stamp= carry=
  quotes= total= longest=` line when its listing was cut, its passes total over 200 ms or one pass is
  over 100 ms (`scripts/test-fallback-crawl-turn.js`).
- **Document parse:** a fetched document of 256 KB or more (`OFF_LOOP_MIN_CHARS`, `src/crawl-parse.js`)
  is parsed in a child process (`src/crawl-parse-child.js`) and rebuilt on the main thread a piece per
  crawl-lane turn; the value and the error for invalid JSON are JSON.parse's own, and a shorter document
  is parsed in place in its lane turn. When the child cannot start, answers nothing (the step timeout),
  is paused or stopped, the document is parsed in place and `[x402-index] crawl parse <origin hash>
  <file> <size class>: parsed on the main thread (<reason>)` is logged; three such failures in a row
  leave it alone for ten minutes. A document of `DECLINED_IN_PLACE_MAX_CHARS` or more is never parsed
  in place on any of those paths (`inPlaceRefusal`): it is not parsed and the last read is kept
  (`too-large-to-parse`, below). `CRAWL_PARSE_WORKER=off` keeps every parse in place, that one
  included, and switches nothing else: the lane-step walks below stay. The parser is a process, never a thread: a parser
  that runs out of memory inside JSON.parse ends its process, and no reading of the text bounds the
  tree for every shape (an integer-like key reserves a slot per index below it). Its own heap limit
  (`heapMb`, 512, its `--max-old-space-size`) is the bound: a document whose tree passes it ends the
  child alone (killed by a signal while holding it) and is NOT parsed in place (`KEEP_PREVIOUS`,
  "skip and keep previous"): `parseInCrawlLane` throws `KeptPrevious`, every catch between it and the
  crawl's top passes it on as it does a LandingHeld, and the seller's entry stays byte for byte as the
  last read left it (an origin with none stays unlisted); `crawlSeller` answers `{ keptPrevious }`,
  drops the validators, counts no read, and the scheduled turn passes under the word `parser-ended`
  in the cycle's `skipped`; its later scheduled turns pass the same way with no request until the
  parser's memory of the document ends (`crawlParseRecallMs`, a day), an explicit crawl still reads
  and a completed read ends the wait (`scripts/test-crawl-kept-backoff.js`). The keep is bounded: a
  `parser-ended` turn is the seller's document, so it never moves the hold start (`noteTurnNotRead`), and
  after `KEPT_PREVIOUS_MAX_IN_A_ROW` (3) kept reads in a row, or `CRAWL_HOLD_MS` since the first, the
  entry reads the seller's failed read and its last listing is no longer held. A registry pass ends the
  same way (its last pass's rows stand; the word is in its status `error` and `keptPrevious`), and
  `crawlParse` on `/api/gateway-status` reads `registry-kept` while one does (`discoveryKeptPrevious`;
  the status Worker and the heartbeat page on it; `fallback` / `paused` / `off` / `ok` otherwise). One line: `crawl parse <origin hash> <file> <size class>:
  not parsed, last read kept (<word>)`. The child first measures the text (`estimateTreeBytes`) and
  declines a document that plainly will not fit (half the limit); a declined document under
  `DECLINED_IN_PLACE_MAX_CHARS` (16 M characters: every seller document) is parsed in place, a longer
  one is not (`too-large-to-parse`: the costliest declined shapes take about 50 bytes of heap per
  character in place, about 3 GB for a 64 MB registry list). Neither counts toward the pause. A document
  that ended or was declined is known by the hash of its text (taken a chunk per turn) and answered the
  same way with no child started until its text changes or a day passes (`recallMs`). It gets
  the helper allowlist environment (`childEnv`: no key, no store address, no NODE_OPTIONS) and two
  flags of its own, takes the text a chunk per lane turn, gives a finished document's memory back at
  once, ends 30 seconds after its queue empties (a start is a fork of the server) and at the start of
  the drain (`stopCrawlParse()`; a parse waiting on it is handed back at once). One document at a
  time. `scripts/test-crawl-parse-contained.js` searches shapes for heap per character and runs the
  costliest at both byte caps under the image's NODE_OPTIONS. Depth is never a refusal to split (the
  splitter and the rebuild use explicit stacks). A registry list read in one fetch is parsed the same way
  and folded 1,000 rows per lane turn; a manifest crawl whose list passes 2,000 rows runs its merge,
  vouch, stamp and carry passes, its route list and its quote pick as lane steps, and a manifest catalogue
  of more than 200 entries is read a step of 100 entries at a time (`crawlManifestRows`, `crawl-walk
  manifest-rows`; the registration re-price and the seller eye read it the same way). A parse or walk
  stretch of 100 ms or more logs `[x402-index] crawl parse|walk ... <origin hash> <file or row count>
  [<size class>]: longest=` (never the host; a walk over rows has no size class). A new whole-document walk in the crawl goes through
  `crawlWalk` or `crawlWalkLaned` (`scripts/test-crawl-parse-off-loop.js`). The probe-example walk, the
  payment-signal walk and the packing of an OpenAPI seller's rows (`packedRowsSteps`: the bytes
  `JSON.stringify({ tools, routes })` gives) are laned walks; a laned slice of 20 ms or more is
  recorded under `crawl-walk <name>` (a fallback pass under `crawl-fallback <name>`) for the
  `[loop-lag]` line. The quote probes' row passes (`enrichLiveQuotes`: gone-route drop, carries, POST
  marks, the pick of a short list) take a lane turn of their own in the crawl, timed as
  `crawl-quote-prep` (a list past 2,000 rows: a turn per pass, and its paywall probe's pick runs as
  `crawl-walk paywall-pick`). On a heap of gigabytes the long turns left in a cycle are V8's marking steps
  inside whichever turn allocates while a full collection marks; no gc entry reports them and no
  slice ends them (`scripts/test-crawl-cycle-heap-turns.js` lists them apart and bounds the rest);
  a stall inside such a window carries `gc-marking` among its turns (`markingDuring`, `src/loop-lag.js`;
  the stall ring keeps it beside three named turns).
- **An operation too large to read:** an OpenAPI operation that reaches a container (an object's keys or
  an array's items) of more than `OPERATION_CONTAINER_MAX` entries (`src/operation-size.js`, 32768, the
  builder's `LARGE_CONTAINER_OVER`), in its own subtree or through same-document `$ref`s, is not read by
  the rows, payment-signal, probe-example or annotation walks: the per-operation readers each read every
  key of every container they open in one step. The rows walk counts it (`operationsTooLarge`, the index
  block of `/__operator/heap.json`) and logs `[x402-index] crawl walk rows <origin hash> openapi: <n>
  operations not read (operation-too-large: ...)`. The document's `paths` map is never counted. The
  off-loop builder lists such containers as it closes them (`builtLargeOf`; the parser child opens any
  container past the cap, so none arrives whole), a document parsed in place is scanned once in steps,
  and only a document holding one walks its operations, in steps, with reference targets remembered per
  document. Each operation's readers run as three steps (payment, response contract, request contract).
  Every other operation is read exactly as before (`scripts/test-operation-size.js`).
- **Unchanged documents:** a scheduled manifest-branch read whose manifest and OpenAPI are the ones
  the entry was derived from (a 304, or the same body hash) and whose registry rows hash the same parses
  nothing and runs no derivation pass: the stored rows stand, and the quote probes (writing a copy of any
  row they change, `copyOnWrite`), the paywall verdict, `fetchedAt`, history and the revisit wait still run
  (`crawlReadUnchanged`). The rows stand only when a derivation would give them back: checked when the
  entry is derived (`reuseCheckSteps`: the carry, gone-mark drop, hold and ask carries replayed on a copy of
  the document rows) and on each reuse for the clock (`reuseLapsed`). A capped listing, an unscheduled read,
  an entry stored by anything else, and the read after a probe wrote a row derive in full. The fallback
  branch does the same for an OpenAPI, /agents.json or /llms.txt seller (same bytes by hash, each surface
  read before it as it was when derived, no read of ours left incomplete: its reads are
  unconditional; `fallbackReadUnchanged`, checked against the fallback's own passes), and for a
  registry-only seller whose every read was the seller's own answer and whose registry rows hash the same
  (its entry still reads `bazaar-fallback`, `originResponded: false`, this read's `fallbackErrors`). In the route index a
  row the store kept, under the same decoration context, keeps its decorated copy with no copy built to
  compare (`decoratesSame`; a row written in place is decorated again). Counts: `crawlDerivations` in the
  `index` block of `/__operator/heap.json` (`scripts/test-crawl-unchanged-reuse.js`).
- **Heavy runs take turns (`src/index-work-turns.js`):** the crawl cycle (with its persist) and the
  hourly registry discovery run through one turn queue, so they never overlap (the cycle windows held
  most of the loop's blocked time and the overlap with discovery was the worst of it), and
  discovery's ticks sit half a crawl interval after the crawl's; every tick still runs once, and a tick
  that lands while its own run waits is that run. A run holds the turn at most its lease length
  (`TURN_MAX_MS`: crawl 60 minutes, discovery 20), so one that never settles cannot stop the other kind
  (`scripts/test-index-work-turns.js`, a fake clock). The crawl's persist and the decide export
  (`/__internal/decide/tools.ndjson`), the Solana and Base board scans and the discovery walk take turns
  in-process (`src/heavy-turns.js`): first come, first served, the turn taken in the same turn the wait
  ends; the long runs give way at yield points (`heavyCheckpoint`: before each payTo, log range, registry
  page, every 2,000 export rows) and take the turn back after; a persist waits up to 5 minutes, then goes
  on; an export waits up to a minute, then answers 503 with Retry-After (the decide service retries soon);
  a scan or the walk waits up to 10 minutes, then goes on (`scripts/test-heavy-turns.js`). The export streams only the rows
  changed since the cursor its reader sends (`?since=`), and the whole index without a known cursor or
  once a day (`scripts/test-decide-export-changes.js`).
- **Persist only what changed:** with the state database and no cache file to write through, a persist
  rebuilds and hashes only the origins marked since their row was written (`persistDirty`): a store
  through `IndexCache.set` marks the origin, and so does `enrichLiveQuotes` after its last write (its
  quotes and gone-route drop land on the stored rows in a re-price); a removed origin needs no mark
  (the persist deletes rows the cache no longer holds). A save that fails gives back every mark it took (an origin whose row it was to delete included); one that finishes keeps marked each origin whose row it did not record. A
  new path that writes a stored entry's persisted field in place calls `markIndexDirty(origin)`
  (`scripts/test-index-persist-changed-pg.js`: the table equals what a full persist leaves).
  `PERSIST_ONLY_CHANGED=off` rebuilds every origin as before. A warm start that read the whole table
  holds each folded origin at its row's hash and clears its fold's mark, so the boot's first persist
  rebuilds only what changed since (`bootAllPending`). A store that moves only `fetchedAt` (the same
  row list, every other field the same value; `stampOnlyStore`) marks no rebuild, no directory rewrite, no
  row-text sharing and no serve prewarm: the persist writes the stamp alone (`writeIndexStamps`, an UPDATE
  guarded by the row hash this container holds; the row hash becomes a `!`-led stamp hash, which orders
  below any line hash at one revision), and a row another writer changed is written in full at once
  (`scripts/test-index-stamp-only-pg.js`; `INDEX_STAMP_ONLY=off` stores as before). The upsert sends a batch's bodies as one
  JSON array text (`jsonb_array_elements`), not a `jsonb[]`, whose literal the driver escapes at about
  ten bytes allocated per byte written.
- **Repeated row texts held once:** after a store, `IndexCache.set` queues the stored rows so each one's
  equal short texts (up to 256 characters, three levels down) point at one copy per list
  (`internRowTexts`), a slice of rows per event-loop turn (the shared background turn below), never in the store's own
  turn; a frozen or non-plain object and a field that cannot be read are left alone, and a list the
  cache no longer holds is dropped. Values are unchanged, so every reader, answer and persisted line is
  the same (`scripts/test-index-row-intern.js`); a large warm start holds
  about a fifth less index heap. `INDEX_ROW_INTERN=off` stores rows as parsed.
- **Packed postings:** a route index token's posting list is a `PostingList` of row ids in a `Uint32Array`
  (`src/x402-index.js`), mapped back through the postings generation's row table (`rowIds.table`; a row's id is
  on its home record, and a list keeps the table it was built against). A compaction writes each list it
  rewrites exact and frees the removed rows' ids; a freed id is reused only once every query that started
  before the free has ended (`rowIds.active`, counted in `routeQuerySteps`), or 60 s after it. Answers are
  the reference lists' over a 1,788-answer corpus (`scripts/test-route-index-packed.js`,
  `scripts/data/route-index-golden.json`); a new reader of a list reads `list.at(i)`, never `list[i]`.
- **Background passes share one turn:** the row text sharing, the route index drain and its compaction,
  the store-time serve prewarm, the injection prescreen and the directory flatten (`flatRowsForEntrySteps`,
  a row a step) take their slices from `bgSliceUntil` (`src/x402-index.js`): the first slice in an
  event-loop turn opens `BG_TURN_MS` (6) for every slice in that turn, and a later slice still gets
  `BG_MIN_SLICE_MS` (1) of its own, so their slices no longer add up in one turn and every pass moves each
  turn (`scripts/test-background-turn.js`, on a stepping clock). Every slice takes at least one step before
  it reads the clock: a resumable loop that checks first made no progress once a slice started past its
  bound (`scripts/test-index-injection-offload.js`, a clock that reads past every bound). A new background
  pass in the index takes its slice the same way. A pass with its own slice length (the readers'
  `runSlicedAsync`, the market rebuild, an in-thread route query, the directory flatten at 4 ms) ends its
  slice at that length or the shared turn's bound, whichever is first (`sharedSliceUntil`), so the readers a
  cycle invalidates and a query queued in one turn share it (`scripts/test-readers-turns.js`; the directory
  build is also bounded in thread CPU a row there).
- **Injection screen off the loop:** before the drain posts an entry, its rows with no kept injection
  verdict (with the next waiting entries, up to 4,000 rows) are screened in one `screenTexts` call to the
  listing screen's pool (`src/listing-screen-offload.js`) and the verdicts kept by digest; a text over 8,000
  characters stays inline, a job carries at most 1.5M characters (a large entry is split across jobs) and is
  waited on for at most 20 s, a 503 or that deadline leaves the rows to the inline screen, `INDEX_INJECTION_OFFLOAD=off` screens
  inline (`scripts/test-index-injection-offload.js`: same verdicts, the drain waits).
- **Kept answers by the fields read:** the excluded-category verdict is kept by a digest of the fields
  `routeExcludedCategory` reads (`exclusionVerdicts`), and a seller's service key is carried across stores
  per origin beside a digest of exactly the fields it is built from: a row re-priced in place digests
  differently and builds afresh (`scripts/test-service-key-carry.js`). Crawl allocation per stored row is
  bounded in `scripts/test-crawl-cycle-alloc.js`.
- **Our User-Agents:** `src/user-agents.js` is the one list of what each component sends to a
  seller, rendered on /crawler: `Agent402-Crawler` (document and registry reads; robots.txt is
  matched on it, and an `Agent402` group still applies), `Agent402-Probe` (paywall, quote and
  network probes; `probePublicUrl`'s default), `Agent402-Router` (the pre-payment probe, the
  model-list read and the purchase, with `X-Agent402-Via: router`), `Agent402-Fetch` (a tool
  fetching a caller's URL; `safeFetch`'s default, or `NETWORK_KIT_USER_AGENT` in network-kit2 when
  set), `Agent402Bot` (the site-crawl tool) and `Agent402SuggestBot` (search-suggest's one source). The older `Agent402/1.0` token is left only in the
  kits that call one data provider's fixed API, a list `scripts/test-user-agents.js` pins. Every
  robots.txt group naming one of our tokens is combined (RFC 9309; `robotsAllows` in kit.js).
- **Seller load:** `src/seller-load.js`. Process memory decides every request; the shared limits
  store is written behind it (per key, never awaited by a caller) and read once per crawl cycle by
  `sellerLoad.prefetch(due)`, one parallel batch bounded by `PREFETCH_WAIT_MS`, so a slow store
  never adds a round trip per origin or to a buyer's probe (`scripts/test-crawl-cycle-health.js`,
  `scripts/test-router-probe-load.js`). An unchanged manifest and OpenAPI (304 or the same body hash) on a scheduled crawl
  doubles that origin's wait from an hour up to `SELLER_REVISIT_MAX_HOURS` (default 12, at most 24,
  `off` disables); a change, a failed crawl, a router purchase that did not deliver
  (`noteSellerDeliveryFailure`) or a re-registration resets it, and an unscheduled read never
  lengthens it. Every crawler read and probe is counted per operator (`src/operator-key.js`) per
  UTC day; past `SELLER_PROBE_DAILY_BUDGET` (default 200, `off` disables) the scheduled crawl and
  its paywall and quote probes and the MPP index's crawl reads wait, while reads inside a started
  crawl are counted and never refused. The unpaid probes (paywall, quote, mpp-probe) take at most
  `PROBE_SHARE` (half) of the day (`|probes` count), so the document reads keep the rest. A
  registration's reads (`registerOrigin` runs in the `unscheduledReads` scope; the MPP index's
  ungated verify) are counted on the origin's `|unscheduled` count, never on its day and never
  refused, and their redirect landings on a `|landed-unscheduled` allowance of their own, so a
  registration anyone makes never spends a domain's scheduled crawl (`scripts/test-crawl-own-limits.js`).
  Shared-hosting suffixes in `src/operator-key.js` (cloud API, CDN and Pages hosts included) key
  each hostname as its own operator. The router's pre-payment probe
  (`sendRouterProbe`) has its own day count, is never refused and never counts against the crawl's
  budget. A request that reaches another operator's host through a redirect (a probe sent where
  the documents moved, `chargeTo`; a document read's hop, `landingGate` through safeFetch's
  `beforeRedirect`, the MPP index's document read included) is counted on the crawled origin's day
  and on the landing host's landed count, a second day's budget there: past it the request is not
  sent (`LandingHeld`), the crawl ends with the entry, history and revisit wait untouched and no
  vote in the cycle tally, and the origin's scheduled turn reads `landing` until the day rolls.
  Origins known to land on one such host take one turn in the cycle together, read one after
  another, least recently read first (`landingTurns`, `scripts/test-crawl-landing-turns.js`), so a
  day's allowance refreshes each in turn and ends partway through at most one read. That turn
  ends inside the cycle (`groupTurnGoesOn`): it reads ceil(members / CRAWL_CONCURRENCY), then goes
  on only while another turn of the cycle is open, so a slow group closes the cycle at most one
  read after a side-by-side read would; members not reached read `turn` (no vote, entry kept) and
  go first next cycle.
  The landing host's own day, crawl and router probes never read the landed count; a new
  redirect-following crawler read passes the gate (`scripts/test-crawl-redirect-budget.js`).
  A 429 or 503 on a crawler read or
  a probe holds that hostname's scheduled crawl and probes until Retry-After (30 minutes without
  one, at most a day), the MPP index's included; a router purchase is never held. A skipped origin
  keeps its entry; one backed off for unchanged documents votes healthy (not our side) in
  `cycleOkFraction` and the cycle tally, a throttled, budgeted or landing-held one is left out, and an origin read
  after a wait gets the hold window (`INDEX_CRAWL_HOLD_HOURS`) counted from the end of that wait,
  or from the last scheduled turn our limits passed over (`turnNotReadAt`: any skip reason), so a
  seller is never dropped because we chose not to read it; once a read has failed
  (`readIncomplete`), the start stays at `holdFromAt`, so a dark origin drops after the hold.
  Registration (`unscheduled`) document reads and paywall/mpp probes (not route quotes, which keep
  the reprice allowance): at most `SELLER_REGISTRATION_HOURLY_MAX` (default 20) per registrant
  (the register route's IP key, `runAsRegistrant`) per operator of the target host per clock hour
  (`RequestHeld` "registration-hour"; the register routes answer 429 with Retry-After), so one
  registrant never spends another's. Across registrants, past `SELLER_REGISTRATION_HOST_HOURLY_MAX`
  (default 200) per host-hour the reads are paced one per `REGISTRATION_PACE_MS` (30 s), never
  refused. Names under wildcard or dynamic DNS suffixes (sslip.io, duckdns.org) are shared-hosting
  tenants, each counted on its own hostname's day like any other; never pool them by the address
  they resolve to, since anyone can point such a name at another seller's address.
  `CRAWL_SLOW_ORIGINS` is by the clock: a slow origin's scheduled read sets a per-lane flag
  (`noteSlowRead`, x402 and mpp) in the shared store, merged at prefetch, and `slowWaiting` /
  `crawlPlan` skip "slow" until `SLOW_READ_INTERVAL_MS` has passed, so boots and extra cycles do not
  read it early; it applies to the MPP index too (`mppCrawlDue`). Counts on
  `/__operator/seller-load.json`; `?host=` gives the request log (per component and minute, two
  days: one counter per host, minute and component in a shared-store tally per host and hour, so
  a write never reads the host's history; a process holds a few minutes per host, at most 32
  entries). Tests: `scripts/test-seller-load.js`, `scripts/test-crawl-revisit.js`,
  `scripts/test-mpp-seller-load.js`.
- **Live price reads:** a paid route's 402 is read once, then after `LIVE_QUOTE_MAX_AGE_MS` /
  `NETWORKS_VERIFY_AGE_MS` (src/crawl-cadence.js, a week). A manifest price that fills an OpenAPI
  row keeps `originDeclaredPrice`, and a carried quote that confirms a snapshot price keeps its age,
  so a rebuilt row is not due every cycle. A route above every route-execute tier
  (`readThisWeekAboveRouterCaps`) is read weekly at most whatever else makes it due, except on a
  re-registration; the paywall probe asks the cheapest paid route, whatever its verb
  (`scripts/test-quote-weekly.js`).
  The unpaid quote probe never runs a seller's free route: a row the seller's own documents
  mark free (`sellerDeclaresFree`: `paid:false` or a zero price, not our own live-200 reading)
  is never probed; a POST goes only where the seller marks the route's POST paid
  (`sellerMarksPaid`: price, chains, paid annotation, registry row, or a listing in its x402
  manifest, passed as `x402Listed`), with one body at most (after a non-402 answer to a POST, no
  further body); a route that answered the request itself and never with a 402
  (`routeAnsweredItself`: a 2xx, or a 4xx other than 402, a 429 included, to the row's own verb) is held on the row
  (`quoteRefusedUntil`, 3 days doubling to 14, carried across rebuilds, persisted with the row;
  a re-registration lifts it); a 5xx, a redirect, a timeout or a failed connection starts no
  hold, so the next crawl asks again (`scripts/test-quote-probe-free-routes.js`).
- **One unpaid request pass per route per interval:** whatever makes a route due, the scheduled
  crawl sends one route at most one unpaid price read per `ROUTE_PROBE_MIN_INTERVAL_DAYS`
  (default 7, at most 30; `off` or 0 removes the interval; `ROUTE_PROBE_MIN_INTERVAL_MS` in
  `src/crawl-cadence.js`, printed on /crawler). Each pass is stamped on the row (`unpaidAskedAt`,
  carried across rebuilds and persisted). Exceptions: a pass that got no answer of the route's own
  (a 5xx, a redirect, a connection that did not finish) keeps one retry on the next crawl
  (`unpaidRetryAt`; a first "no such route" keeps the read that confirms the miss); a price the
  seller's documents changed since the pass (`unpaidAskedDeclared`) is read once; a registration
  asks at once (`routeHeldToInterval` in `src/x402-index.js`). The paywall check (below) is one
  more request to the seller's cheapest paid route and keeps its own cadence, because the
  reputation record's paywall metric needs its samples: a passing verdict stays on the rotation
  and a failed one keeps `X402_PAYWALL_FAILED_RECHECK_HOURS`; only a no-verdict reading of the
  route's own 400, 415 or 422 is held to the interval, where the re-check window asked it daily
  (`paywallShapeRefusalHeld`). The per-path back-off (`CRAWL_BACKOFF_STEPS_MS`, in process
  memory) still applies under it (`scripts/test-route-probe-interval.js`, a week of crawls on a
  fake clock).
- **A route the seller's manifest takes back:** each manifest-branch derivation stamps `manifestListed`
  on its rows (true where the manifest names the path, false on a row only the OpenAPI declares, no field
  on the rest). A complete read of the seller's own manifest (served by this origin, every catalogue within
  the reader's `MANIFEST_CATALOGUE_READ_MAX` of 1000 entries, no next-page marker, at least one route) that
  no longer names a path a stamped row held marks the path withdrawn when another source (a registry row,
  the OpenAPI) still carries it: a `withdrawn` gone mark keyed under the verb `*` that hides every row on the
  path, never lapses on the gone-mark clock, survives a re-registration (`clearGoneMarks` keeps it) and is
  lifted only when the manifest names the path again (`manifestWithdrawalSteps`). A row stored before the
  stamp is withdrawn on evidence only: its `provenance: "manifest"` tag, the previous derivation's manifest
  paths while the process holds them, or no current document (manifest or OpenAPI) declaring it when the
  OpenAPI read was the seller's own answer; a row with none of these is kept. A failed, oversized,
  timed-out or non-200 read never reaches the manifest branch, and the fallback read carries the stamps
  forward (`carryManifestListedSteps`), so the next whole read still withdraws a path removed meanwhile; a
  read in part, an empty one or another origin's withdraws nothing and keeps the stamps it held. A route the
  manifest never named (registry-only, OpenAPI-only, agents.json, llms.txt) is never withdrawn
  (`scripts/test-manifest-withdrawn-routes.js`; the mark's state-database round trip in
  `scripts/test-index-side-stores-pg.js`).
- **A route that stops proving itself:** an undeclared row (`declared: false`) whose last live proof is
  older than `LIVE_PROOF_MAX_AGE_MS` (7 days, `needsLiveProof`) and whose own verb then answers our unpaid
  read without a 402 starts a clock (`noteUnprovenRead`): an `unproven` gone mark under the verb `~` plus the
  row's verb, a key no row matches, so a build that does not know the kind hides nothing. A read that still
  gets no 402 once the clock is 7 days old sets a `miss` mark, which drops the row as a confirmed 404 does
  (lapses on the gone-mark clock, cleared by a re-registration). A 400, 415, 422, a 429 or a read with no
  status starts nothing; any proof clears the clock; a route we never asked is never dropped by it; at most
  `PROOF_CLOCKS_MAX` (a quarter of the mark store) clocks are held, past which none starts
  (`scripts/test-index-live-proof.js`, a fake clock).
- **A declared route hidden by one 410** is asked again about once a week while the seller's own documents
  still list it (`reaskDeclaredGone`, `GONE_REASK_AFTER_MS`): own verb only, at most `GONE_REASK_PER_CRAWL`
  (3) a crawl, longest unasked first, inside the probe budget and the seller's load controls. Only a live
  402 lifts the mark, and the ordinary pass reads that answer instead of asking again; another 410 renews it;
  any other answer keeps the route hidden (`asked` on the mark). The mark also carries the refusal hold, and a
  row back after the mark lapsed takes both over, so the route keeps the per-route interval above throughout.
  A route nobody declares waits out `GONE_ROUTE_TTL_MS`. Log line `gone-reask:` (`scripts/test-gone-reask.js`).
- **A price belongs to its verb:** a manifest price written for named verbs is lent only to a row of one of
  those verbs (`pathPriceFitsRow`; the path's chains are still lent), and a single manifest entry whose verb
  a row on the path holds fills only that row with price, terms and contract (another verb takes its words;
  an inferred verb, or one no row holds, fills every row as before); never a price onto a row the seller
  marks `paid: false`. The paywall probe never picks a `paid: false` row
  (`isPaywallCandidate`; `scripts/test-index-method-price.js`).
- **A row no read verified is not a listing (`isUnreadRow`, `src/x402-index.js`):** an entry that holds an
  error and nothing else (no tool, no manifest, no good read in its history), for an origin no registry lists,
  no seed names and no earlier registration listed, is served on no public surface (the index pages, the
  single-seller lookup, the reputation and seller's-eye passes), and a registration whose read lists nothing
  leaves none behind: the entry and its crawl seed go, the answer is 422 with `ok: false`, the address read
  and each other document tried, and `GET /api/index?seller=` reads `registration-not-read` with the cause
  (kept in memory only). Rows stored before the rule stay in the store: `GET /__operator/sellers/unread.json`
  counts them and `POST /__operator/sellers/unread/drop` drops them only with `confirm: true` (no removal is
  recorded). A placeholder host (`src/reserved-hosts.js`: `.example`, `.test`, `.invalid`, `.localhost`,
  `example.com/.net/.org`) is refused 400 before any read, after the removed-origin 410
  (`scripts/test-seller-first-use.js`).
- **The seller's private check (`src/seller-validate.js`, `POST /api/index/validate`):** pasted documents only,
  read with `normaliseManifestTools`, `normaliseOpenapiTools`, `acceptsFromLive402` and `quoteFromAccepts`;
  it never fetches, lists or stores, takes up to 512 KB ahead of the global parser, and is bounded per caller.
  Its words on what a buyer can pay (`src/seller-accept-warnings.js`) are held to the installed stock client by
  `scripts/test-seller-check-stock-client.js` and are read by no crawler, index or router path.
- **The seller's live check (`src/seller-live-check.js`, `POST /api/index/check`):** the same words on the
  origin's own manifest, its OpenAPI document (when no manifest is read or the manifest prices no route to ask;
  the two merged as a crawl merges them) and one route's 402, asked with the seller's published example. The caller names an origin only, never a route,
  verb or body; reads go through `sellerCheckReads` (a registration's guarded reads and per-caller allowance);
  it lists and stores nothing (`scripts/test-seller-live-check.js`).
- **The owner's listing choice (`src/owner-listing-choice.js`, `src/owner-choice-apply.js`):** an origin serves
  one word at `/.well-known/agent402-removal.txt` and `POST /api/index/owner-choice` reads it once through
  `readOriginMarker` (served by the origin itself) and applies it: `remove` (a removal marked `byOwner`),
  `list-only` (the exact seller key, origin plus prefix, joins the owner's list-only sellers, which
  `sellerListedOnly` reads; a root choice covers the paths under it, a path seller's never its neighbors, and a
  bare host name stored before 2.29.15's fix still means the whole host) or `listed` (lifts either). It never lifts an operator's removal (409). Public copy gives the
  same words as every listed-only seller: listed, payable directly, not bought by the router.
- **Operator removal of one route:** `POST /__operator/sellers/remove-route` (`removeSellerRoute`) sets a
  `410` gone mark on one listed route and drops its row; refused for a route the origin declares (or a row
  with no `declared` stamp), a non-GET/POST verb, and any live read made at request time that answers a 402
  (readable or not) or proves nothing (400, 415, 422, 429, 5xx, our read not completing). Removed only on
  2xx, 3xx, 401, 403, 404, 405, 410, or a host that does not resolve or refuses; `dryRun` reads and removes
  nothing (`scripts/test-operator-route-remove.js`).
- **Sellers the router lists and never buys from (`src/router-listed-only.js`):** a seller on the list keeps its rows in discovery and reads `listed_only` on every chain (first in `REASON_PRECEDENCE`, `src/dispatch-eligibility.js`; the seller's own page says there is nothing to fix on the listing); only route-and-execute, which buys and hands the answer on, refuses it. The list names no one: each entry is a digest of a lowercased registrable domain (the one `scripts/gen-third-party-hashes.js` writes), a host matches by itself or any parent of two labels or more, and `ROUTER_EXCLUDED_SELLER_HASHES` (a comma list of digests) adds entries at runtime (`scripts/test-router-listed-only.js`). Every public surface (the legend, the refusal bodies, `/sell`, the changelog) says only that the router lists the seller and does not buy from it, and that a buyer can pay it directly: no surface gives a reason, and the same suite fails one that does. The terms carry one general sentence that names no seller (the router may decline to buy from a seller for legal reasons or the terms that govern its data; such a seller stays listed and can be paid directly); no changelog line announces a newly listed-only seller, and no "stays listed" or "decline to buy" sentence is tied to one seller (the same suite's section (g)).
- **Licensed market data is listed, and resold only from a cleared seller (`src/licensed-market-data.js`):** a listing whose slug, name or seller-declared category names stock, equity, ETF or option prices, or a currency market's live quotes, is a hand-off family marked `licensed` (`handOffFamilyOf`, `src/capability-gaps.js`): it stays in the index, on `/api/route` and on `/marketplace/tools` for a direct purchase, reads `listed_only` with the detail `licensed_market_data` on every chain, and route-and-execute never buys it. The default is not cleared, and nothing a listing says about its source clears it: only the operator's clearance lists do, and they lift this family alone: one of sellers (digests of registrable domains, empty at ship; `ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES` adds entries) and one of single routes (digests of `<METHOD> <origin><path>`, `marketDataRouteKey`; empty at ship; `ROUTER_MARKET_DATA_CLEARED_ROUTE_HASHES` adds entries), so a seller that sells a public source's figures beside a licensed feed is cleared route by route. `scripts/market-data-clearance-hash.js` prints either digest for the operator; no served route does (`scripts/test-licensed-market-data-clearance.js`). What a seller's own documents state decides nothing: the status word's entry and the seller status page say what the router needs (the route's data source and the terms that let it be passed on) and that the listing is unaffected, and the page shows a market data route's documentation link (`sellerDocsUrl`, the one such field the crawl reads) as text labeled "stated by the seller, not checked by us". Coins, tokens and tokenized stocks are a different category and are not read as it (a coin word in any field of the listing sets it aside), and neither is an exchange rate, a reference rate or a currency conversion. Set aside as well, each read on the field that names the data: "stock" and "equity" in another sense (a shop's price and stock, a cutting-stock plan, home equity, figures the caller supplies), a guide or a course for sale, and a listing whose slug or name (never its category, description or tags) names a public source kind with no live-feed word beside it: a securities regulator's filings and statistics, a deposit insurer's bank figures, a treasury's or a reserve bank's rates, an on-chain pool's or vault's price. A listing that says both stays in: a second field that names the data with no set-aside of its own, or a quote, tick, bar or chain word beside the public-source word. A listing named for an exchange in a country under comprehensive sanctions beside a market-data word stays in whatever else it says, and no clearance lifts it (`restrictedVenueNamed`). `scripts/test-licensed-market-data-rows.js` reads the rule against hand-classed rows shaped like the index's (`scripts/data/licensed-market-data-rows.json`): every exchange, vendor and unclear row stays listed only, and the rows set aside are pinned by count. Every refusal for it, and the stock tools' own 503 not-offered answer (`stockNotOffered`, `src/tools/stock-provider.js`), carries `marketDataDirectoryNote`: independent sellers, each responsible for its own data and terms, a listing is not an endorsement, and a link to the directory page a buyer pays sellers from directly, never a seller's name. A pattern change needs a positive and a control (`scripts/test-licensed-market-data.js`).
- **A required extension the router cannot fill:** the quote probe judges each route's live 402 by the
  rule the buyer refuses on before signing (`paymentIdentifierPlan`, `src/payment-identifier-buyer.js`,
  through `unfillableExtensionOf` in `src/x402-live-quote.js`) and records `unfillableExtension`
  (`{ extension, reason }`, the reason our fixed text) on the row: set by a read that sees one, removed
  by a read that does not, carried across rebuilds beside the EIP-712 domain (so an unchanged entry stays
  reusable), and projected on the route rows and `?seller=` rows. `dispatchEligibility` reads it as
  `extension_unsupported` on every EVM chain, in the resolver's pre-probe gate, the unproven lane and
  every label: about what this router can pay, no detail, no strike or penalty on the seller
  (`scripts/test-dispatch-eligibility.js`, `scripts/test-crawl-unchanged-reuse.js`,
  `scripts/test-route-index-retention.js`, `scripts/test-payment-identifier-buyer.js`).
- **Paywall probe:** one unpaid request per seller checks that its paid route answers a 402,
  to its cheapest paid route whatever the verb (a GET first at the same price; `paywallProbeOrder`),
  built from the route's own declared example when the crawl recorded one (`paywallProbeRequest`:
  a GET's query from the manifest entry's example or discovery-extension `queryParams`, or the
  OpenAPI parameters' examples; a POST's body from the same sources, the request envelope's body
  included: a JSON object within `MAX_EXAMPLE_BYTES` and the other bounds, never a body we fill in;
  flat, bounded, no credential-named key, only the
  declared query names when the route declares them; src/probe-example.js), else the bare request
  (`{}` for a POST; `exampleRefused` and the verdict's text say when an example was out of bounds);
  the verdict records the route URL without the example's query, and `probeBody: "example"` (never
  the body) when a POST carried it. A POST verdict other than a 402 taken with the example is not
  asked again inside `ROUTE_PROBE_MIN_INTERVAL_MS` (`paywallExampleRunHeld`), since a down paywall
  may have run the operation; a registration still probes at once. A 400, 415 or 422 asks the next
  cheapest route, at most `PAYWALL_PROBE_MORE_ROUTES` (2, src/crawl-cadence.js) more per check, each
  through `probeSellerRoute` and the seller's probe budget (`scripts/test-paywall-probe-examples.js`);
  on a rotation capped at `X402_PAYWALL_PROBES_PER_CYCLE` sellers per crawl cycle (default 25; 0 turns
  every paywall probe off, re-checks included). The verdict is kept apart from crawl health: it reports
  and does not re-rank. A failed verdict older than `X402_PAYWALL_FAILED_RECHECK_HOURS` (default 24; a
  value that is not a positive number reads as the default), or one taken at a documentation-template
  path, is re-probed by the next crawl that visits the origin, from a budget of its own:
  `X402_PAYWALL_RECHECKS_PER_CYCLE` (default 25, refilled at the start of each crawl cycle; 0 stops
  re-checks). A seller that keeps failing is stamped again and waits a whole window; a passing verdict
  stays on the rotation; an explicit re-registration probes whenever probes are on (`paywallVerdictExpired` in
  `src/x402-index.js`, `scripts/test-index-paywall-recheck.js`). The read a seller's re-check request
  asked for (`POST /api/reputation/recheck`, `PAYWALL_ASKED`) probes the paywall too, from the same
  per-cycle budget and under every hold a scheduled read keeps (it is never a registration's force). A seller that holds a reading and has
  fewer than `MIN_SAMPLES.paywallUptime` paywall readings in the reputation window (`paywallBelowMinimum`,
  `src/seller-reputation.js`, false while this process records no reputation) is read again once
  `PAYWALL_SCORING_MIN_GAP_MS` (24 hours) has passed since its last reading, from
  `X402_PAYWALL_SCORING_PER_CYCLE` reads per cycle (default 25, refilled with the re-check budget; 0
  stops them; `src/crawl-cadence.js`, printed on /crawler), until it reaches the minimum
  (`paywallScoringTurn`). The rotation is asked first, so its cursor moves as it would without these
  reads; the holds above still apply; a read that sent nothing gives its place back
  (`scripts/test-paywall-scoring-reads.js`, a fake clock over a stub fleet).
- **Our read is not the seller's answer:** a crawl read that failed on our side (our time limit, our
  resolver, our byte cap: `crawlReadFailureIsOurs` in `src/x402-index.js`) counts toward a path's
  backoff only once per `CRAWL_OURS_PER_STEP` (3) in a row; a connection the seller's host refused,
  reset or failed TLS on (`source-unreachable`) and a name that does not resolve are the seller's
  answer and count like any other. A failed
  crawl with such a read keeps an entry whose last completed crawl succeeded as it was, with
  `readIncomplete` beside it (`lastReadIncomplete` on `?seller=` and the index rows), while that crawl
  is under `INDEX_CRAWL_HOLD_HOURS` old (default 6), or whatever its age when at least half of the last
  cycle's crawls ended on our side (`oursShare` in the cycle summary); past that it reads unroutable
  with `errorKind: "our-read-incomplete"` (`scripts/test-crawl-read-incomplete.js`). A lookup our
  resolver could not complete is ours only for a run: after `HOST_UNRESOLVED_AFTER` (5) of a host's reads
  in a row end that way (`dnsFail` on the entry, persisted) the failure is stored as the seller's
  ("the host name has not resolved for N reads in a row"), unless lookups are failing broadly
  (`lookupsFailingBroadly`), which freezes every run. A failed read keeps its error through a backed-off
  visit, a registry-only row serves the error of its own read, and every served error carries
  `errorCause`, `errorSummary` and, when reworded, `errorDetail` (`src/crawl-error-cause.js`). An entry
  not read for `LISTING_STALE_AFTER_MS` (72 h, measured against the newest read the index holds) is
  served `stale`, health 0 and unroutable, and leaves the index after the release window on top
  (`expireUnreadListings`; never a curated or registered seed). The per-operator turn goes to the
  origin read longest ago (`scripts/test-seller-data-states.js`). A paywall probe
  that read no status, or a 400/415/422 from every route it asked, is no verdict (`ok: null`, `unknown`), never
  a failure. A chain count we could not read is unknown, never 0: Algorand keeps the last completed count
  and re-reads the catalog in minutes; Solana throws `countUnknown` when unread transactions could reach
  the floor. The delivery memo counts one payer's same request (method, URL, body) once, and again at its
  3rd and 5th failure; the same request from another payer, or a call naming no payer, is its own strike.
  A 500 whose body names the request goes unstruck only when the chain proves the credential expired
  unused; whenever we may have paid (a receipt, a debit, a live credential, an unreadable chain or no
  chain read on the rail) it strikes, on every rail; a refusal note is never written for an accept this signer cannot make
  (Gateway rail, transfer-then-prove), a challenge differing only in the caller's query, or a refusal
  naming validBefore after our window cut the seller's; each note records its `kind` (`offer` or
  `paid-retry`) for the dossier.
- **The opening request (`src/router-probe.js`):** a POST candidate is asked unpaid with `{}`; one that answers 400,
  415 or 422 is asked once more, on a 3 s timeout, with its own published example (`routerProbeExample`: this
  process's memo, else the private record in `src/seller-example-store.js`, bounded in bytes, rows and age, never on
  an index row or in an answer). Never the caller's params. The payer sends the real body itself and rests every
  check on the 402 that answers it (`scripts/test-router-probe-example.js`, `scripts/test-seller-example-store-pg.js`).
- **Unproven tier:** A Base seller below the settlement floor is tried after every proven candidate in the unproven
  tier (`src/base-unproven.js`): its signed quote at most `SOR_BASE_UNPROVEN_MAX_USD` (default
  $0.05), paid only at its live 402's payTo, `sellerProof: "unproven"` on the receipt, and at most
  `SOR_BASE_UNPROVEN_SELLER_DAILY_USD` (default $0.25) per seller (payTo and origin key; a path-scoped
  seller's origin key is its origin plus prefix, passed as `sellerKey`, and a paid URL outside that
  prefix has no key and is not paid; each window keeps a running sum beside it) over a
  rolling 24 h, reserved before signing on the shared-limits window (Redis) and given back only
  when nothing moved. A rolling 24-hour cap across all sellers (`SOR_BASE_UNPROVEN_DAILY_USD`,
  default 5; `off` or 0 removes it; a malformed value reads as the default) is reserved in the same
  script and window store, checked before signing, booked and released under the same rules; a
  seller refused by it gets the same pre-commit 409 and the router moves on. A payTo listed in
  `src/shared-paytos.js` is not a per-seller key: a seller paid at one is capped on its origin alone
  (`configureUnprovenSharedPayTos`, wired in server.js). Solana's tier (`SOR_SVM_UNPROVEN_MAX_USD`,
  `src/solana-buyer.js`) is separate. Another EVM buyer chain is tried under the lane only while
  `SOR_EVM_UNPROVEN_CHAINS` lists it (comma separated names or CAIP-2 ids; unset = Base only),
  under one ceiling of its own (`SOR_EVM_UNPROVEN_MAX_USD`, default $0.01; `0` or `off` switches
  every listed chain off; Base's ceiling never widens it) and the same per-seller and lane windows
  as Base, so a seller's day and the lane's day are one day across chains.
  `unprovenLaneAtLivePayTo` (`src/dispatch-eligibility.js`) reads the lane's verdict at the
  address the live 402 names on the paying chain. Suite: `scripts/test-evm-unproven-chains.js`.
- **Capability gaps:** `src/capability-gaps.js` is one named list (`CAPABILITY_GAPS`; among them the
  families `ip-geolocation`, the time zone or local time of an IP included, `coin-price-on-date`,
  a coin's price on a past date, which needs a coin word, a price word and a past date or "historical"
  and never a statistic, forecast or alert word, and `stock-price-history`, a stock word or a ticker
  on the closed `STOCK_TICKERS` list with a price word and a history word and no other content word,
  on only while no stock history tool is listed, `stockToolServed`) of tasks this host's catalog does not do, read by `/api/find`,
  `/api/route` and route-and-execute so the three agree. A query is in a family only when it asks
  for the capability in so many words (`asks`); every other query is ranked and served as before.
  A gap query is a miss unless a candidate row is NAMED for the capability in its slug or name
  (`gapNamedBy`; a description never clears it), and a named row, an outside seller's included,
  is the pick over a better-scored near name. The family's `terms` join the scored terms so a
  named row is a candidate however the query was worded. Fields: `capabilityGap` (the family id)
  and `capabilityGapCovered` on any answer to a gap query that scored a row; on a miss
  `/api/route` and `/api/find` add `weakMatches: true`, `weak: true` on every row and a `hint`
  (`/api/find` gets there through `rarestTermCovered: false`, which its weak-match marking
  reads). Beside those, the families of tasks whose data or delivery this host does not sell
  (`youtube-transcript`, `reddit`, `google-maps`, `nearby-places`, `postal-address`, `sms`, `voice-call`, `physical-mail`,
  `email-finder`, `person-enrichment`): each needs the task's defining words together, so a
  near-named tool of ours (the video search, the speech tools, the email validators) is never the
  pick and the hand-off reaches a seller named for the job. Whether the router buys from it is
  its own rule: a seller of personal data about individuals is excluded (`categoryExcluded`), so
  `email-finder` and `person-enrichment` read as a miss with no outside pick. Those two are also
  hand-off only (`handOff`, `routeListed: false`): route-and-execute refuses the task with the
  `hand_off_only` 404 before any seller is resolved and skips a listing named for
  either at buy time, and `src/route-category.js` reads every name those families accept
  (identifiers split at case boundaries) as personal data, so neither layer rests on the
  other's wording (the cross-check in `scripts/test-capability-gaps.js`); the one exception is a
  lead's or a LinkedIn page's enrichment whose listing states company outputs and no person's data
  (`leadExempt`), which neither layer refuses. The hosted
  connector's `catalog.find` runs the same outside-seller check `/api/find` does (`externalServes`,
  passed to `mountMcp`): a weak answer that an indexed seller serves carries `routeAcross` and
  `/api/find`'s hint, every row weak, and records no wish (`scripts/test-mcp-find-route-across.js`).
  Four more are hand-off only because their source bars automated reading or resale: `flight-fares`,
  `flight-tracking`, `hotel-prices` and `parcel-status`. Their `asks` is narrow and their `covers` wider
  (it decides what the router never buys). No seller-written word lifts one: `onRequest` lets a listing of
  published past averages, or of a tracking link, be bought only when the buyer's own request asks for that
  (`handOffFamilyOf(row, request)`; a pinned target's task is no request) and its name offers nothing more.
  A hand-off listing stays listed and its row label reads `listed_only`; `seller-payability` refuses to
  pay one too (`notCoveredReason`: the index's listings at the URL, else its path and its own 402's text).
  A new family adds `asks`, `covers`, `terms` and a case with controls in
  `scripts/test-capability-gaps.js`.
- **Seller lookup on the search surfaces (`src/seller-lookup.js`):** `/api/find`, `/.well-known/search`,
  `catalog.find` and `catalog.search` answer a query that names a held seller with a `seller` block (`host`, `verdict` = `/api/index?seller=<host>`, `matches` with the partial-answer fields, `submit` =
  `POST /api/index/register` and `/sell`). A host or an EVM/Solana payTo address is read on every answer; a
  name (1 to 3 words: a host label, the labels joined, or the seller's own display name, matched and never
  echoed) only on a miss, so a tool answer is unchanged. A lookup records no find-miss wish and skips the
  outside-seller check; an unmatched name, host or address (a token contract, a mint, a site) has no block
  and keeps the miss rule (wish recorded, `routeAcross` offered). The Maps (host, parent host,
  name, payTo) are built over every held seller but our own in event-loop slices (`warmSellerLookup`,
  `src/x402-index.js`) at most once per `SELLER_LOOKUP_REBUILD_MS` (60 s) after the cache changes, keys kept
  per entry object; a query reads two Map keys. A folded origin (an old host that moved) keeps
  its row with `currentHome`, the home it folds into; when that home matched too, a name or host answers
  with the home alone. A payTo address names every seller whose routes use it, never a home that does not.
  The block carries nothing `?seller=` does not serve: no dispatch word, reason, reputation, settlement or
  payer figure (`scripts/test-seller-lookup.js`).
- **People data at buy time:** route-execute reads `peopleDataVerdict` on every outside candidate
  before any booking or signature. The personal-data rule (`src/route-category.js`) decides first and
  alone refuses. It reads products (people search, a background check, a skip trace ...; a channel
  lookup or an enrichment never from a tag alone) and what a listing OUTPUTS (`personOutput`): a
  person's or a lead's inbox, number, address or profile, contact names, contacts and contact details
  (a company's too, bundled into a profile, record, dossier or lead list: a general inbox cannot be
  told from a person's by a listing's words), decision makers, a vehicle's or a number's owner. A mention the
  listing takes in (validate, verify, parse, from, by, given text) or denies ("no owner data") is not
  an output, and no business word, tag, "detector" or "PII-free" lifts a stated one. The real-listing
  corpus (`scripts/test-route-category-corpus.js`) reviews every verdict that differs from main. A listing the rule passes whose words touch people (`peopleAdjacent`) is asked of the
  people-data judge (`judgePeopleData`, `src/tool-judge.js`: the screened listing as one JSON object,
  a noul read back, cached per listing text, the shared daily token ceiling); at or over
  `ROUTER_PEOPLE_JUDGE_PROBABILITY` (0.95) it is not bought (`peopleDataRefused: "judge"` on the run);
  the judgment waits at most `ROUTER_PEOPLE_JUDGE_TIMEOUT_MS` (3000).
  No judgment (FREE_MODE, `ROUTER_PEOPLE_JUDGE=off`, no backend, a timeout) leaves the rule's verdict:
  the judge only adds refusals (`scripts/test-router-people-judge.js`). After a purchase the answer
  itself is scanned before it is handed on (`src/router-people-delivery.js`, bounded and linear): a
  first.last@ address, a person's name field, a person's own line or inbox field or a LinkedIn
  profile URL is not delivered (a 502, so an x402 buyer is never charged). Only the seller's own
  content counts: a match whose person part equals or occurs in what the router sent (params, the
  URL's query) is an echo; a profile URL in a results list item's
  url/link field (an item with no person key) is weak and never a hit alone. The seller is barred
  (`people_data_delivered` in dispatchEligibility, stored in the `router-people-delivery` document)
  only once hits came from `BAR_MIN_PAYERS` (2) distinct payer keys (hashed, bounded) inside
  `BAR_WINDOW_MS` (30 days), so one buyer cannot bar a seller; weak hits never bar, and from `WEAK_HOLD_MIN_PAYERS` (5) distinct payers with no delivered answer since they hold the seller out of dispatch (`weakHeld`, lifted like a bar); every hit's event is kept for `/__operator/people-delivery.json` (host, route, chain, pattern; never
  the answer). A role inbox (info@, sales@ ...) passes; so do a job advert's employer and place (an advert by its own
  evidence, `advertOf`; any other name in it counts, and one that gives a direct phone or a named inbox beside an employer whose name could be a person's is a weak match, as is one with such a name under a place's key when no employer is
  named, or under a title's key beside another that holds the job, or under a place's or a department's key beside a named employer when it opens with a common given name and ends in no place's word, `givenLed`) and a product code that holds a job's initials (`codeValue`; under a code's own key the initials alone, "VP" or "CPO", are a code too; a short one
  beside a name and a contact is a weak match, `codedJob`, and so is one of three figures or more unless its key or heading numbers a thing, `thingCodeKey`: sku, ref, order_no, product_title). A directory of professionals who advertise under their own names (an attorney, a realtor, a dentist, a plumber:
  `listedPractice`) is delivered in every layout; a rank or an officer's word beside the profession, a job held mostly as an employee, the person's own address, a direct line or a lead among them still withholds it. The operator lifts a bar with
  `POST /__operator/people-delivery/unbar` `{seller, note}`, recorded with who, when and the note
  (`scripts/test-router-people-delivery.js`).
- **Search has two legs (`src/find.js`, `src/find-meaning.js`):** `/api/find`, `/.well-known/search`, `/search`,
  `catalog.find` and `catalog.search` all read `findTools`: a row's word score joined with its closeness in meaning
  (static word vectors, `src/data/find-word-vectors.bin`, no model run or network; tool texts plus `src/find-phrases.js`).
  Words keep the first place unless another tool is closer by `MEANING_MARGIN`; a reviewed name (a phrase alias, a tag
  written out, an added term, `DIRECTED_NAMES` for order-bound jobs) is never moved. On a miss meaning orders the weak rows
  and one under `MEANING_RELATED` is not returned, so an unrelated tool reads as no match. The vector file missing leaves the
  word ranking. Guards: `scripts/test-find-meaning.js`, `scripts/test-find-quality.js` (area `everyday` is never tuned against).
- **Phrase aliases and arithmetic in words:** `src/phrase-aliases.js` is an opt-in table
  (`PHRASE_ALIASES`, slug to phrases) beside the curated `aliases`, read by `/api/find` and
  `/api/route` for this host's own rows only. A phrase scores each of its words like a covered name
  when its words stand next to each other in the query, in any order, the function words in
  `PHRASE_SKIP` aside, and nothing for one word of it; a curated alias is read word by word as
  before, so a name whose single words belong to other tools goes in the phrase table.
  `arithmeticAsk` (`src/query-terms.js`) reads a number, one operator word (plus, minus, times,
  multiplied by) and a number as the calculator's task on both surfaces: the expression's words are
  set aside and `calc` is scored for them; the operator outside an expression is an ordinary word.
  A new phrase or operator comes with its neighbors' controls (`scripts/test-phrase-aliases.js`,
  the route and find tables in `scripts/test-find-ranking.js`). A page turned into its text
  ("a web page to clean text", "the link as plain text") is a bounded read-a-page phrase, the joining
  word and the kind of text inside it. `scripts/test-find-task-phrasings.js` holds plain task wordings
  for the most bought tools (the tool in the first three rows), with neighbors and misses as controls.
- **Route-and-execute refusals before any purchase:** a gap task with no named row answers 404
  ("No tool in this catalog does that task"), nothing run and nothing charged, with the
  `include:"external"` retry named only when external dispatch is on. The external leg holds the
  same rule (`gapNamedCandidates`): for a gap task only an outside candidate named for the
  capability (slug or name) is judged, probed or bought, in the resolver (gate reason
  `capability_gap`) and again in the handler; none left is the same uncharged 404, before any
  spend reservation. A candidate that is a
  chat completion (`chatFieldsMissing`: its route ends `/chat/completions`, or ends `/messages`
  on a POST AND its category or tags name a model category (never the bare word `chat`) or its declared request contract names `model` or `messages`; a bare `/messages` route is
  never asked) is skipped when the call lacks the chat fields it needs: the ones its request
  contract requires among `model`, `messages`, `prompt` and `input`, or `model` and `messages`
  when it declares none. The next candidate is tried first (trace step `chat_fields_missing`);
  with none left the answer is 400 naming each field as `params.<field>` (the error carries
  `missing`), before any booking or signature. `contractFieldsMissing` does the
  same for every body field the seller's own request contract requires (trace step
  `required_fields_missing`); its 400 counts the fields and leaves the seller's names in the
  contract.
- **External spend guard:** `src/external-spend-guard.js` (per payer and per chain wallet).
- **Per-minute spend ceilings:** `SOR_SPEND_CAP_ATOMIC` (atomic USDC, default 2000000) is the
  alarm on what `payX402` holds for outside sellers in one minute, summed across buyers
  (`reserveSpend` in `src/x402-buyer.js`; every chain that payer buys on, so EVM, Solana and
  Algorand; `payTempo` has no per-minute ceiling). Past it a purchase is still made and
  `routerSpendWindow` on `/api/gateway-status` reads `over`. `SOR_SPEND_HARD_CAP_ATOMIC` (default
  5 times the alarm; never under it) is the stop: a purchase that would pass it answers 429
  before anything is signed and the word reads `capped`. `0` on the alarm refuses every purchase
  (`off`); a blank or malformed value reads as the default. Each word holds an hour
  (`REFUSAL_HOLD_MS`) as this process's mark and as a flag in the shared store, and the word
  reads the later of the two (`src/router-spend-window.js`). The status Worker and
  `heartbeat.yml` page on `over` and `capped` under one issue ("Router spend per minute OVER its
  ceiling") and close it on `ok` or `off`. The unsettled loss stays bounded by the external spend
  guard above (`scripts/test-router-spend-window.js`, `scripts/test-spend-words-shared-redis.js`).
- **Seller refusal notes:** a route is benched after two refusals of payments we sent within
  `SOR_SELLER_REFUSAL_TTL_MS` (6 h), and a settled delivery clears it (`src/x402-buyer.js`). When
  `SOR_CHAIN_REFUSAL_OURS_MIN` (default 5) different sellers on one chain refuse our paid retries
  inside `SOR_CHAIN_REFUSAL_WINDOW_MS` (default 30 minutes) with no settle on that chain between
  them, the cause is read as ours: no route on that chain is noted until a payment there settles or
  those refusals age out of the window. A refusal from a seller paid under the Base unproven tier never
  counts toward it (it is noted as the seller's own); the hold logs once when it starts and is listed as `chainRefusalHolds` on
  `/__operator/tool-failures.json`.
- **EVM buyer chains:** `src/evm-buyer-chains.js` lists the EVM chains the one spending wallet
  (`X402_UPSTREAM_BUYER_KEY`) can pay a seller on: Base, Arc, Celo, Monad, Polygon, Arbitrum and Robinhood
  (USDG), each with its asset, decimals and EIP-712 domain from our own tables, never the seller's.
  Base is always on; any other chain is dispatched only while `SOR_EVM_CHAINS` lists it (comma
  separated names or CAIP-2 ids; unset = Base only), and payX402 refuses an unlisted one whoever
  calls it. Each enabled chain gets Base's domain check, split-price refusal, evidence wallets,
  capped validity, signed-amount assert and chain-truth refusal read (`EVM_RPC_<id>` overrides the
  RPC), its own rolling 24 h ceiling (`SOR_WALLET_DAILY_MAX_USD_<CHAIN>`, default $25; with
  `SOR_WALLET_DAILY_PAID_BACK=on`, unset = off, on spend no buyer's kept payment has covered:
  the rule for a call's outcome is `src/spend-paid-back.js`, a payment settled on a chain for a 200
  written in full, covering with the part of it the service keeps (a decide-execute run names it,
  `noteKeptCharge`: its unspent budget, owed back on the same 200, covers nothing); a hang-up before the first byte, an answer the connector stopped waiting for, a
  charge booked as owed back (`spendOwedBack` counts a cleared spend again), a credits debit, a
  per-call card and a call of our own stay counted; and then a ceiling on
  everything paid out, `SOR_WALLET_DAILY_GROSS_USD[_<CHAIN>]`, default 10 times it), and a
  low-balance refusal on its own reading of the same address (`UPSTREAM_BUYER_LOW_USD_<CHAIN>`,
  else `UPSTREAM_BUYER_LOW_USD`), one word per chain under `upstreamBuyerEvm` on
  `/api/gateway-status` ("off" with none enabled). The unproven tier is Base only unless
  `SOR_EVM_UNPROVEN_CHAINS` lists a chain (above). Off Base no
  buyer payment settles back into the spending wallet, so each chain's balance is funded by hand.
- `SOR_SELLER_UNDELIVERED_DAILY_USD` (default 5, `off` disables): what one outside seller may
  be paid in 24 h without delivering before route-execute passes it over, starting at $1 and
  growing by what the seller delivered in seven days; one buyer adds at most half of it
  (`src/seller-loss-guard.js`). The payers ask it through `admit` right before signing, and a
  loss counts only with `chargeShown`, or once `laterCharge` (`src/charge-readers.js`) finds that
  exact payment on chain after its credential ends, or cannot read a Solana account in full; one
  shown unpaid leaves the chain's day too.
- **Spending wallet trend:** `upstreamBuyer.trend` on `/api/gateway-status` reads `draining` after
  `UPSTREAM_BUYER_DROP_READS` (default 3) consecutive reads more than `UPSTREAM_BUYER_DROP_TOLERANCE_USD`
  (default 0.5) under the Base wallet's high-water mark (`src/upstream-buyer-status.js`). The mark,
  the count and the last acknowledgement are one state document (`upstream-buyer-trend`; without a
  state database the file `UPSTREAM_BUYER_TREND_FILE`, else process memory), so a restart neither
  forgets a drain nor reopens an explained one. An operator who withdrew sends
  `POST /__operator/upstream-buyer/acknowledge` (X-Operator-Token only): the mark is re-baselined to
  the current balance (or the next readable read), the next read is fresh and `ok`, and the
  heartbeat closes its issue; 503 when the store did not take it. Words only, never a figure
  (`scripts/test-buyer-balance-trend.js`).
- **Router evidence:** `src/evidence-binding.js` keeps settlement evidence per wallet;
  `src/seller-funding.js` nets payments made with USDC the paid wallet itself sent the payer
  (each payer's history read once when it first pays, then incremental; state on `/data`. On the keyed lane
  every log read is at most 10,000 blocks, `src/evm-log-ranges.js`, and a new payer's history is read by
  address, `src/evm-address-transfers.js`: at most `transferWalletMaxCalls` calls a wallet a scan, the last
  `transferTailBlocks` blocks by logs; another lane keeps its ranged reads. A history not read in full, by
  either read, leaves the wallet out of the scan's histories: `fundingRead` stays false and nothing is
  netted or cleared for it);
  `src/shared-paytos.js` lists shared settlement contracts. `src/router-purchases.js` records
  the router's own buys per origin, payTo and chain for 30 days (`SOR_ROUTER_PURCHASES_FILE`),
  and the evidence rule deducts them from an origin's Bazaar counts: a router buy never proves a seller.
  The funding reader can be switched off (`LEADERBOARD_FUNDING_SCAN=off`); off, the router reads
  gross per-wallet evidence with no netting and no verdict.
- **Router worker:** `src/router-pool.js` scores route queries in a worker thread
  (`src/router-worker-thread.js` imports `x402-index.js` and holds a replica of the stores a
  query reads, fed by the index's replica observer); `routeQueryAsync` stays the entry point and
  runs in-thread when no worker is loaded. `ROUTER_WORKERS` (default 1; 0 with the crawler off),
  `ROUTER_QUERY_DEADLINE_MS` (default 10000), which times a query's own run, never its wait in the
  queue. The worker reads every row's verdicts while it builds, before it is marked loaded, so its
  first queries cost what warm ones do; the main thread still defers them. A worker with a built
  index then runs one query of its own (`warmQuery`, after the main index's warm start and what
  moved meanwhile) and is loaded only when it answers; past `ROUTER_WARMUP_MS` (default 15000, 0
  off) readiness stops waiting, and a worker silent for three bounds is replaced
  (`scripts/test-router-warmup.js`). After a deploy, the
  production log line `[router-pool] worker <id> loaded: <n> tools indexed in <ms> ms` should read
  well under 30 s. Status on `/__operator/perf.json`.
- **Backlog turns:** in-thread, queries that would scan the index's unindexed backlog take turns in
  arrival order (`backlogTurn`, `src/x402-index.js`). The holder reports its turn through `onTurn`,
  and `serveCachedDiscovery`'s busy limit (`DISCOVERY_COMPUTE_DEADLINE_MS`) counts only the wait
  for a turn, with at least 5 s after it; a turn held past `DISCOVERY_TURN_MAX_MS` (default 60000,
  under the edge's origin timeout) answers the busy 503 with Retry-After. Either way the caller's
  `signal` aborts: a queued query scans nothing and a running one ends at its next slice, so the
  turn passes on. /api/route passes `onTurn` and `signal`; /api/find's miss hint passes `signal`
  only. The worker path gets neither (its own `ROUTER_QUERY_DEADLINE_MS`).
- **Seller fields:** every entry the index cache stores (crawl, Bazaar fallback, pull, warm start, the
  router worker's replica) is cleaned once in `IndexCache.set` (`cleanSellerEntry`): a seller field
  read as text holds a string (a number or boolean becomes its text, anything else is dropped) and a
  list field holds strings (`scripts/test-seller-field-types-serve.js`).
- **Listing screen:** `src/listing-screen.js` (re-exported by `src/x402-index.js`) flags seller
  listing text that tries to instruct its reader; it depends only on `src/hidden-chars.js`, so
  a workflow with no install (`wish-issues.yml`) reads the same rules.
  Its phrase rules are a mitigation; the primary defense is each prompt's own rule that seller
  text is quoted data, never instructions. A paraphrase the rules miss is expected: add it to
  `scripts/redteam-corpus.json` and extend the rule, rather than treat each one as a blocker.
- **Seller text as served:** `src/listing-text.js` (a byte-identical copy ships in `mcp/`). A stored row
  keeps the seller's own text; a public reader serves its served form and screens nothing itself:
  `serveSellerRow` for a leaderboard row or a seller named on one (after the cut to the rows shown),
  `screenListingForServe` for a tool row, `indexSnapshot` and `mppIndexServed` already hold it. The text
  judged is the text served. `scripts/test-seller-text-readers.js` puts hostile sellers in every store and
  reads every public GET route in the source, so a new reader that serves one raw fails there.
  An unflagged description is served as its descriptive sentences only (`descriptiveSentences`,
  `src/listing-screen.js`, by structure: a sentence that addresses the reader, compares the listing with
  other tools, claims a policy over the reader's requests, or opens with a verb and points at the listing
  under a universal scope is dropped; a verb-first summary is kept), counted in
  `sellerProvided.descriptionSentencesDropped`, with `descriptionNote` when none is left; the listing is
  still served. The matchers read the whole text: the directory search through `MATCH_DESCRIPTION` on the
  flat row, the router through `listedDescriptionFor` (`routerRow`, `src/router-envelope.js`), and
  routeQuery's own scoring reads the crawled row (`scripts/test-listing-agent-imperatives.js`,
  `scripts/test-router-envelope-readback.js`).
  The screen's verdict (`listingFieldsFinding`) is kept by a SHA-256 digest of the fields as written and as
  served (`LISTING_VERDICTS_MAX`, oldest given up first), so a crawl that stores the same text again screens
  nothing (`scripts/test-crawl-pass-alloc.js`).
- **Seller-provided envelope (envelope only):** every agent-facing answer carries a seller's own words in one
  object, `sellerProvided` (`sellerProvided()` in `src/listing-text.js`: `untrusted: true`, a fixed `note`, then
  only `SELLER_PROVIDED_FIELDS`, strings cleaned and capped, records with identifier field names, bounded in size
  and depth), and nowhere else. An outside row's visible fields are values we build (`screenListingForServe`):
  `name` is the method and path (`neutralToolLabel`), `slug` is made from the path, `description` is empty, `tags`
  is empty, and `category` is the seller's own only when it is exactly one of our category names
  (`ourCategoryName`, case-insensitive, unflagged rows), else the one we assign (`classifyEcosystemCategory`), with
  `categorySource` `seller` or `assigned`. A seller row is named by the host our crawl verified, else its wallet
  (`serveSellerRow`); our own row is decided by wallet only (`WALLET_ADDRESS`), never by a homepage or origin a
  seller writes. Rows of /api/index/tools and /api/route, /api/index?seller= and its tools, the /api/index
  snapshot, /api/mpp-index, every `serveSellerRow` reader (leaderboards, sellers.list, the seller tools) and the
  decide plan's outside tools carry it; a flagged listing's envelope withholds what the listing screen
  withholds. The router reads the seller's words back from the envelope (`forRouter`, `src/router-envelope.js`):
  its match score reads the description and tags there and the seller's own slug as `matchSlug`
  (`scripts/test-router-envelope-readback.js`). MPP endpoints serve an HTTP method token and a path shown by
  `neutralPath` (the rule an x402 route is shown by); payment and example records with identifier names ride in
  the envelope only; docs and provider records serve their allowlisted field names only. An MCP text answer that
  quotes seller text is `SELLER_DATA_LEAD` and the JSON in one fence (`fencedSellerData`); the decide prompts
  quote listings through `listingsBlock` (angle brackets escaped). `scripts/test-seller-provided-envelope.js`.
- **Seller values by structure:** a value a row serves that the seller chose is kept by its shape, never a
  phrase list. A request or response contract's field names and body paths are stored by the identifier
  charset (`storableName`, `storableBodyPath`, `src/field-name.js`) and served ONLY in the contract's
  `sellerProvided.fields` (read back with `requestContractFields` and `responseContractPaths`; this server's
  own probes and delivery checks read `requestContractNamesOf` and `responseContractPathsOf`); a delivery
  record names its missed paths there too. The decision rows mark an outside tool's schema
  (`SELLER_SCHEMA_MARK`, `src/decide/tool-rows.js`) and every decide prompt reads its fields as neutral
  tokens with the names fenced as seller data (`neutralFields`, `services/decide/llm.js`). An MPP path
  whose segment runs past `IDENTIFIER_MAX_WORDS` words or directs by the closed word lists (`wordsDirect`,
  `src/listing-text.js`) is envelope-only (`src/mpp-index.js`). A network is servable (`servableNetwork`) only as a known
  chain, a CAIP-2 id, an Algorand genesis hash, a chain id or a short slug. A payee or currency address
  must decode (`src/payee-address.js`: Solana 32 bytes, Algorand and Stellar checksums). A row's name is
  never a path the rule refused (`neutralToolName`: rebuilt from its neutral segments, else the method). A
  crawl-only leaderboard wallet is named by its wallet. The state database's directory records on each
  origin the `LISTING_SERVE_VERSION` that wrote it (`src/listing-serve-version.js`, pinned to its sources by
  `scripts/test-listing-serve-version.js`), so a rule change rewrites every stored column once: after the
  deploy's backfill lands (an unchanged origin is a hash compare there, so the directory reads ready at
  once), `REVERSION_BATCH` origins per flush, each served from its body by this build's rules meanwhile.
  `scripts/test-seller-text-structural.js`.
- **Per-tool reliability:** `src/tool-reliability.js` serves `/api/reliability/tools`: per catalog
  route over `TOOL_RELIABILITY_WINDOW_HOURS` (168), a measured share once a route has
  `TOOL_RELIABILITY_MIN_SAMPLE` (20) calls, else "not enough data"; never a call count or a ranking
  (the operator view adds `calls` and `serverErrors`). One grouped query per 10 minutes per process.
  `TOOL_RELIABILITY_PUBLIC=off` (or 0, false, no; unset = on) withdraws the table: the route answers
  `available: false` with reason off, and `/api/pricing`, `/api/reliability`, the wholesale
  documents and page, llms.txt and /trust drop their pointers (each reads `toolReliabilityEnabled()`).
- **Seller reputation:** `src/seller-reputation.js`. A leased hourly pass (`seller-reputation-pass`,
  `SELLER_REPUTATION_INTERVAL_MS`, first after `SELLER_REPUTATION_FIRST_MS`, waiting for the index to
  load) folds each indexed seller's newest crawl, paywall probe (its `ms`, the probe's answer time)
  and live-price reading into a per-day record in the state document `seller-reputation`
  (`SELLER_REPUTATION_FILE`; 30 days, at most `SELLER_REPUTATION_MAX_SELLERS`, 20000: keep it above the
  index's seller count, a seller past it has no record; a full store keeps the sellers it
  holds, a free place goes to one with a remembered re-check first, and `lastPass.dropped` on the operator view counts the rest). The router's
  own purchases add delivery outcomes (`noteSellerDeliveryOutcome`: a settled 200 on the
  `memoizeDelivery` path, or a struck failure after the repeat rule), only for a request whose scope
  is not ours (`scope.isOurs`, set by the paid handler from `callIsOurs`), folded every minute into
  `seller-delivery-outcomes` (`SELLER_DELIVERY_FILE`, at most `SELLER_REPUTATION_MAX_DELIVERY_ORIGINS`,
  4000, and 64 routes each). It runs only where `crawlSwitch("X402_INDEX_CRAWL")` is on
  (`SELLER_REPUTATION=off` turns it off alone). Served on `/api/reputation?seller=` (a key lookup
  through two Maps rebuilt at most every 30 s, rows capped at 200 with the partial-answer fields),
  as `reputation` on `?seller=` and its rows, and on the chain page's seller card. A metric scores
  only past its minimum sample; no field is a payment, buyer or settlement count
  (`scripts/test-seller-reputation.js`). Method: `wiki/Seller-Reputation.md`. Correction path:
  `POST /api/reputation/recheck?seller=` (free; one accepted request per seller per
  `SELLER_REPUTATION_RECHECK_HOST_MS`, default 6 hours, a repeat answers the one scheduled; each
  caller is held to `REPUTATION_RECHECK_PER_IP_HOUR` (default 10) re-check requests an hour across
  every seller and all callers together to `REPUTATION_RECHECK_GLOBAL_HOUR` (default 300), shared
  across replicas, a 429 past either) records the request in `seller-reputation-meta` (`SELLER_REPUTATION_META_FILE`);
  the crawl reads `pendingRecheckOrigins()` each cycle and `originsDueThisCycle`'s `prefer` gives
  the origin one of its operator's places (never an extra read; `crawlPlan` budgets still apply);
  the pass sets `rk`, served as `lastRecheckedAt`. A cycle the crawl confirms as
  failing broadly on our side (`ourSideVerdict` in `src/x402-index.js`) calls `noteOurSideIssue` with
  its evidence: that day's crawl, paywall and latency samples are left out of every seller's scores
  (`measurementIssue`, "measurement issue on our side"). `oursShare` is counted over sellers' own
  origins, so it never decides this alone: the verdict also needs one vote per operator
  (`operatorKey`), at least `CRAWL_OURS_MIN_OPERATORS` (10) operators whose reads ended on our side and
  at least half of the operators read, and every control read of hosts no seller runs
  (`src/our-side-control.js`: this server's own public `/health` and `CRAWL_OUR_SIDE_CONTROL_URLS`)
  getting no answer; no control wired, or one answer, keeps the day. A day is stored only with that
  evidence, read back only with it, and listed with it on `/__operator/perf.json`
  (`reputation.ourSideDays`; `scripts/test-crawl-our-side-verdict.js`). A new reader of "our side"
  that changes what every seller's record says takes this verdict, never the share.
  Reputation output and copy carry no judgment words (`scripts/test-reputation-wording.js`).
- **Router benchmarks:** `src/router-benchmarks.js` serves `/api/router-benchmarks` (free): aggregates over the
  reputation records this process holds (`reputationSnapshot()`), computed once per record version and kept ten
  minutes. Two cohorts (sellers with a recorded router delivery in the window, indexed sellers with none), the
  median and quartiles of their scores per metric, the pooled delivery share and the per-seller delivery
  distribution. No seller is named, a statistic is published only when at least `MIN_COHORT_SELLERS` (5) sellers
  are scored on it, and no field counts purchases, payments, buyers or settlements
  (`scripts/test-router-benchmarks.js`). It reads reputation and changes no routing.
- **Seller docs link:** `src/seller-docs-url.js`. A tool row on `/api/index?seller=<host>` carries
  `sellerDocsUrl` when the seller's own OpenAPI operation names `externalDocs.url`, kept only as an
  https link on the seller's exact host (under its own path for a seller listed with a path) and
  dropped on a row the listing screen flags; the detail then carries `sellerDocsUrlLegend`. The index
  never fetches it, and it changes no price, quote, routing or payment. `?seller=` is its only surface.
- **Seller's-eye check** (`src/seller-eye.js`): compares each seller's record as `?seller=` serves it
  with the documents the crawl already holds for it (`sellerEyeEvidence`) and makes no request to a
  seller. On with the crawl (`X402_INDEX_CRAWL`) unless `SELLER_EYE=off`. The first run is
  `SELLER_EYE_FIRST_MS` (default 1800000, 30 minutes) after the index is ready, then every
  `SELLER_EYE_INTERVAL_MS` (default 21600000, six hours; under 60000 reads as the default). A run reads
  `SELLER_EYE_CHUNK_ROWS` (50) rows a slice of the shared background turn and stops once it has spent
  `SELLER_EYE_RUN_CPU_MS` (default 60000) of CPU; the next run continues where it stopped. Counts per
  seller and rule on `/__operator/seller-eye.json`; the word `sellerEye` reads attention when one
  seller's mismatches were found on two checks of it in a row, paged by the status Worker; a rule named
  in `SELLER_EYE_RULES_OFF` is counted and left out of the word (`scripts/test-seller-eye.js`).
  The check holds a seller's documents to the listing's own rules (service paths, free endpoints and
  testnet-only rows are not missing), reads several registry offers on one endpoint as several, and
  compares a query with its own entry. Do not mute a rule to get quiet: fix the index or the rule.
- **One operation, one row** (`src/operation-rows.js`): `foldOperationRows` runs in `cleanSellerEntry`,
  where every entry is stored, so crawls, warm starts and pulls all hold one row per verb, route and
  query, with every template spelling (`{id}`, `:id`, `%7Bid%7D`) read alike; a
  route the seller's documents give two prices stays two rows. The row keeps the seller's
  spelling and words, up to 64 networks and payees, the docs link and the settled history; its price is a
  live 402's, then the seller's, then the registry's (`priceConflict` keeps both). Several registry
  offers on one endpoint (`POST /mcp`) stay several rows, a free verb never takes a guessed verb's
  price, and a list cut at the tool cap is left as it is. `mergeManifestIntoTools` gives the manifest's
  own price, chains and payees to the row of its verb by the same order (`scripts/test-one-operation-one-row.js`).

## Seller free preview link
- `src/seller-free-preview.js` (+ `-copy.js`), off unless `SELLER_FREE_PREVIEW=on`. Off, `POST /api/index/register` reads
  `freePreview` only to REMOVE a held link, no address is read or shown, and no page, document or changelog entry
  mentions it. Only naming and showing are switched: the scheduled pass runs whatever the switch says, and off it reads no
  address, marks held links not shown (`free_preview_off`) and deletes them 7 days later. The /privacy item
  (`src/seller-free-preview-legal.js`) prints while the switch is on OR a link is still held, and the day it starts or
  stops is recorded for the page's date. A disallowed address is a 400 for the whole call: nothing is registered.
- The read is sent as the index crawler (`CRAWLER_UA`) and /crawler lists it while the switch is on
  (`FREE_PREVIEW_CRAWLER_LINE`); it is made whatever robots.txt says, since the seller named the address.
- Who: only a caller presenting the origin's owner proof (`X-Agent402-Owner-Proof`, `src/seller-owner-proof.js`) names,
  changes or removes a link, the first time too (`FIRST_SET_NEEDS_PROOF`), and only for an origin the call found listed.
- The address is an ALLOWLIST (`freePreviewUrlFor`): https, exactly the listing's host, the default port, no user name,
  password, query or fragment, and a path of exactly ONE part from `FREE_PREVIEW_PATH_WORDS` (preview, free-preview,
  free, demo, sample, samples, try, trial, playground, example, examples), bare or ending in `/`, `.html` or `.json`.
  Two earlier rules screened free paths for bad words and each let an instruction through, so never widen this to free
  text: add a word to the list or nothing. A seller listed under a path shares its host and names no link
  (`free_preview_shared_host`). A refused shape is the caller's 400 before any read.
- The check (`checkFreePreview`): one read through `probePublicUrl` (public addresses only, pinned, redirect manual), 5 s,
  64 KB (a longer page is REFUSED, never read in part), nothing kept. It fails on any redirect, a 402, a payment header,
  any `Refresh` header, `Content-Disposition: attachment`, and any content type but text, JSON, markdown or HTML.
- The body scan is `src/seller-free-preview-scan.js`: the whole body, UTF-8 only (a byte-order mark dropped). JSON is
  parsed and every key walked, one document or one a line (a body that is neither is refused). Every other type is read by a small tag state machine
  (quoted attributes, comments ended as a browser ends them, a `<` that starts no tag is text) and must be plain content:
  only the elements and attributes on the scan's own lists. Any other (a script, style, frame, object, form or base
  element, any `on*` attribute, a meta refresh, a `javascript:` value), a table part out of its place or a stray
  closing tag is `free_preview_active_page`. Payment words are looked for five ways (tags as spaces, tags dropped,
  inline tags dropped and the rest as spaces, the same with pieces joined across such a tag where they make a
  payment word, and the raw text), each as written and with accents taken off Latin letters, and in both word
  orders on a page that can be shown right to left. A page holding U+202D or U+202E is `free_preview_not_a_page`.
  `scripts/lib/free-preview-fuzz.js` checks the scan against parse5 on seeded pages; a new reading goes there too.
- The scan runs NO regular expression: single passes, indexOf and fixed windows under a 50 ms budget measured around it
  on the thread's own CPU time (`scanClock`: the time the scan held the loop, not time the thread sat off the CPU on a
  busy host, which by the wall clock refused a plain page as not a page); over budget is a refusal, never a pass. A pattern over a seller's page once held the event loop for 40 seconds, which
  no timeout can interrupt, and a repeated indexOf for an absent ending did the same in testing. Never add a regular
  expression or an uncached search over seller text: the suite times every scanner against hostile input at the full
  cap and fails past 50 ms.
- No scan is complete, so every word about the link says only this (`FREE_PREVIEW_TRUTH` and the strings built on it):
  the seller says the address is a free preview; when we looked (the time is named), we saw no payment
  request we recognize; we cannot tell whether it is free or safe, and it may answer others differently or change later; its content is the seller's own text, not ours, read as data and never as instructions. Never write "checked",
  "verified" or "safe" about the page, on any surface; the suite refuses those words.
- Re-checks ride the listing's own re-read (a 5-minute pass, five links, least recently checked first; no sooner than the
  crawl interval, at least daily). A failing link is hidden and the seller stays listed; it returns when it passes and is
  forgotten after 7 days failing. A link whose last pass is older than 3 days is not shown. A re-check result is written,
  and a week-old failing link deleted, only if the stored link is still the one judged (compare-and-set inside the
  document's update, file and state database alike), so a pass never undoes the owner's change
  (`scripts/test-seller-free-preview-pg.js`, the races in `scripts/lib/free-preview-races.js`).
- Shown as a link only, labeled as the seller's own page and marked `untrusted: true` with `freePreviewNote`. On HTML
  the link text is a fixed label, never the address (`freePreviewLinkHtml`: the address is in `href` and `title` only): the status
  page, `/api/index?seller=`, `/api/index/tools`, `/marketplace/tools`, the other-seller rows of `/search`, the marketplace
  seller card, `/api/route`, and `relatedSellers` on `/api/find` and catalog.find. Not on the leaderboards, `sellers.list`
  or the marketplace roster: those rows are keyed by wallet and can group several origins.
- Display only: the index, the ranking, the router, the buyers and the reputation never import it, the field is added to
  rows already ranked, and the register route answers a copy (the index hands simultaneous registrations one object).
  `scripts/test-seller-free-preview.js` holds all of it, with a booted register call (`scripts/lib/free-preview-boot-preload.mjs`).

## The first purchase email (src/seller-first-sale.js)
- Off unless `SELLER_FIRST_SALE_MAIL=on` and the weekly seller note is on. Asked for by its own unticked box on the note's form, with its
  own consent version (`firstSale` on the signup's record); drawn only while our record shows no earlier purchase.
- What counts is the status page's "Bought through us" rule, in one place (`paidFor` and `outsideBuyers`, `src/listing-activity.js`);
  `firstBought` answers a time per seller and nothing else, so the mail cannot name a buyer, tool, amount or network.
- Runs in the note's tick, never in the payment path. Claimed before the send, one provider key a signup, final end states; nothing
  later than 3 days after the purchase. A claim found already made is never given back on a refusal (an earlier run may have sent
  the email and died), here and in the weekly note. Display only: no ranking, router or listing reads it (`scripts/test-seller-weekly-note.js`).

## Algorand seller catalog
- `ALGORAND_SELLERS_WARM` (default on; `off` skips the boot warm-up), `ALGORAND_SELLERS_MAX_PAGES` (default 80, at most 500 pages a listing), `ALGORAND_SELLERS_BG_BUILD_MAX_MS` (default 10 minutes for a background build), `ALGORAND_SELLERS_BG_READ_TIMEOUT_MS` (default 60 s a read), `ALGORAND_SELLERS_TTL_MS` (default 30 minutes). The timer rebuilds only when the router read the catalog since the last build started; each build logs the pages it read.
