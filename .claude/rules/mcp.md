---
paths:
  - "src/mcp-*.js"
  - "src/a2a-*.js"
  - "mcp/**"
  - "src/front-door.js"
  - "src/answer-share.js"
  - "src/well-known-search*.js"
---

# MCP connector and agent-facing surfaces

Loaded when a connector or front-door file is read.

- **Connector modules:** `src/mcp-mpp.js` makes wallet-only tools payable on the connector by replaying the call as a
  loopback request to the real paid route; `src/mcp-tasks.js` handles long calls as MCP tasks;
  `src/mcp-skills.js` serves skill packs over the Skills extension (`MCP_SKILLS=on`, `src/mcp-skills-switch.js`): while on, every
  initialize and server/discover answer advertises it (Claude Code gates skills/list on that advertisement and does not
  declare the extension itself), and server.describe names the skills under `workflows`.
  `src/mcp-x402-routes.js` holds internal x402 twins of six fixed-price flagships at `/__mcp-x402/<slug>`:
  reachable only with the loopback secret (anything else is the ordinary 404), rewritten to the tool's route
  and priced by its accepts with resource `/mcp` and an MCP discovery extension; a flagged request the twin
  paywall does not price runs the route's own paywall.
  `src/mcp-x402.js` is the x402 MCP transport codec (`_meta["x402/payment"]` in, payment-required,
  invalid-payment and settlement-failed results, `x402/payment-response` out), pure.
  `/mcp` wires both (`x402Loopback`, off in FREE_MODE): a flagship called by its listed name with a twin
  is asked and paid on the twin, `catalog.call` (and a flagship without a twin) on the slug's own HTTP
  route; the first ask carries the x402 PaymentRequired (JSON in the first text block, and the same
  object as `structuredContent` exactly when it validates against the called tool's listed `outputSchema`,
  or the tool lists none: the SDK client checks any structuredContent against that schema, error results
  included; `fitsListedOutputSchema`, the SDK's own ajv validator; the flagship schemas name no `required`
  field so every flagship's ask carries it, catalog.call's envelope does not) beside the MPP `_meta`
  challenges (`scripts/test-mcp-x402-structured.js`); a
  settlement-pending result carries its fields in `_meta["org.agent402/settlement-pending"]`; a fixed-price
  unpaid offer (a twin's first ask, a free tool's at its limit) is read once per route and reused for 30 s
  (bounded, `offerCacheMax`), a route priced per request every time; MPP wins when
  both are sent; x402 is blocking only (a slow route is refused before the payment is presented; it
  is paid in the call over MPP as a task, and public copy says so). Every text the connector writes
  about paying in the call reads `payWires` (`connectorWires()`, src/connector-pay.js, never in
  FREE_MODE), the account the pages read (`scripts/test-connector-pay-copy.js`).
  **A paying call meets no request count** (`scripts/test-mcp-paying-calls.js`), as a paid call to an HTTP route
  meets none. A tools/call that goes to a paywall with a way to pay (`payingCallOf`: a plausible payment in
  `_meta` that a paywall replay reads, `metaCarriesPayment` and `reachesPaidReplay`, or a paid tool under a
  connector grant) is left off the transport bucket and counted by its outcome: nothing when the route's gates took
  the payment (`noteLoopbackAccepted` at the server's dispatch point, read by `loopbackCallAccepted`; an answer
  under 400 counts as taken too), one hit on the refused-payment bucket (`mcp-refused-payment`,
  `AGENT402_MCP_PAID_REQ_PER_MIN`/`_HOUR`, default 5x the normal one) when they did not and the answer is a 4xx
  (`paymentRefused`: the paywall's 401 or 402, a used authorization, a refused-credential or coverage 429, a cap
  the user set, an input refused before the payment was read) or no paywall was asked. Past that bucket such a
  call is 429 before a server is built. A call the gates accepted, whatever its handler answered, a 5xx, an
  undecided or failed settlement and a replay that never answered are not counted. A request with a paying call
  does not wait behind `AGENT402_MCP_MAX_CONCURRENT` (unpaid requests only): it has a ceiling of its own
  (`AGENT402_MCP_PAYING_MAX_CONCURRENT`, default 8x), and a caller's calls whose payment no gate has taken yet,
  in flight at once, are held to the room left in its refused-payment bucket (503, `Retry-After: 5`, not counted);
  a call leaves that number when its payment is taken (`openLoopbackCall(onAccepted)`). A payment-shaped call that reaches no paywall (a discovery tool, an
  unknown tool, a credential that does not decode) is an unpaid request. The replay carries the caller's address,
  so the HTTP gates bound refused payments there as on the route itself. Every connector limiter (the transport buckets and the free-tier
  tool budget) counts a request signed in through the connector sign-in on its account (the credits key
  its grant pays from) and every other request on its address, an IPv6 caller as its /64
  (`connectorLimitKey`): an account's bucket has one address's figures, so the people of an app behind a
  few shared addresses do not spend each other's (`scripts/test-mcp-account-limits.js`). A free tool at
  its limit offers its route's x402 challenge. A 402
  whose settlement is undecided (retry same-payment or watch-transaction, or settlement_pending) is the
  pending result: the route's hint, no offer. A settle that failed never gets an offer: any 402 carrying a settle
  receipt marked `success: false`, on either wire, is the route's explanation with no offer and the
  transaction to watch when one is named (`buildSettlementUnprovenResult`), since the receipt does not
  say how a settle fallback ended; a 5xx after a payment was presented is the route's answer with no offer
  (`buildPaidRouteFailedResult`). A verify refusal (no settle receipt) keeps its fresh offer. A long call is refused before its payment is read. A twin's unpaid offer is reused for 30 s
  (`scripts/test-mcp-x402-connector.js`).
  The interop suites need the official `@x402/mcp` client, which CI installs with `--no-save` in the
  step before them and `package.json` never lists (an optional peer of mppx would ship in prod).
