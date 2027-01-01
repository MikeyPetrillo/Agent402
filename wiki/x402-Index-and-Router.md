# x402 Index and Smart Order Router

Agent402 is not only a seller of 500+ tools: it's also a **routing layer for
the whole x402 ecosystem**. It crawls public x402 sellers, tracks their health,
and lets a buyer ask *"find me the cheapest healthy tool that does X"* across
every seller it knows about.

Three surfaces, all **free** (mounted outside the paywall: discovery primitives
shouldn't cost money, by the same logic as `/api/find`):

| Surface | What it returns |
|---|---|
| `GET /marketplace` | HTML dashboard over the indexed sellers: tool count, network, last-fetched time, rolling health, discovery sources. (`GET /index` is the old path and now answers `301 → /marketplace`; follow redirects or just use `/marketplace`.) |
| `GET /api/index` | The same data as JSON, **one page at a time** (250 max): per-seller `health`, `routable`, totals. `complete: false` and a `Link` header with `rel="next"` while sellers remain, `sellerCount` for the total. `?seller=<host>` returns ONE origin unpaged, with its rolling `history` |
| `POST /api/route` | Smart Order Router / x402 discovery API: `{ query, top, include }` → top-N matching tools across sellers; the router chooses among the sellers listed for the task, and when the judgment model is enabled it picks the listing that actually does the task and reports it in `judged`. `include` = `all` (default) / `external` (exclude Agent402 itself) / `local` |
| `GET /api/reputation` | One seller's reputation as this server measured it over 30 days (`?seller=<host>`): manifest and 402 uptime, responsiveness, price matches listing and delivery (measured from purchases Agent402's router made for buyers), as a verdict and one word per metric; the paid `GET /api/seller-reputation` has the scores, samples and history ([[Seller-Reputation]]) |
| `GET /api/leaderboard` | Top N of the on-chain ranking of sellers by **Base USDC settled volume** (25 default, 50 ceiling, `totalSellers` for the full count); see [[x402-Leaderboard]] |

And one **paid** executing surface built on the same resolver:

| Surface | What it does |
|---|---|
| `POST /api/route/execute` ($0.01) | Resolve a task description (or explicit slug) to the best-matching catalog tool and run it in the same call. Returns `{result, receipt}`: the receipt names the dispatched slug, its price (capped at $0.005 underlying), and how it was resolved. Underlying tool errors pass through with their own status codes. Wallet-only. |
| `POST /api/route/execute-plus` ($0.05) | Same contract, mid budget: underlying tools priced up to $0.04 (the proportional rung), so a $0.02 tool costs $0.05 through the router rather than $0.55. |
| `POST /api/route/execute-mid` ($0.12) | Same contract for the band above it: underlying tools priced up to $0.10. |
| `POST /api/route/execute-max` ($0.55) | Same contract, top budget: underlying tools priced up to $0.50. |
| `POST /api/route/execute-pro` ($3.30) | Same contract for the report-sized tools: underlying tools priced up to $3.00. |

### The execution tier ladder

Five rungs, because one flat price cannot cover both a $0.001 utility and
a $3 report without overcharging almost every buyer:

| Route | You pay | Covers an underlying tool priced |
|---|---|---|
| `POST /api/route/execute` | $0.01 | ≤ $0.005 |
| `POST /api/route/execute-plus` | $0.05 | ≤ $0.04 |
| `POST /api/route/execute-mid` | $0.12 | ≤ $0.10 |
| `POST /api/route/execute-max` | $0.55 | ≤ $0.50 |
| `POST /api/route/execute-pro` | $3.30 | ≤ $3.00 |

Pick the **cheapest rung that covers the tool**. You do not have to guess:
`POST /api/route` already quotes the right one per result in `executeVia`
(`{tool, price, underlyingPriceUsd, resaleMarginUsd}`). Agent402 buys the result
from the seller for its own account and sells it to you: `underlyingPriceUsd` is
the seller's price for that result and `resaleMarginUsd` is our price less the
seller's, our margin as the reseller (`routingFeeUsd` carries the same figure
for one release, a deprecated name). Asking a rung to run
something above its cap returns a self-correcting `409` naming the exact tier
that covers it, or the tool's direct route. A `409` is a `4xx`, so it cancels
settlement: an under-budget attempt costs nothing.

