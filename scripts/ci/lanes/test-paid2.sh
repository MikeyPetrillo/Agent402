# Test list for the test-paid2 lane of .github/workflows/deploy.yml.
# Each "# @step N" section is the body of the deploy.yml step that runs
# `bash scripts/ci/run-step.sh test-paid2 N`; that step keeps its env and services.
# scripts/ci/run-step.sh defines `t` and evaluates the section, so each line runs
# exactly as it would inside the step's own run block.

# @step 1: Offline suites (67 scripts, one process each)
# Native MPP on /mcp (stock MCP SDK client + mppx McpClient pays a wallet-only tool via the real gates; stub facilitator; -32042 wire; RFC 9457 problem on tamper - offline)
t node scripts/test-mcp-mpp.js
# A binary tool answer through a real MCP tools/call on both result paths
t node scripts/test-mcp-binary-e2e.js
# A paid call whose client hangs up is settled once and recorded once as owed (boots a paid server against a slow-settle stub facilitator - offline)
t node scripts/test-hangup-settlement.js
# A granted call answered with any 2xx consumes its payment, so the same payment never runs twice (paid boot, stub facilitator - offline)
t node scripts/test-replay-consumed-2xx.js
# Every rail charges the successes x402 settles (200 to 399): each success status charged once on x402, Tempo and credits, errors never (paid boot, stub facilitator - offline)
t node scripts/test-chargeable-answer.js
# A primary facilitator's ambiguous settle failure (HTTP 500, a dropped connection, an HTML 502) is answered unconfirmed and the authorization booked; a resend settles nothing; a clear refusal books nothing (paid boot, stub facilitator - offline)
t node scripts/test-primary-ambiguous-settle.js
# A signed nonce not in its rail's shape is refused before verify, and the replay identity reads one spelling (paid boot, stub facilitator - offline)
t node scripts/test-payment-nonce-shape.js
# The batch on a paid boot: inputs checked before any runs, the spend guard bounds a reused failing payment, own-origin-only and lasting-effect tools refused (stub CDP origin - offline)
t node scripts/test-batch-paid-guard.js
# A settled answer arrives whole after a long settle: every byte of a large answer and its settlement header, once, on every gate (paid boot, stub facilitator - offline)
t node scripts/test-avm-long-settle-answer.js
# Circle Gateway batched option: the client against a stub (supported, verify, settle, pending resolved on the transfer record, no fallback for a batched payment, gateway-batched
t node scripts/test-gateway-nanopayments.js
# Gateway withdraw script: --amount without --from refuses and names the domains, the signed burn intent expires at the source block plus a bounded window, an unreadable block
t node scripts/test-gateway-withdraw.js
# Per-phase timing of paid calls: verify, handler and settle measured against injected stub delays, filed under the right rail (x402 vs mpp-evm), a hang-up marked gone, summary
t node scripts/test-paid-phase-timing.js
# A paid call holds one shared finish and close listener per response, no module listens on one directly, and no MaxListenersExceededWarning is logged (paid boot, stub facilitator - offline)
t node scripts/test-response-listeners.js
# Stock-data switch on real boots: off hides the tools and packs from every surface and their routes answer 503 with no payment challenge (paid boot, stub facilitator); on (stubbed upstream) restores them and their published examples answer - offline
t node scripts/test-stock-switch.js
# Kalshi switch: off hides the Kalshi tools from every surface, the kit reads no upstream and the routes answer 503 with no payment challenge (paid boot, stub facilitator); on lists them again and a call reaches the handler - offline
t node scripts/test-kalshi-switch.js
# A paid run that never gets paid meets a bound
t node scripts/test-paytime-bounds.js
# A wallet's runs in flight are covered by its balance together on every wire that settles after the handler, and the breaker's hard count holds for calls that arrive together (boots paid servers against chain-like stubs - offline)
t node scripts/test-inflight-burst.js
# The admission's rules: a balance that covers a wallet's calls in flight starts every one, a balance that cannot be read is judged on the wallet's last good read or the allowance of calls at once, Gateway batched terms (offline)
t node scripts/test-inflight-admission.js
# Settle first: on the model and image routes a wallet with no paid sale on the books, and a wallet or authorization holding runs that did not settle, has its payment settled before the upstream call; the order of the settle call and the upstream call read on every x402 exact wire, every refusal of the buyer's input before any settle, every failure after it booked owed in its class, a hang-up, a replay, a restart on the sales ledger, and the same calls with the switch off (boots paid servers against chain-like stubs - offline)
t node scripts/test-settle-first.js
# Settle first on the catalog routes with an upstream cost (search and answer, image generation, speech, transcription, judgment): the settle call before the upstream call, a buyer's mistake and a reached daily ceiling refused before any settle, a failure after it owed in its class and run free on the same payment, the switch off unchanged, and those routes feeding the same budget meter and per-wallet count (boots paid servers against stub upstreams - offline)
t node scripts/test-settle-first-routes.js
# Runs cut short by an x402 payment's own life (an EVM validBefore, a Solana blockhash, an Algorand lastValid round): three are ended uncharged, the wallet's next run is settled before its upstream call and completes, nobody is refused, another wallet and a model that fails fast are untouched (boots a paid server against stub upstreams - offline)
t node scripts/test-short-payment-cut-runs.js
# A Tempo pull's unpaid work is bounded: a wallet with no paid sale is paid before the work on a route with a settle point and served once, a broadcast refused for the wallet's balance counts as an unpaid run, a route that pays upstream budgets a short default run, and on one with no settle point of its own an account whose runs ended unpaid is paid before the handler and served once (paid-wires rig - offline)
t node scripts/test-tempo-unpaid-runs.js
# No answer leaves through the CDN as 502 or 504: sent as 503 with originalStatus and X-Agent402-Original-Status, every reader in the process keeps the handler's status, a run settled first and failed keeps its charged fields and receipt and is booked owed as before, every other status and a direct request unchanged (free and paid boots against stub upstreams - offline)
t node scripts/test-cdn-status-remap.js
# OpenAI and Anthropic models where the company does not serve: another company's model answers, else a refusal before payment; every other country, model and tool as before (paid boot, stub upstream - offline)
t node scripts/test-provider-regions.js
# The refusal record for the gates that answer on their own: a Tempo credential, a credits key and an x402 settle refusal, one count each; a clean paid call records nothing (paid-wires rig)
t node scripts/test-payment-refusals-gates.js
# A payment whose signed transaction text (Solana and Stellar payload.transaction, Algorand paymentGroup) is not strict base64 is refused at intake as transaction-encoding before any verify, never settled or served, and recorded; Tempo's hex transaction is refused by its decoder; canonical payments on every rail and an EVM payment are served as before (paid-wires rig)
t node scripts/test-transaction-encoding-intake.js
# A Tempo push transfer is paid before its handler: its run is never answered the SEC pace's 503, a pull request is, a missing, forged or claimed credential never reaches the handler, and the mark is not kept by a keep-alive socket (paid-wires rig)
t node scripts/test-tempo-push-pace.js
# A header a handler set for its answer is not sent on a refusal: dub on Tempo pull, MPP evm and x402 (boots a paid server - offline)
t node scripts/test-answer-headers.js
# Weekly buyer journey: the snippets, install lines and search tasks read off the served pages, each failure class fails its step, the stock clients pay the docs' example at the list price with a verified receipt, a plan over the cap signs nothing, and the paging rule and workflow (paid-wires rig)
t node scripts/test-buyer-journey.js
# The one-product pages: catalog prices, the printed first call answers its 402 and the printed paid call is served, each page's own OpenAPI document matches the whole one (paid boot, local stubs - offline)
t node scripts/test-focus-pages.js
# OUSD on the Tempo MPP rail: the name resolves in every reader, USDC.e stays the first challenge, an OUSD pull credential verifies and settles, and it is refused where TEMPO_CURRENCY does not list it (boots a paid server - offline)
t node scripts/test-tempo-ousd.js
# Price webhooks on a paid server: a registration whose settlement is refused leaves nothing stored, the registrant is the payer on Base, Tempo and Solana, its own excess is the 409, the same URL again renews in place (boots a paid server - offline)
t node scripts/test-price-webhooks-paid.js
# The conformance document's cells against the code: every wire paid (an error not settled, a success settled with the receipt the cell names, replay and idempotency as claimed), switches flipped change their cells, FREE_MODE offers nothing, and its refund terms are the /terms sentences (boots paid servers - offline)
t node scripts/test-conformance.js
# Signed receipts: the one key format and its refusals, sign and verify with tamper on every field, rotation, the header bound and the cost per call; with a key every settling wire's 200 carries a receipt that verifies and none on an error or a refused settle; without one no receipt and no cell claims it (boots paid servers - offline)
t node scripts/test-receipt-signing.js
# The post-quantum second signature on kept receipts: settings, tamper, rotation, the response head unchanged on every wire, the verify route's answer, nothing signed on request (boots paid servers - offline)
t node scripts/test-receipt-post-quantum.js
# The receipt log through the real server: with the switch on a settled 200 on each wire adds its receipt's hash and a failed call none, the store holds hashes and days only, nothing about an open day is public, a receipt we did not sign is refused; with it unset none of its routes exists (boots paid servers - offline)
t node scripts/test-receipt-log-server.js
# MPP session payments through the server: the 402 with and without the switch, one sale per call at list price, the signed receipt, no sale or debt for a refused call, the sweep, the statement (boots paid servers - offline)
t node scripts/test-mpp-sessions-server.js
# The 402 header ceilings (scripts/test-challenge-size.js, unchanged) against this tree booted with every rail, MPP sessions and signed offers on: the 402s carry the session challenge and the signed offer, and every paid route's 402 leaves 900 bytes under the 16,384 a Node client reads (boots a paid server - offline)
t node scripts/test-challenge-size-sessions.js
# Every paid route's unpaid 402 with every rail and payment switch on (the three Lightning wires, card, sessions, signed offers, Gateway, upto) fits a Node client's 16,384-byte header read, measured on the wire with production's own bytes and a margin counted in; Node's fetch reads the largest one and the connector's loopback reads past the limit (boots a paid server - offline)
t node scripts/test-402-header-budget.js
# Every route's 402 holds at most 16 accepts (the x402 validator's cap) on production's rails and on the widest rail set, and upto is offered only where the settled amount can be lower than the signed one (boots a paid server - offline)
t node scripts/test-accepts-cap.js
# The tailored 402: a wallet that names its network (X-Agent402-Network) gets that network's accepts first, a rail the cap cuts offered to it and paid through a stub facilitator with and without the hint; no hint, garbage and retired hints get the standard 402 byte for byte; every 402 varies on the hint (boots a paid server - offline)
t node scripts/test-tailored-402.js
t node scripts/test-402-proxy-buffers.js
# Naming Gateway batched networks past arc and base, with every rail on: no offer leaves any route, every other accept is unchanged, every 402 stays in budget (boots two paid servers - offline)
t node scripts/test-gateway-extra-networks-402.js
# The bring-your-own-key test fixture is never served in production and no served tool takes a key (a production boot and a test boot, paid mode - offline)
t node scripts/test-upstream-key-fixture-off.js
# Signed offers: the key format and its refusals, sign and verify with tamper on every field and every part of an accept, expiry, rotation, the JWK Set and did:web document, the cache and its cost; with a key every 402 body carries signedOffer and no header changes, without one no field and no route (boots paid servers - offline)
t node scripts/test-offer-signing.js
# Signed receipts beyond a one-piece answer: a settled stream ends with an agent402-receipt comment line no event parser dispatches (and a trailer with TE: trailers) over every byte streamed, on every wire; a credits call is debited before its answer ends and its receipt names the key id and the debit; a card-bought report's receipt covers the checkout and the report text on its page and email; tamper fails (boots paid servers - offline)
t node scripts/test-receipt-streams.js
# Our own upstream caps: each refusal counted per cap and slug, the upstreamCaps word, cached answers not counted, and a refused call never charged on any rail or debited from credits (boots a paid server - offline)
t node scripts/test-upstream-cap-refusals.js
# The audit report on a paid server with a key: one wallet's x402, MPP evm and Tempo calls each carry the receipt their header carried and verify through the public check, the summary verifies, another wallet sees none of them, EVM x402 only, and the store keeps one receipt per settled 200 (boots paid servers - offline)
t node scripts/test-audit-report-paid.js
# Wallet isolation matrix: every wallet-keyed, credits-keyed and bearer-link store driven through its routes; another wallet, a substituted id or a list reads nothing beyond an unknown id, each list states its per-call cap, and a new identity reader or id route must join the table (boots a paid server - offline)
t node scripts/test-wallet-isolation-matrix.js
# A streamed chat, Messages or Responses answer that ends with no answer (all reasoning) is a 502 before any byte and is never settled on any wire; one with content is relayed byte for byte and settled once; a hold commits at the CDN window tail (boots a paid server - offline)
t node scripts/test-stream-empty-answer.js
# A committed stream our own time limit cuts is never charged for what it did not deliver: credits debit the delivered usage or nothing, upto settles the delivered usage, and every fixed-amount wire books the undelivered part owed once, settled first too; a normal end and a buyer who leaves are unchanged (boots a paid server - offline)
t node scripts/test-stream-cap-cut.js
# A card or Tempo challenge must outlive the run it pays for, and the breaker keys an address by its IPv6 /64 (boots a paid server - offline)
t node scripts/test-challenge-life.js
# A paid run ends inside its caller's wait and its payment's life: the connector's deadline, short-lived Solana, Algorand and Tempo payments, the loopback dispatcher's waits and the EVM floor's default (offline)
t node scripts/test-connector-run-limits.js
# What a Solana payment has left is read from the cluster's recent blockhashes: the run and the router's outside purchase end inside it, no read is waited for, and no reading falls back to the fixed figure (offline)
t node scripts/test-svm-blockhash-life.js
# Golden trajectories: 56 fixed route-execute tasks through the real paid server, resolver and payer against a stub seller ecosystem, each graded step by step (candidates, order
t node scripts/test-golden-trajectories.js
# The returning-wallet price end to end: discounted quote and settle for the hinted wallet, another wallet refused at list with the facilitator never asked (boots paid servers, stub facilitator)
t node scripts/test-returning-wallet-paid.js
# A buyer's own upstream key: the 402 quotes the own-key price only with the header, a cheap payment without it is refused unasked, the upstream gets the buyer's key and never ours, a refused key is 401 uncharged, and the key is in no log, answer, event or store (boots a paid server, stub facilitator and upstream)
t node scripts/test-upstream-key.js
# A private request header taken off a request leaves headers, headersDistinct and rawHeaders, and a later headersDistinct read still works (a bare rawHeaders splice made it throw: a 500 on every request carrying the header)
t node scripts/test-request-header-drop.js
# A buyer's own upstream key on the rails whose books read no signed amount (Solana, Stellar, Algorand): the sale is booked, and a charge the buyer left before is owed, at the own-key price, never the list price (boots a paid server on stub chains)
t node scripts/test-upstream-key-rails.js
# One-product MCP endpoint (/mcp/sec): profile lists only the SEC tools, hides the catalog meta tools, /mcp unchanged (boots a free server)
t node scripts/test-mcp-sec.js
# MCP wire: a 2026-07-28 client that opens with initialize is served the negotiated revision; tools/call arguments past the element bound are InvalidParams on /mcp and on the stdio
t node scripts/test-mcp-protocol-input-bound.js
# MCP wire: every listed protocol version is served by header, _meta claim or envelope, with the same payment asks; a made-up version gets the documented refusals (boots a free server)
t node scripts/test-mcp-protocol-versions.js
# MCP wire: a JSON-RPC batch on 2025-06-18 or later is refused whole (400 -32600); a 2025-03-26 batch and single messages are served (boots a free server)
t node scripts/test-mcp-batch-versions.js
# MCP tool-definition fingerprints: tools/list _meta and /mcp/fingerprints.json agree, stay put across a restart, move on any covered edit, and sign with the receipt key (boots two free servers)
t node scripts/test-mcp-fingerprints.js
# Buyer-trust surfaces: the paid answer contract (402 field on and off, 502 on a route call that misses it, unlisted tools unchanged), catalog fingerprints at /api/tool-fingerprints, and the signed spend statement (boots two paid servers)
t node scripts/test-trust-surfaces.js
# Prepared Railway IaC file carries the facilitator and worker service settings as a named partial with unmanaged variables
t node scripts/test-railway-iac.js
# The published packages stage every file through the one exclusive, no-follow helper (mcp/staged-write.js, openclaw/staged-write.js): no temp name from the process id, no writeFileSync then rename outside it
t node scripts/test-staged-writes.js