- **Protocol revisions (SDK v2, `@modelcontextprotocol/server` + `/node`):** `/mcp` serves 2026-07-28 and the 2025 era
  from one `buildServer`. `isLegacyRequest` (the SDK's own classifier, fed `eraProbeOf(req)` and the parsed body) picks
  the path: a request carrying `_meta["io.modelcontextprotocol/protocolVersion"]` (unless it names a 2025-era version the
  transport serves and no 2026-07-28 header contradicts it: `legacyEnvelopeClaim`, `scripts/test-mcp-protocol-versions.js`) goes to `createMcpHandler(..., { legacy:
  "reject" })` (server/discover, the envelope, `Mcp-Method`/`Mcp-Name` checks, `resultType` and `serverInfo` stamped on
  results); everything else (initialize, 2024-10-07 to 2025-11-25) to a per-request `NodeStreamableHTTPServerTransport`
  with JSON responses, byte for byte the SDK v1 answers. Errors keep v1's "MCP error <code>: " message prefix (the local
  `McpError`). The SDK lifts `io.modelcontextprotocol/*` keys out of `params._meta` before a handler runs, on both
  eras: read a per-request client capability from the raw body (`declaredCapabilities`), never from `req.params._meta`.
  Our own answers ahead of the SDK (tasks, skills, the deadline cutoff) carry `resultType` on a 2026-07-28 request, and a
  missing client capability there is a 400. The revision's cacheable results (the four lists, resources/read,
  server/discover) carry `ttlMs` and `cacheScope` at the values `MCP_CACHE_HINTS` states (the SDK writes them on a
  2026-07-28 answer only; `scripts/test-mcp-protocol-versions.js`, `scripts/test-mcp-skills.js`). `scripts/mcp-client-check.js` reads both (`MCP_CHECK_PROTOCOL=2026-07-28`
  uses the v2 client). Neither connector imports SDK v1: `@modelcontextprotocol/sdk` stays a root devDependency only as
  the 2025-era reference CLIENT the interop suites and `mcp-client-check.js` drive (the v1 client is what most hosts
  run), and as mppx's optional peer.
- **Front door:** `src/front-door.js` writes the three lines that lead `/llms.txt`, `/agents.md`
  and `server.describe`; the access line names coins and wires from the rails list and the MPP
  config. The unpaid 402 body carries the access line and the `/agents.md` link only with
  `FRONT_DOOR_402=on` (exactly); otherwise the body is the offer alone.
