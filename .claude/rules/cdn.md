---
paths:
  - "src/cdn-*.js"
  - "src/async-jobs.js"
  - "src/job-result-ceiling.js"
  - "src/job-read-budget.js"
  - "src/job-progress.js"
  - "src/slow-routes.js"
  - "src/slow-sync-window.js"
  - "src/large-body-gate.js"
  - "src/json-structure-bound.js"
  - "src/tools/fetch-guard.js"
  - "src/mcp-loopback.js"
  - "src/price-webhooks.js"
  - "src/tools/price-webhook-kit.js"
  - "src/coin-alerts.js"
  - "src/policy-alerts.js"
  - "src/tools/policy-alert-kit.js"
  - "src/feature-flags.js"
  - "src/home-markdown.js"
---

# Request edge: CDN, client address, async jobs, large bodies, outbound fetches

Loaded when an edge, job or fetch-guard file is read.

- **Async jobs:** `Prefer: respond-async` on a paid slow route (`runSeconds`, from `EVM_RUN_SECONDS`) answers 202 and a job link (`src/async-jobs.js`, mounted before every payment gate); the call is replayed over 127.0.0.1 with the buyer's payment and settles only on a final 200 (a Tempo push transfer is final before the run); `GET /api/jobs/:id` serves it. Jobs report progress: `status` keeps working/completed/failed, `state` is queued/running/succeeded/failed with `stage`, `progress`, `etaSeconds` and `Retry-After` (`src/job-progress.js`); which routes are slow, and what the 402, /api/pricing, /openapi.json and /llms-full.txt say about them, comes from `src/slow-routes.js`.
- **Job result budget:** a job, connector task or credits job keeps its finished answer in one task record; a route whose answer may pass the default record size (inline video and images) reserves the largest answer its own input can make (`reserveJobResult`, `src/job-result-ceiling.js`: an image tier's `upscale` the resampled size) from one process-wide budget, `JOB_LARGE_RESULT_BUDGET_MB` (default 1024); a run that finds it spent is refused before any payment with Retry-After, never dropped after it. An HTTP async job and a connector task check the budget when the job is made and reserve only once the paid route is about to run its handler (`jobResultTicket`, asked by `admitJobRunStart` in `src/server.js`: the payment verified), checked again then: a run past the budget is refused 503 with Retry-After before its handler and its settle point, so runs made together never pass the budget and a request whose payment is refused reserves nothing; a credits job reserves when it is made (its grant is already signed in). The record's ceiling is always the route's worst case (`scripts/test-job-result-ceiling.js`).
- **Job result reads:** a read of a job's, connector task's or credits job page's or file's result of 1 MiB or more takes its size from one process-wide read budget, `JOB_READ_MEMORY_MAX_MB` (default 512; `src/job-read-budget.js`), and is streamed; a poll the budget cannot hold answers 503 with Retry-After and the result stays kept for the next poll. Reads of one job share one hold and one read of its record (`readHold` `id`, `load`), and one load while it is in flight, hold or no hold (the budget's `loadOnce`); a read holds before it loads: the size the store knows (`resultBytesHint`: a record it made or settled, or one its sweep read, the size kept beside the result as `resultBytes`), else the size it reads without the result (`resultSizeOf`: a working, small or missing record holds nothing), else a provisional hold of the largest record (`largestResultBytes`) counted in the budget but not against the caller's share until it is set to the record's own size once read (`reserve`, `fit`); a job whose size read said working is read without its result first (`readHold` `read`, the store's `getMeta`), so one that finished meanwhile holds its result's size before its record is read; a load not finished in `JOB_READ_LOAD_DEADLINE_MS` (90 s) is given up by its reads, which answer busy, while the load stays in flight and its job's hold stays held until the store read settles (a new read joins it and answers busy, never starting a second read); tasks/cancel, tasks/update and a credits replay read the record without its result (`getMeta`), which the file store keeps apart in a state file beside each record (`<id>.meta`, read only while it is no older than the record and names its size; else the record is read once and its state written); a hold is counted under the keys its request proves (`provenCallerKeysOf`: a credits key the request verified, the connector's sign-in, and the client address; never a payer or sender read from a header, which no paywall verified on these GETs) and an address's networks (`networkGroupKeys`: an IPv6 /64's /56 and /48, an IPv4 /24), and a request that proves neither is the one anonymous caller; a key that holds a result takes at most a quarter of the budget and is refused past the budget, while a caller none of whose keys holds anything is admitted up to half as much again (`JOB_READ_HARD_MULTIPLE`; the heap arithmetic is in `src/job-result-ceiling.js`); a reader is held to a pace (`JOB_READ_GRACE_MS` 30 s, then `JOB_READ_MIN_BYTES_PER_SECOND` 64 KiB/s on average since the answer began: a 100 MB answer may take about 27 minutes) and is cut off below it, its hold given back; a reader cut for its pace marks its keys and networks, and a poll closed before its answer (not a media range a player closes) its own keys only, slow for `JOB_READ_SLOW_MARK_MS` (10 minutes): no grace, its holds count double toward its share, and it is never admitted past the budget. A credits job's file decodes only the bytes a range asks for (`sendBase64Span`) when it is plain base64.
- **Job-done notices:** `JOB_NOTIFY=on` (exactly; off by default) lets an async job or an MCP task name one https URL (`X-Agent402-Notify-Url`, `_meta["org.agent402/notify-url"]`) and one email (`notifyEmail: true`, `X-Agent402-Notify-Email: account`, or the same address typed) for one notice when it ends (`src/job-notify.js`), held in memory only. The email goes ONLY to the proven address: the checkout email on the card-credits balance whose key pays the call (`accountEmailOf` in server.js, `credits.emailOfKey`); any other address, or a call paid any other way (wallet, proof of work, an MCP task), is a 400 before the job, naming no address. Nothing is sent unless the run was admitted: its handler started past the gate (`reportHandlerStarted`) or it answered a served 200; a refused payment sends nothing. Mail is bounded per address and per client (`limiterKey`, an IPv6 client by its /64), every mail carries a stop link whose token t is the address's HMAC under the signing key, signed by s = HMAC(key, "stop-mac|" + t) (`src/job-notify-stops.js`, `/notify/stop`, limited per client 6/min and 40/h; a link whose s does not verify is a 400 and writes nothing; one row per token in the records collection `job-notify-stops`, or a file per token under `JOB_NOTIFY_STOPS_DIR`), and the stop list is read before every send (an unread list sends nothing).
  A Tempo push credential's transfer is final before the call, so neither sync window refuses it directly: `src/slow-sync-window.js` and `src/cdn-sync-window.js` park the refusal on the request with `deferSyncWindowRefusal` and the Tempo gate answers it from `syncWindowRefusalOf(req)` in its push input check (the transfer booked as owed until the same credential returns with the header); server.js defers only while `tempoGateMounted` is true, set right after the gate mounts, so with no gate the windows refuse as for any other payment. That deferred answer applies to a slow route that offers Tempo, of which the current catalog has none: every slow route is long-running (`isLongRunningSlug`), so `tempoOfferedFor` is false there and the gate's binding check refuses the push credential first (`routeRefusal`: long-running, identity-bound, priced above the challenge, free), asks the relay whether the transfer pays the challenge and books a confirmed one as owed the same way; `scripts/test-tempo-push-debts.js` pins that no slow route offers Tempo, so a change that adds one is noticed and covers the deferred path there.
  Through the CDN proxy (`req.viaCdn`), a paid call without the header to a route whose run budget is past `CDN_SYNC_MAX_SECONDS` (default 90) runs as a job only for a client that follows a 202 on its own (agent402-client 0.8.16+) and is otherwise refused with a 504 before any gate, while LLM attempts, image fallback links and route-execute's seller waits are bounded by `cdnSyncLeftMs(req)` (`src/cdn-sync-window.js`).
- **Homepage forms:** `HOME_MARKDOWN=on` (off by default) answers `GET /` as markdown, JSON or plain text when Accept
  names `text/markdown`, `application/json` or `text/plain` and prefers it to `text/html` (`homeForm`,
  `src/home-markdown.js`: weight first, then the order named; a wildcard asks for none). The CDN keeps `/` keyed on its
  address alone, so its cache rule must leave out each of the three, e.g.
  `not any(lower(http.request.headers["accept"][*])[*] contains "text/markdown")`. The server asks its own public
  homepage every minute, once per form, with an Accept the rule matches and it answers in HTML, and sends that form only
  while the CDN answers DYNAMIC (BYPASS is not enough: the rule still covers the request); until then the form's
  requests get the HTML. `scripts/check-home-markdown.js` reads production, first with `--rule-only` (rule changed,
  switch off), then without. Tests: `scripts/test-home-markdown.js`.
- **Status through the CDN:** the CDN replaces an origin 502 or 504 with its own HTML page (our body and
  headers lost) and passes a 503 through. `src/cdn-status-remap.js`, the first middleware, sends a 502 or 504
  as 503 on every request the CDN carried (`req.viaCdn`, or the CDN's CF-Ray marker, which only changes the
  caller's own answer; never an own loopback replay, `isOwnReplay`): a JSON object body gains
  `originalStatus` (a JSON-RPC body keeps its members), every such answer carries `X-Agent402-Original-Status`
  (CORS-exposed), and nothing else changes. Its writeHead hook is the innermost and sets `res.statusCode` back
  to 502 or 504 once the head is written, so the charged-failure and hang-up recorders, monitors, breakers,
  idempotency, credits and the refund ledger read the handler's status as before. The body is changed at
  `res.send` (above the paywall's buffer and compression) and at `res.end` only for a whole uncompressed body.
  `CDN_STATUS_REMAP`: unset = CDN requests only, `all`, `off`. A script reading production reads the written
  status through `originalStatus` or the header (`statusAsWritten` in `scripts/registry-listing-pass.js` and
  `scripts/lib/upstream-outage.js`). The `upstreamStatus` field stays the source's own status.
  An async job created through the CDN records a failed run the same way (`presentedFailure`,
  `remapAppliesTo` read at the 202): `error.httpStatus` 503, `error.originalStatus`, the header in
  `error.headers` and the field in a JSON body; the charge booking reads the run's own status.
  `client/async-job.js` and `mcp/async-job.js` `responseFromJob` rebuild that 503 (and read an older
  502 or 504 record as the same 503). The connector's credits jobs (`src/credits-jobs.js`) answer MCP
  text and are unchanged.
- **Client address:** `trust proxy` is `TRUST_PROXY_HOPS` (`src/trust-proxy.js`): unset or invalid reads 0 with a boot warning (req.ip is the socket address and no X-Forwarded-For counts), production sets 1; with 0, a genuine loopback replay (MCP marker or async-job token) takes the buyer address it carries. `src/cdn-client-ip.js` redefines `req.ip` right after `trust proxy`: CF-Connecting-IP is the client only when the edge-reported peer is inside the embedded CDN ranges (plus `CF_IP_RANGES_EXTRA`) and the header parses as an address; from any other peer it is ignored. `CDN_PROXY` (`cloudflare` or `on`, default off) turns the resolver and the CDN sync window on, and while on a peer's CF-Connecting-IP counts (and the request is `req.viaCdn`) only when it also carries `CDN_ORIGIN_SECRET` in `X-Origin-Auth` (constant-time compare, stripped before handlers), so off or without the secret `req.ip` is the trust-proxy address. Read the client address only through `req.ip`.
  `cdnOrigin` on `/api/gateway-status` reads `unauthenticated` while a CDN-range peer reached the origin without the secret inside the window. Our own loopback replay (an async job's or the MCP connector's, proven by its per-process token or marker on a loopback socket: `isReplay` in `cdnClientIpMiddleware`) carries the buyer's address and no secret and is never counted.
- **Large body structure:** every JSON parser past the global 100 KB (the gate's routes, their `/ref`
  twins, the metered tier) is `boundedJson` (`src/json-structure-bound.js`): the body's structural
  characters outside strings are counted in one byte pass before JSON.parse, and a body past its
  route's bound (`LARGE_JSON_MAX_TOKENS` in server.js, 8,192, wider for the Office builders, the
  long-context judgment and the metered tier) is refused 413 unparsed, a non-UTF-8 charset 415. The
  gate does not verify a credential header, so this, not the header, bounds a forged-header body's
  parse. The connector's large parser counts with the same function. A new large-limit JSON parser
  is mounted through `largeJson` (or `boundedJson`), never a bare `express.json`.
- **Large bodies:** `src/large-body-gate.js` sits before the parsers of the routes that take more
  than the global 100 KB body: it refuses a Content-Encoding (415), answers an unpaid oversized
  body whose price does not read it without reading it, rate-limits the unpaid ones that are
  parsed, and reserves each parse against one in-flight budget (`LARGE_BODY_INFLIGHT_MAX_MB`,
  default 256; 503 with Retry-After when spent), of which one client address holds at most a
  quarter (never less than two of the largest route's bodies). `/mcp` draws its unpaid parses
  from its own pool (half the budget; a connector payment rides in the body, so every large
  `/mcp` message is unpaid at the gate) and reserves four times its body size, the memory one
  message measured; the image routes keep their own pool. An unpaid body read slower than
  `UNPAID_MIN_READ_BYTES_PER_SEC` after `UNPAID_READ_GRACE_MS` gives its place up only when
  another caller needs it: before a newcomer would be refused busy, or while the other
  reservations in its pool (or the whole budget) hold `UNPAID_READ_HIGH_WATER` (three quarters)
  of it; it is then answered 408 `body-read-too-slow` with Retry-After 1 and its place is freed.
  A slow sender alone under those marks (a `/mcp` call with a photo on a phone uplink) is read to
  the end, bounded only by the server's `HTTP_REQUEST_TIMEOUT_MS`. A credential header is not
  verified at the gate, so it exempts no body under pressure: a header-paid body meets the same
  read floor, cut only before a newcomer would be refused busy (never by the high-water check),
  and its per-address pool share holds only under pressure (with the budget under its high-water
  mark a buyer's second large upload is admitted; when another address's newcomer would be
  refused, the over-share body is answered busy); a real buyer at or above the floor's rate
  within its share is never cut. `/mcp` (`paymentInBody`) reads every large message as unpaid whatever its headers.
  Before a newcomer would be refused busy, a held body (any kind, past the grace) whose own rate
  cannot bring the rest of its declared size (the route's limit when chunked) in before the server's
  request timeout (`HTTP_REQUEST_TIMEOUT_MS`, `httpRequestTimeoutMs()`, read by server.js and the gate)
  gives its place up too (408 naming the request limit): it would be ended unserved. A holder that
  finishes inside the timeout keeps its place, and the newcomer is then answered busy.
- **Outbound fetches:** every buyer-supplied URL goes through `src/tools/fetch-guard.js`. A name
  that does not resolve and a private address get one neutral 400 (a host a kit reads on its own passes `ownUpstream: true` to `safeFetch` or `assertPublicUrl`, and the same refusal is our 503, `attribution: "ours"`, `hint: "our-egress"`, Retry-After 5: `ownUpstreamUnresolved`); a resolver that cannot answer
  (EAI_AGAIN and the other transient codes, or a lookup past `DNS_LOOKUP_TIMEOUT_MS`, default 10 s)
  is a retryable 503 attributed to our side (`attribution: "ours"`, `hint: "our-egress"`). The guard resolves with c-ares (`resolveHostAddresses`: every A and AAAA answer, one query per name in flight, each try held to `RESOLVER_MAX_TIMEOUT_MS` so an unanswered query ends near the 10 s bound; the connect-time pin refuses a name when any A answer is private, not only the first), so an unanswered name holds no libuv pool thread; `dns.lookup` (`{all: true}`, inside the same bound, every address checked) runs once only when the name server refuses the query at once (ECONNREFUSED, EREFUSED, ECONNRESET), never on a timeout, SERVFAIL or no-such-name. `resolvePublicAddresses` is the one checked resolve, shared by the connect-time pin and the browser's egress proxy (`worker/egress-proxy.js`), so both refuse the same hosts (192.88.99.0/24, the 6to4 relay block, among the special ranges). A hosts-file-only name reads as unresolved unless that fallback runs, and test stubs go through `scripts/lib/guard-resolver-stub.js` (`stubGuardResolver`, `stubGuardLookup`). A caller URL
  that times out or refuses the connection is a 504 with `attribution: "unknown"` and `hint` `source-timeout` or
  `source-unreachable`, advising to check the URL or retry; the attribution vocabulary lives in `src/upstream-deadline.js`, where a named upstream whose host name does not resolve is `attribution: "unknown"`, `hint: "connect-failed"`, and only a lookup our resolver could not finish is `our-egress`. The MCP connector's loopback replay carries a
  per-process secret in its marker (`src/mcp-loopback.js`); an inbound marker is stripped by the
  first middleware, so only the real replay is exempt from the discovery limits.
- **Price webhooks** (`src/price-webhooks.js`, `POST /api/price-webhook`): a registration keeps an https URL,
  the slugs it watches, its expiry and a keyed digest of its registrant (no secret, wallet or address). **Who is
  bounded:** the registrant (`registrantOf` in `src/tools/price-webhook-kit.js`: the signed payer, a credits key, a
  Tempo sender, the signer of a Solana, Algorand or Stellar payment; any other paid call is a registrant of its own;
  in FREE_MODE, where there is no payer, the client address) holds at most `PRICE_WEBHOOK_MAX_PER_PAYER` (25), and
  its own next one is the 409; nothing is refused for the host a URL names. **Kept only when the call settles:**
  the handler stores the subscription pending and a `req.__onSettled` hook confirms it on a final settled 200 and
  removes it on anything else (`PENDING_MS`, ten minutes, ends one never reported); a pending one is never
  delivered to (`scripts/test-price-webhooks-paid.js`). **Lifetime:** `PRICE_WEBHOOK_LIFETIME_DAYS` (90); the same
  URL again from the same proven registrant renews it in place (same id and secret, no second place against the
  cap); a subscription stored with no expiry gets one lifetime from this build's first store write. **Store
  bound:** expired ones go at every registration and each time the prices are recorded (a boot), and are
  never delivered to in between; from `PRICE_WEBHOOK_MAX` (5,000) a new registration first removes
  the subscriptions whose last delivery was dropped after every attempt and is admitted all the same, up to twice
  that (a 503 with Retry-After); nothing a receiver still answers is removed for room. At boot the catalog's list
  prices are compared with the ones kept and the changes are stored once as a set that one queued delivery per
  watching subscription names (`price-webhooks-note`, leased; at most `MAX_CHANGE_SETS`). The delivery turn
  (`price-webhooks-deliver`, leased, and guarded in the process so it never runs beside itself in file mode) sends
  each through `probePublicUrl` (the host checked, the address re-checked at connect, no redirect followed) with a
  signature header keyed by a secret derived from the signing key and the subscription id: one request at a time
  to a receiving host, `DELIVERY_LANES` (16) hosts at once, `DELIVERY_TIMEOUT_MS` (4 s) for one whole attempt, a
  host that does not answer gets no more that turn and one that answers gets `HOST_TURN_MS` (8 s) of it,
  subscriptions whose last attempt got a 2xx first and one per registrant before anyone's second, no attempt
  started after `TURN_BUDGET_MS` (40 s). A 2xx ends a delivery, a 410 removes the subscription, anything else is
  retried on `RETRY_DELAYS_MS` (per subscription) and then dropped. A documentation host is answered in full and
  nothing is stored. The slug is in the lasting-effect list; removal is the free
  `POST /api/price-webhook/unsubscribe`. `PRICE_WEBHOOK_DELIVERIES` is a runtime switch
  (`src/feature-flags.js`: a flag provider when one is registered, else the variable, else the declared
  default; the provider is Railway's flags while `FEATURE_FLAGS_RAILWAY_TOKEN` is set, unset by default,
  `.claude/rules/ops.md`). Suite: `scripts/test-price-webhooks.js`.
- **Coin price alerts** (`src/coin-alerts.js`, `POST /api/coin-alert`): a second store of `src/price-webhooks.js` (its
  `kind`), so the URL check, cap, settle rule, signature, retries and delivery turn are that code. The message says a
  level was crossed and which way and never carries the price (the source's terms), and no answer or refusal may depend
  on which side of a level the price is on. One leased poller reads every watched coin in one request every
  `CHECK_EVERY_MS`, stops at the day's "screens" ceiling (then hourly), and reads nothing with no alert. An alert fires
  once and ends when delivered. Offered while `COINGECKO_API_KEY` is set and `COIN_ALERTS` is not `off`
  (`src/coin-alert-switch.js`). A dark source trips `containedTurns`. Suite: `scripts/test-coin-alerts.js`.
- **Policy change alerts** (`src/policy-alerts.js`, `POST /api/policy-alert`, `src/tools/policy-alert-kit.js`): a third
  store of `src/price-webhooks.js`. The alert reads its site once when made (policy-finder, no payment of its own; a
  documentation-host receiver is read too, and nothing is stored or sent), keeps the values watched as its baseline, and
  a leased turn each minute reads again at most `CHECKS_PER_TURN` alerts whose last check is `CHECK_EVERY_MS` (a day)
  old, writing the document only when an alert is due or the sweep has work. A field the check did not reach (`not_on_pages_read`) is no change and keeps its
  baseline; the answer's `watching` and every delivery carry `untrustedContent: true`. `POLICY_ALERT_MAX` (default 2000)
  bounds the store; `POLICY_ALERTS_FILE` (default `/data/policy-alerts.json`) holds it on a build with no state database.
  A wallet data request erases a registrant's alerts by their owner digest (`src/subject-wallet.js`). Suite:
  `scripts/test-policy-alerts.js`.