### Refusals before anything is bought

Two refusals are decided from the request alone, before any tool runs or any
seller is paid. Both are `4xx`, so they cancel settlement and cost nothing.

- **`404` for a task this catalog does not do.** A task that asks for a
  capability on the short list in `src/capability-gaps.js` (today: IP
  geolocation, and a coin's price on a past date) and matches no tool named for it is answered `404`, naming the
  capability. Nothing is run. When external execution is available the message
  says to retry with `include: "external"`.
- **`400` for a chat completion without its fields.** When the task routes to
  an outside seller that is a chat completion (its route ends
  `/chat/completions`, or ends `/messages` and its listing says chat) and
  `params` lacks the fields that seller needs, the router tries the next
  candidate first. With none left it answers `400` naming each missing field
  as `params.<field>`. The fields are the ones the seller's published request
  contract requires among `model`, `messages`, `prompt` and `input`; a seller
  that declares none is asked for `model` and `messages`.

### External execution: run any proven x402 or MPP seller in one call

With `include: "external"`, route-execute goes beyond this host's catalog: it resolves the best **external** seller for the task (an x402 seller from the open index, or an **MPP seller on Tempo** from the live-verified [MPP marketplace](https://agent402.tools/mpp-marketplace)), buys the result from them with Agent402's own spending wallet over the seller's wire (x402 or MPP), and sells it to you. One payment from you, one request, cross-vendor and cross-protocol settlement underneath.

The reliability filter is the point. The open ecosystem is full of endpoints that answer a 402 but never deliver a paid result, so route-execute buys from sellers with **proven settled volume** (on Base: on-chain completed deliveries on the [[x402-Leaderboard]]; on Algorand: verification counts from the Algorand facilitator; on Tempo/MPP: recent inbound USDC.e transfers to the seller's own recipient, read on-chain) and then probes the candidate for a live 402 before committing. A Base or Solana seller with no history yet can also be paid, under a small per-call ceiling (on Base, also a rolling daily cap per seller), and is flagged unproven on the receipt. External settlement is **chain-matched**: pay on Base and the router pays a Base seller from its Base spending wallet; pay on Solana and it pays a Solana seller from its SVM wallet; pay on Algorand and it pays an Algorand seller from its AVM wallet; pay over MPP on Tempo and it pays a Tempo/MPP seller from its Tempo wallet, the chain you fund is the chain it spends. (An operator can additionally let Base buyers fall through to Tempo/MPP sellers.) A payment on a chain without a spending wallet gets an honest 409 naming the supported chains, and on x402 a 4xx/5xx cancels your settlement, so you are not charged for a failure. Relayed bodies are marked `untrustedContent` (the seller's output, not ours). Default remains local-only: external routing is an explicit opt-in. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

The full walkthrough (tiers, selection mechanics, chain matching, and a real production receipt with both on-chain settlement transactions) is the [Smart Order Router guide](https://agent402.tools/guides/smart-order-router).

## How a seller gets into the Index

1. **Local catalog**: the Agent402 server's own tools are always present (no network).
2. **Operator seeds**: origins listed in the `X402_INDEX_SEEDS` env (comma-separated) get crawled every 30 minutes.
3. **Auto-discovery**: every hour, the indexer pulls public x402 discovery registries (the list is `discoverySources` on [`/api/index`](https://agent402.tools/api/index)) and adds new origins to the crawl set, capped at 50,000 sellers as a sanity guard. Crawls run through a worker pool with a concurrency limit (`CRAWL_CONCURRENCY = 25`) so a large seed list never floods outbound.

The crawler runs on a production boot only (`NODE_ENV=production`, which the image sets, or Railway's production environment), never under `FREE_MODE` or `CI`; `X402_INDEX_CRAWL=on` starts it on any other boot and `off` keeps it off. The MPP index reads `MPP_INDEX_CRAWL` the same way. A local or test server crawls nothing by default.

Each crawl fetches `<origin>/.well-known/x402` plus the seller's `openapi.json`
when present, runs every request through the SSRF guard (`safeFetch`), caps
response sizes, and records the outcome in a **rolling 5-entry history** per
seller.

**What the manifest carries.** A JSON object with a `resources` array (`tools`, `endpoints`, `services`, `items` and `resourceCatalog` are read the same way).

Each entry is a route URL, or an object with `resource` (or `url`, `endpoint`, `path`), an optional `method` and `description`, and an `accepts` list in the shape the route's 402 returns (`scheme`, `network`, `amount` in base units, `asset`, `payTo`). A one-route manifest may put `resource` and `accepts` at the top level; `x402Version` is optional.

With no manifest the crawler reads `/openapi.json`, then `/agents.json`, then priced Markdown link entries in `/llms.txt`. The example on [/sell](https://agent402.tools/sell#manifest) is parsed by the crawler's own reader in `scripts/test-sell-page.js`.

**Same origin only.** Only routes on the registered origin are listed: an entry
naming another host is skipped, so one site cannot list another's endpoints. A
paid API on a different host from the seller's website registers that host as
its own seller and serves its manifest there.

## Health-aware routing

A buyer routed to a dead seller wastes money. The router takes that seriously:

- **Excluded:** a seller whose recent crawls failed is **not routable** and is skipped by `/api/route`.
- **Brand new:** sellers with no history yet *are* routable: benefit of the doubt for newcomers.
- **Chosen among listed sellers:** the router chooses among the sellers listed for the task.
- **Snapshot:** `GET /api/index` exposes each seller's `health` (0..1) and `routable` flag, a page at a time. The rolling `history` those are derived from is on the single-origin view, `GET /api/index?seller=<host>`, so an operator can audit the decisions for any seller they name; the bulk listing withholds it deliberately, and says so rather than returning it empty.
- **Seller docs link:** a tool row on `GET /api/index?seller=<host>` carries `sellerDocsUrl` when the seller's own OpenAPI operation names `externalDocs.url`. It is unverified: kept only as an https link on the seller's exact host, never fetched, and it changes no price, quote, routing or payment (`sellerDocsUrlLegend` says so on the same answer).

The unit tests for these guarantees live in [`scripts/test-router-health.js`](https://github.com/MikeyPetrillo/Agent402/blob/main/scripts/test-router-health.js)
(eight scenarios, offline: they seed the in-memory cache directly via a test
escape hatch).

### Trust evidence for one seller (`GET /api/x402/seller-trust`, $0.005)

The router's gate, exposed as a tool so a buyer can ask about a specific origin
before routing to it. Pass a seller origin and get back the evidence the router
itself uses: whether the origin is indexed, whether its manifest parses, how
many tools it publishes, which chains it actually advertises, how many settled
calls it has been observed receiving on-chain, and the verdict on whether the
Smart Order Router would spend buyer money there. The gate is returned **field
by field**, so a refusal is explainable rather than a shrug.

It never fetches the seller at call time. This is accumulated crawl and
settlement evidence, not a liveness probe, so it cannot be used to make us
generate traffic against a third party.

### The assembled record (`POST /api/seller-dossier`, $0.05)

`seller-trust` answers the gate's own question. The dossier answers the one
people actually ask, which is "what do you know about this seller": the catalog
with the provenance of every price, advertised wallets against the wallets that
were really paid (own evidence, inherited evidence, and who else claims a shared
payTo), settlement evidence kept per source instead of summed into one
misleading total, the dispatch verdict per chain with its reason and any recent
refusal or delivery failure, and what each route delivered when our router
called it, paid calls and the unpaid non-answers it refused to resell alike.
Written flags, no score. Also offline: nothing is fetched from the seller.
Each catalog row's delivery record is `responseDelivery`; the deprecated
`ourPaidCalls` carries the same value.

### Can it be paid right now (`POST /api/seller-payability`, $0.10)

Both reads above describe what we already know, and neither can tell you whether
a seller's payment path works today. This one buys a real call to find out:
every leg reported, the 402 decoded, the EIP-712 domain checked against the
token it names, the settlement receipt and transaction, and the timing. It
spends USDC from our own wallet, which is why it costs what it does.

## Calling the router

The request forms (everything, outside sellers only, this catalog only) and every field of the answer are on [[Calling the Router]].

## What the router adds

- **Neutral discovery layer.** `include:"external"` lets buyers explicitly route to non-Agent402 sellers. That leaves our own catalog out of the ranking, which makes the same endpoint usable as a public discovery API for the whole protocol, not just our catalog. With our catalog included, the answer's `neutrality` field says where our own rows are treated differently.
- **One integration, the whole ecosystem.** A buyer that integrates Agent402's `agent402-client` SDK or the hosted `/mcp` connector already has access to 500+ local tools *and* can route across every other x402 seller without per-seller wiring.
- **Discoverability that compounds.** Sellers don't have to register with Agent402: appearing in any public x402 registry is enough. The Index pulls them in automatically.
- **Trust signals are checkable.** Health scores are derived from real crawl outcomes, not self-reports. The `history` they are computed from is in `/api/index?seller=<host>` for anyone to verify, one origin at a time. Agent402 advertises this surface in its own [`/.well-known/x402` manifest](https://agent402.tools/.well-known/x402) under the `discovery` field so other indexes and agents can find the router programmatically.

## Related

- [[Architecture]]: where the indexer sits in the request flow
- [[Operations]]: 3-rail attribution (USDC / PoW / Heartbeat) on the operator dashboard
- [[x402-Leaderboard]]: on-chain ranking from the same discovery walk
- [`/api/find`](https://agent402.tools/api/find): local-only resolver (older, simpler)

## x402 Index: Find · Route · Leaderboard

Agent402 is also **the open routing + ranking layer for the whole x402
ecosystem**: it crawls public x402 sellers (the local catalog + an
auto-discovered set from the [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) (Coinbase Developer Platform),
refreshed hourly) and exposes them through three free surfaces: same logic as
`/api/find`: discovery primitives shouldn't cost money.

| Surface | What |
|---|---|
| [`GET /api/find?q={task}`](https://agent402.tools/api/find) | Resolve a task to the best-matching tools (route, price, schema, ready example) |
| [`POST /api/route`](https://agent402.tools/api/route) | Smart Order Router: `{ query, top, include }` → matching tools across sellers (the router chooses among the sellers listed for the task; a judgment model can pick the listing that actually does the task, reported in `judged`). `include=external` excludes Agent402 itself |
| [`GET /api/leaderboard`](https://agent402.tools/api/leaderboard) | **On-chain ranking** of x402 sellers by Base USDC settled volume (callsSettled, totalUsd, uniqueBuyers per seller). **Top N only**: 25 default, 50 ceiling, `totalSellers` for the full count. Pipeline: Bazaar → `eth_getLogs` → per-call ceiling → aggregate. The snapshot refreshes every 12 hours |
| [`/marketplace`](https://agent402.tools/marketplace) | Public HTML dashboard: every seller, tool count, network, last-fetched, rolling health |
| [`GET /api/index`](https://agent402.tools/api/index) | The seller index as JSON (totals, per-seller health/routable flags). **Paginated**: one page of 250 max, `complete: false` and a `Link` header with `rel="next"` while more remain, `sellerCount` for the total. One origin, unpaged and with its crawl history: `?seller=<host>` |
| [`/stellar`](https://agent402.tools/stellar) · [`/algorand`](https://agent402.tools/algorand) | Per-chain marketplace pages: sellers and tools settling on that rail specifically |

```bash
# "I need an OCR tool - find me the cheapest healthy one anywhere on x402"
curl -X POST https://agent402.tools/api/route \
  -H 'content-type: application/json' \
  -d '{"query":"ocr image to text","top":5}'

# "Who are the most-used x402 sellers right now? (on-chain proof, not self-reports)"
curl 'https://agent402.tools/api/leaderboard?top=25&include=external'
```

**Dispatch is labeled, never implied:** every `/api/route` row and `/api/index`
seller carries `routerDispatchEligible` and `routerDispatchReason` (`crawl_failed`,
`network_unknown`, `settlement_required`, `settlement_checked_at_pay_time`,
`eligible`, ...); `executeVia` appears only on a row the router will pay right
now (`executeViaCallableNow: true`), otherwise the tier moves to
`executeViaWhenEligible`. `routable` is crawl readiness, never a promise to pay.
A manifest-priced route is also read live once and then weekly, so the chains
its 402 actually offers reach the row even when the seller's manifest lags.

**Health-aware:** sellers whose last few crawls errored are excluded from the
router (a buyer routed to a dead seller wastes money). Brand-new sellers (no history yet) get the benefit of the doubt.

**Judged fit:** the lexical score rewards a listing whose name repeats the task's
words, so one seller's twenty narrow routes could out-rank a general tool that
does the job. A judgment model now reads a shortlist: at most two rows per
seller, plus the best matches from the local catalog, and moves the listing that
actually does the task to the top; when several do it equally well, the cheapest
wins. It chooses only among sellers the settlement gate admitted, it can say "none
of these" (route-execute then refuses before anything is paid), and it fails open
to the order described in `neutrality`. The tools themselves still run no model; this is only how
the router chooses.

Operators get **3-rail attribution** on the dashboard ([`/api/stats`](https://agent402.tools/api/stats),
`/__operator`, token-gated: it answers 404 without the operator token): USDC vs. proof-of-work vs.
heartbeat-probe traffic are counted separately, and the heartbeat rail is gated
on a `POW_SECRET`-signed token (not a spoofable User-Agent), so the operator
view reflects real external demand.

**For API sellers:** [`/sell`](https://agent402.tools/sell) is the front door:
list an existing x402-speaking API on the index for free with
[`POST /api/index/register`](https://agent402.tools/sell) (health-routed, 0%
take, self-serve, no signup), or install [`agent402-tollbooth`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth) to
put a pay-per-crawl gate in front of a site that isn't x402-native yet.

```bash
# check your live origin first: nothing is paid or listed
curl -X POST https://agent402.tools/api/index/check -H 'content-type: application/json' -d '{"origin":"https://YOUR-API-HOST"}'
# list it (add "replaces":"https://YOUR-OLD-HOST" to move a listing)
curl -X POST https://agent402.tools/api/index/register -H 'content-type: application/json' -d '{"origin":"https://YOUR-API-HOST"}'
# remove it: serve the word remove at /.well-known/agent402-removal.txt, then
curl -X POST https://agent402.tools/api/index/owner-choice -H 'content-type: application/json' -d '{"origin":"https://YOUR-API-HOST"}'
```

A build that is not public yet: paste its manifest, OpenAPI document or 402 at [`/sell#validate`](https://agent402.tools/sell#validate) (`POST /api/index/validate`).

**From code**, the [`agent402-client`](https://github.com/MikeyPetrillo/Agent402/tree/main/client) npm package wraps all of this:
`find()` a tool, then `call()` it, paying automatically (a built-in proof-of-work
for free tools, your x402 wallet for paid ones), with caching and idempotent
retries:

```bash
npm install agent402-client
```
```js
import { Agent402 } from "agent402-client";
import { privateKeyToAccount } from "viem/accounts";
const a = new Agent402();                       // free tier (proof-of-work)
const out = await a.call("hash", { text: "hello world", algo: "sha256" });

// a prepaid credits key pays paid tools on Agent402's own services
const b = new Agent402({ creditsKey: "a402_..." });

// a signer that deposited USDC into Circle Gateway pays the batched accept
// where a 402 offers one (no gas per call); off by default
const c = new Agent402({ gateway: { signer: privateKeyToAccount(process.env.AGENT_KEY) } });
```

`agent402-client` has no dependencies: install `viem` for `privateKeyToAccount`, or pass any EIP-712 signer with `address` and `signTypedData`.