- **llms.txt short index:** `llmsTxt` (`src/seo.js`) keeps one clause per Key machine surfaces line
  (`surfaceClause`, `SURFACE_CLAUSE_MAX`; an entry in its `brief` list keeps that surface's own words)
  and points at /llms-full.txt, which keeps every line whole. `scripts/test-front-door.js` boot 3 runs
  production's switches plus the batched and channel blocks under the 16,384-byte bound.
- **Orphaned tasks and jobs:** each run names a key (`newRunKey`, `src/mcp-tasks.js`) kept on its
  record (never on the wire; no payer is recorded) and sent on its loopback (`X-Agent402-Via-Run`
  beside the connector's marker, `x-agent402-async-run` beside the job token); the route books it
  on that sale's `run_key` (`saleRunKeyOf`, `src/sale-path.js`; read only beside its proof). An
  orphan is worded from the sales ledger by that key: a sale under it is charged and booked once
  through `onChargedFailure` to the sale's own payer (keyed `task-<taskId>` when it has no tx); none
  under it and no sale of the tool in the window that names no run says no charge is on our books and
  where a payment the wallet shows is checked (`ORPHAN_MESSAGE`, with the Tempo push exception; it
  states the books, never the chain, since a settlement sent just before the restart can land unbooked); anything else
  (an unkeyed sale of the tool in the window, a keyless record from before keys, an unreadable
  ledger) claims neither and books nothing. The ledger is read only once loaded (bounded wait and
  pull); the database sweep leaves an orphan working while it has not loaded, for up to
  `limits.ledgerWaitMs` (5 minutes) (`scripts/test-mcp-task-orphan-charge.js`, `test-mcp-tasks-pg.js`).
- **Shareable answers:** `src/answer-share.js`, off unless `ANSWER_SHARE=on` (exactly); then the answer tool (slug `answer`, also callable as web.answer) takes
  `share=true` and writes a public page after a settled 200 (`/answers/:id`, record at `/answers/:id.json`);
  off, no surface offers it and existing pages serve until expiry. `ANSWER_SHARE_TTL_DAYS` (default 30)
  keeps it (then 410 expired for 90 days), `ANSWER_SHARE_PER_HOUR` (default 60) caps each payer's shares,
  claimed before the call, and `ANSWER_SHARE_DIR` is the file store without the state database. Takedown:
  `POST /__operator/answer-shares/delete {id, note}` (410 removed).
- **Connector sign-in (OAuth 2.1):** `src/mcp-oauth.js` (+ `src/mcp-oauth-page.js`), off unless `MCP_OAUTH=on`
  (exactly) and credits are on sale; off, every route falls through (404) and `/mcp` is untouched. Public clients
  by dynamic registration (https or localhost redirect URIs, or the whole return address of an app listed in
  `NATIVE_APP_RETURNS` with its scheme and reason; any other scheme is refused), authorize with PKCE S256 only, exact redirect_uri,
  state required; the consent page (no framing, CSRF token plus same-origin on every form, its own CSP whose
  form-action names this site, the card checkout and the app's return origin) signs the person in with a code
  emailed to any address, as the balance page's link is (single use, tries, lockout), offers buying a pack by
  card only once signed in, through `credits.createCheckout` with the email and client address (the purchase
  checks, card authentication and limits of `POST /credits/account/buy`; back to the same sign-in, which claims
  the session and accepts it only for that email), and binds one key id and a daily cap. A key frozen by a
  dispute or fraud warning (`disabled` with a `FROZEN` reason) is not offered and pays nothing under a grant
  (`authorizeOn` answers `frozen`). `/start` and `payment.info` name `/mcp/credits` only while both
  `CREDITS_SALES` and `MCP_OAUTH` are on (`creditsConnectorOn`, `src/credits-sales.js`). Codes single-use and short-lived, access
  tokens short-lived, refresh tokens rotated; a spent code or refresh token presented again revokes the whole
  grant. State is three size-capped json-documents (apps, pending sign-ins, grants with codes and tokens as
  digests; `clientStore`/`requestStore` passed from server.js); a registration past the cap evicts the oldest
  app that never completed a sign-in, and such apps are pruned after an idle limit. Pending sign-ins are
  capped per browser (the sign-in cookie it presents names its owner), per address and per wider network (an
  IPv6 /48): a requester over a cap lets go of its own oldest there, or its new request is refused (429),
  never another requester's. Per app, each requester network (a /64) holds at most its share (the smaller
  of the per-address and per-app caps), counted the same way. A full app and a full map make room in one
  order: an expired request, then the requester's own oldest, then the oldest request nobody has acted on
  (no code mailed, no one signed in) of the holder with the most; a sign-in with a mailed code still good
  or a person signed in is never let go for another requester. A full app with only such sign-ins admits
  the newcomer past its cap; a full map with only such sign-ins refuses it (429). Code
  mail (`sendCode`) meters the requester: a per (mailbox, network) share; the mailbox's day ceiling holds
  first sends too, past it a network's first send of the day comes from a fixed per-mailbox allowance the
  size of the ceiling, taken once per wider network (`wideNetworkKey`); a browser holding a live balance-page session for that mailbox (`a402_acct`, also set for `/oauth` while the connector sign-in is on) passes the full ceiling on its own share and a per-mailbox owner count (`send-mailbox-owner-day`; `ownerEmail` in `requestSignIn` on the balance page); one network takes at most `GLOBAL_SHARE` (5%) of the service-wide hourly budget (a /64 and the /48 it sits in each hold one share), and
  once that is spent a network with no send today still gets one code; shared counters are read first and
  counted only for mail that goes out. The balance page's sign-in email (a code and a link) is limited per (mailbox, network)
  with a mailbox ceiling across askers and a fixed first-ask allowance past it, and its service-wide send
  budget still sends a network's first link of the hour. The `/mcp` reader is
  mounted before the connector: a token of ours resolves to a grant (`req.mcpCreditsGrant`) or answers 401
  with `WWW-Authenticate` naming the metadata; no token, or someone else's, passes untouched. `/mcp/credits`
  is the same connector that answers 401 without a token. A paid tool under a grant is replayed with a
  one-call handle (`openGrantHandle`, `X-Agent402-Via-Grant`, read only beside the genuine marker) and paid
  by the credits gate; free tools stay free. The balance page lists grants (app, key, cap, spend today,
  created, last use, coarse network) and changes or revokes them. Lifetimes are `MCP_OAUTH_*`
  variables (docs/configuration.md); every limit (code tries, sends, lockout, per-address rates counted by
  `limiterKey`, so an IPv6 /64 is one address, the bad-token bound, the pending-request cap and the
  document size) comes from the private credits table (`mcpOAuth` in `src/credits-guards.js`), and the
  sign-in stays off without it. A wrong code is counted before it is compared on two shared counters,
  the requester's address and the emailed code (a right code gives its counts back), never per email, so a
  stranger's guesses never lock an email's owner out; an address past its bound is sent no new code. Code
  sends have a global hourly budget and a per-address daily total.
  Tokens carry a server-keyed tag: a made-up token is refused with no store read, a token found bad is held
  as bad briefly, and only failed lookups are slowed (429 past the bound); a valid token is never refused.
  A served answer paid from credits ends with what the gate took (`withCreditsCharge`, `src/mcp-http.js`): the gate tells
  the connector in this process through the grant handle (`noteGrantCharge`, `src/mcp-loopback.js`), never a header, and
  no balance is stated (`scripts/test-mcp-credits-connector.js`).
  A long call (`isLongConnectorCall`) runs as a job in the async job store (`src/credits-jobs.js`): the price is held, the
  connector answers at once with a link (`/r/job/<job id>`, the id its only credential, kept as long as the job), and the
  debit is made only on a final 200; a job past its own bound voids its hold (`grantCallVoided`). A client that declared
  the tasks extension gets the same record as a task (`taskOf`). A debited answer nobody received is owed once
  (`cutLoopbackCall`): not kept by the store, or the person left before the link was written (`onceCallerDone`), which
  also cancels a run still going. After a restart `creditsRunChargeOf` ends the run's hold (`endRun`, by the run key the
  hold carries) before the job is worded (`scripts/test-credits-jobs-pg.js`). `POST /__operator/credits/remove-result` (`{ id }`) takes
  one finished result down at once: its page and file answer 410. An idempotency key on a grant's call is
  bound to the grant and its key id, on `src/idempotency.js` and on the job's link. A tool call's key is its
  `_meta["org.agent402/idempotency-key"]` on every wire; the request's `Idempotency-Key` HEADER is never read for one
  (a client sends one header with every call, a batch shares it). A paid call sent with the header and no `_meta` key
  is served as it was and told so (`withIdempotencyHeaderNotice`, `src/mcp-http.js`: one last text block and
  `_meta["org.agent402/idempotency-key-header"]`; never a refusal; `scripts/test-mcp-mpp.js`, `scripts/test-mcp-credits-connector.js`).
  Under a grant a refusal names no balance and no key. The sign-in pages (one h1 each, errors with
  `role="alert"` tied to their field, a disabled form on lockout with a resend) are held by
  `scripts/test-mcp-oauth-pages.js`. Authorize errors are shown on this site, never redirected to the app's address. A refusal never
  names its check (`scripts/test-mcp-oauth.js`).
- **Directory connector (`/mcp/claude`, `src/claude-directory.js`):** the connector listed in Claude's connector
  directory. The sign-in's reader asks for a token exactly as on `/mcp/credits` (same scope, token rules, daily cap,
  dynamic registration; its own protected-resource metadata and resource), and with no grant the mount is the
  ordinary 404. A token is accepted only on the resource its grant names (`resolveBearer`): `/mcp` and `/mcp/credits`
  are one resource, `/mcp/claude` another; a grant that names none belongs to `/mcp`. It serves only `DIRECTORY_TOOLS` (one dotted name each; a listing lead, then the price, then the catalog's source
  credits, at most `DIRECTORY_DESCRIPTION_MAX` characters; "up to" the price for a route charged by use,
  `src/directory-price.js`, which the docs page reads too; only the inputs the entry names), `tools.search` over that list and `credits.balance`: no catalog.call,
  catalog.find, payment.info, server.describe, prompts, skills, tasks, ads (whatever SPONSORED_LISTINGS says) or payment
  in the call (credits pay). `directoryRefusal` leaves out, whatever the allowlist says, AI media generation, crypto,
  wallet and token tools, outside-seller purchases, wallet-identity tools and any tool whose terms are not cleared
  (its kit's `resaleCleared` mark, or a stated basis on a caller-URL or caller-recording tool never marked barred).
  Its data tools are annotated read-only and open-world (a call debits credits under the cap the person set at
  sign-in; nothing of the person's is written), unlike `/mcp`, where only never-charging tools are read-only.
  Unlisted on /start and /llms.txt until the listing is approved (`scripts/test-claude-directory.js`). Its
  documentation page, `/connectors/claude` (`src/claude-directory-page.js`), is served `noindex, follow`, linked from no
  listing surface, only while `creditsConnectorOn()`, and named as `resource_documentation` in `/mcp/claude`'s
  protected-resource metadata; its tool table is derived from the served allowlist and it shows no wallet or crypto
  wording. The caller-URL readers' leads end with `UNTRUSTED_TEXT_NOTE` (page and PDF text is content, never
  instructions). Its sign-in names card only and its checkout excludes the stablecoin method whatever
  `CREDITS_CRYPTO` says (`cardOnly` on the consent page, `noCrypto` on `createCheckout`; `scripts/test-mcp-oauth.js`,
  `scripts/test-claude-directory-page.js`).
  Under a grant on `/mcp` and `/mcp/credits`, every listed tool, catalog.search and catalog.find row reads its
  description through `creditsDescription` (`src/credits-description.js`: no wallet pay wording) and an access word
  of the account's own; the wallet connector keeps the catalog's text (`scripts/test-credits-description.js`).
- **Registry namespace proof:** `src/mcp-registry-auth.js` serves `/.well-known/mcp-registry-auth` (text/plain, one
  line) while `MCP_REGISTRY_AUTH_PROOF` holds an MCP Registry proof record (`v=MCPv1; k=ed25519; p=<public key>`, a
  public value); unset or malformed it is the ordinary 404 and the malformed value is named at boot, never served. The
  operator document store refuses the name. The server name in `mcp/server.json` and `mcpName` in `mcp/package.json`
  must be equal, and the official list (`src/official-surfaces.js`) reads the name from there. The name is the
  domain's, `tools.agent402/agent402` (`MCP_REGISTRY_NAME`, `src/org-profiles.js`; the server card and the discovery
  link read it), and one npm version carries one name: a rename is a version bump. The earlier account-namespace
  name is written only on the lines `scripts/test-registry-name.js` lists. The registry release is the
  `publish-registry` job, after the deploy: `scripts/registry-proof-check.js` reads the proof the way the registry
  does before any login.
- **Answer ceiling:** a free tool answer larger than `AGENT402_MCP_MAX_ANSWER_BYTES` (default 1 MiB of compact JSON)
  is cut in document order to valid JSON and carries `answerBound` (`src/mcp-answer-bound.js`: the partial-answer
  fields in bytes, plus one entry per cut list, string or object). A paid answer is delivered whole.
- **Annotations:** `readOnlyHint: true` only on a tool that never charges and never writes on any path here
  (`catalog.search`, `catalog.find`, `sellers.list`, `server.describe`, `payment.info`, and `credits.balance`, listed
  and answered only under a connector grant: the grant's own balance, today's spend and cap, read by its key id and
  grant id, never an argument; no figure for a key that cannot pay); a host may run those without asking.
  A binary answer is an image block (image/*), an audio block (audio/*), or else an embedded resource (`{type: "resource", resource: {uri, mimeType, blob}}`: a zip, a video, a PDF); the loopback and the job store read any type `isTextualContentType` (`src/answer-content-type.js`) does not call text as bytes (`scripts/test-mcp-binary-e2e.js`). A binary answer's `X-Dub-Translation` header also becomes a text block and a `translation` field (`mcpBinaryResult`). Every flagship (it can charge) and `catalog.call`, `demand.request`, `decide.feedback` are not read-only;
  `memory.write` is also `destructiveHint: true`. `scripts/test-mcp-http.js` derives this from the free-tier table.
  The stdio package keeps its own copy.
- **Tool fingerprints:** every `tools/list` entry, hosted and stdio, carries sha256 over its canonical definition in
  `_meta["tools.agent402/fingerprint"]`. The algorithm is `src/tool-fingerprint.js`, and `mcp/tool-fingerprint.js` is
  a byte-identical copy (`scripts/test-mcp-fingerprints.js`; `mcp/test.js` reads the stdio listing). The signed
  document at `<connector>/fingerprints.json` is hosted only.
- **429:** the transport limiter's refusal carries `Retry-After` (seconds, from `src/rate-limit.js` `retryAfterSeconds`).
- **stdio package on SDK v2:** `mcp/index.js` runs `@modelcontextprotocol/server` (exact pin in `mcp/package.json`,
  in the signing list of `scripts/test-supply-chain-guards.js`) with handlers registered by method name and the
  `/stdio` transport; `mcp/test.js` drives it with the v2 client (an `mcp` devDependency, so a lane that runs the stdio
  server needs `npm --prefix mcp ci`). Errors are a local `McpError` over `ProtocolError` that keeps the
  "MCP error <code>: " prefix. The SDK lifts `io.modelcontextprotocol/*` keys out of `params._meta`, so a handler that
  needs one reads the raw message. A JSON-RPC batch on the hosted transport counts one limiter hit per message.
- **stdio package first run** (`mcp/test-first-run.js`, run by `mcp/test.js`): `AGENT_KEY` is read with or without
  `0x` (`mcp/wallet-key.js`, the same file as `client/wallet-key.js`); unset, the key `npx agent402-mcp setup`
  (`mcp/setup.js`) stored is read from the OS store (`mcp/key-store.js`, `AGENT402_KEY_STORE`; the key always goes on
  stdin, never argv). `AGENT402_MAX_USD_PER_DAY` / `_PER_MONTH` are UTC caps kept in `spend.json` (0600) under
  `AGENT402_CONFIG_DIR` (`mcp/spend-ledger.js`; only confirmed spend is written; one that waits for the lock is first flushed to a per-process journal beside it, folded in by id; a `spend.json` that went missing while its mark beside the config folder (`spendMarkerOf`) is there refuses paid calls; the lock is taken over through a claim on the one lock judged, `mcp/staged-write.js`; `mcp/test-spend-durable.js`). A 2xx with
  `X-Agent402-Allowance: first-call` and no `PAYMENT-RESPONSE` from the default host's exact origin is labeled
  "One-time free call" and not counted as spent, but its sent payment is held until the authorization expires (the
  client SDK does the same: `freeCalls`, `heldUsd`); from any other host the header alone is a paid call. The key file
  store stages the key under a random name opened O_EXCL|O_NOFOLLOW (0600) and refuses a folder other users can write. Media answers become files in `AGENT402_OUTPUT_DIR` (`mcp/media-output.js`, names made
  from a fixed alphabet); an image up to `AGENT402_MEDIA_INLINE_MAX_BYTES` (default 1 MB) is also an inline image block,
  so the model loses no sight of it; `AGENT402_MEDIA_INLINE=1` keeps everything inline. A suite that spawns the stdio server sets
  `AGENT402_KEY_STORE=off` and temp `AGENT402_CONFIG_DIR` / `AGENT402_OUTPUT_DIR`, so a developer's stored key is never read.
- **Site search endpoint (`/.well-known/search`, `src/well-known-search.js`):** GET `?q=<task>[&limit=N]` or QUERY with the task as `text/plain` or `{"q","limit"}`; JSON, or a Markdown list for `Accept: text/markdown`. Everything that decides the answer is `/api/find`'s: server.js hands the module `serveFindQuery` (the one serving path of `/api/find` either verb and this route: the same ranking, answer cache, per-client search limits and miss rule, so a weak match records a wish unless the operator header is on the request). The route calls `operatorView` itself, so its own refusals (a missing task, a body over `SEARCH_BODY_MAX_BYTES`, refused 413 unread from its Content-Length) vary on the operator header too; `scripts/test-operator-routes-refuse.js` credits every route that names a shared serving function. The path and methods live in `src/well-known-search-path.js` (no imports), which the page shell reads for the `agent:search` meta tags; `/privacy` names the route among the searches whose no-match text is kept (`scripts/test-legal-dates.js`).
- **A2A endpoint (`/a2a`, `src/a2a-http.js`, `A2A_ENDPOINT=on`):** JSON-RPC at version 1.0 only: SendMessage, GetTask, ListTasks, CancelTask; streaming, push and the extended card answer the protocol's errors and the card
  states them false. Text is a search and answers a message (nothing stored); a data part `{tool, input}` is a call and answers a task. A priced call is a replay of its own HTTP route through the connector's loopback, sale path `a2a`:
  no second way of taking money. A waiting task leaves that state once (`leaveWaiting`), and only then is a payment presented; an undecided or failed settlement gets no fresh offer. Tasks: 30 minutes, capped by count and bytes
  overall and per caller, the input only while waiting, readable by the exact id (credits-paid ones by that key too), listed only for a random context id, never in the backup. The card, the registration entry, /docs/A2A and every
  mention follow the switch. On a waiting task a credits key pays only with the data part `{"pay": true}` or the whole call repeated as data, never beside plain text; a signed x402 payment is its own order. A 409 the
  gates answered says neither charged nor not charged (`paymentInUseText`, `/mcp` too). Only a confirmed charge marks a task `paid` (never a payment that was merely presented); a paid task, read or not, is never evicted before it expires, paid tasks have caps of their own, and a full caller is refused before any payment with the time to wait. A paying run
  reserves 1 MB; a larger answer with no room is sent, not kept, and owed if its caller left. A store full of other callers' tasks never refuses a paying caller: its answer goes out in the reply (`resultNotKept`). A shared row is deleted only in the state this replica knew. A credits call's `messageId` (16 characters or more) names it whatever Idempotency-Key header comes with it, and makes the route's Idempotency-Key; the header names it too, through a second record (`of`) that no method reads. A wallet's payment in a new message is answered by the route alone (10 minutes, and never on an identity-bound or lasting-effect tool), because a settled payment can be rebuilt from the chain. A body payment on an unreadable location is refused by
  `sanctionedRegionsGate.afterBody`. `scripts/lib/a2a-schema.js` holds the protocol's shapes; suites `test-a2a-endpoint`, `test-a2a-paid`, `test-a2a-store-pg`, `test-a2a-retention`.
