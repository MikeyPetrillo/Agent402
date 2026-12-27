# Pay-per-crawl (the Tollbooth)

Agent402 is two-sided. The main server lets **agents buy tools**. The
[`agent402-tollbooth`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth)
package is the inverse: it lets **any site charge the AI bots that crawl it**.

> Put it in front of any site or API: human visitors browse free, while AI
> crawlers and agents pay per request: in USDC over x402 or MPP (including
> native Tempo), or for free by solving a proof-of-work. An open, self-hostable,
> vendor-neutral pay-per-crawl gate you run yourself: no CDN lock-in, no
> Merchant-of-Record, no signup.

### Where to start

| | Best for | Where |
|---|---|---|
| **Run it yourself** | 1–2 sites, you control the deploy | `npm i agent402-tollbooth` · [product page](https://agent402.tools/tollbooth) |
| **Across many sites** | 10+ client properties, one stats collector | [[Tollbooth for Agencies\|Tollbooth-for-Agencies]] |

## Two ways to run it

**Express middleware**: humans pass; known AI crawlers get `402`:

```js
import express from "express";
import { createTollbooth } from "agent402-tollbooth";

const app = express();
app.use(createTollbooth({ price: "$0.002" }));
app.get("/article", (_req, res) => res.send("…your content…"));
app.listen(3000);
```

**Reverse proxy**: wrap any existing site, any language, zero code changes:

```bash
TOLLBOOTH_UPSTREAM=https://your-site.com node tollbooth/index.js
# ...and to take money over x402 AND MPP from env alone (0.8.0). Settling
# x402 needs the x402 packages installed next to the gate (it refuses to start
# without them whenever TOLLBOOTH_FACILITATOR_URL or the CDP keys are set), so
# install all four in one folder and run from there. This one settles on Base
# Sepolia (testnet); for mainnet, set TOLLBOOTH_NETWORK and point
# TOLLBOOTH_FACILITATOR_URL at a facilitator that settles that network:
npm i agent402-tollbooth @x402/express @x402/core @x402/evm
TOLLBOOTH_UPSTREAM=https://your-site.com TOLLBOOTH_PAYTO=0xYourWallet \
TOLLBOOTH_NETWORK=base-sepolia TOLLBOOTH_FACILITATOR_URL=https://x402.org/facilitator \
npx agent402-tollbooth
```

```bash
curl -A "Mozilla/5.0" localhost:4021/article     # human -> 200, free
curl -A "ClaudeBot/1.0" localhost:4021/article   # bot   -> 402 Payment Required
```

## How it works

- **Who pays:** by default, requests whose `User-Agent` matches a known AI/LLM
  crawler (GPTBot, ClaudeBot, CCBot, PerplexityBot, Bytespider and others).
  Google's AI training use is governed by the `Google-Extended` robots.txt
  token rather than a separate crawler user agent, so set that in robots.txt. Classic search indexers (Googlebot, Bingbot) are **not** charged, so SEO
  stays free. Override with `botUserAgents`, or a custom `charge(req)` predicate.
- **This host's own router** is not a crawler: when it buys from you to
  resell the result it identifies itself with `User-Agent: Mozilla/5.0 (compatible;
  Agent402-Router/1.0; +https://agent402.tools/crawler)` and
  `X-Agent402-Via: router`, and pays your quote. See
  [agent402.tools/crawler](https://agent402.tools/crawler).
- **Free rail (proof-of-work):** works out of the box, no wallet. A crawler
  solves a single-use, resource-bound sha256 puzzle and retries with
  `X-Pow-Solution: <token>:<nonce>`: the same hardened scheme the main server
  uses (see [[Paying with Compute]]).
- **Paid rail (x402 + MPP, USDC):** in code, hand the gate your `@x402/express`
  middleware as `x402:` (settlement is reused, not reinvented; the same 402
  gains MPP challenges and `Authorization: Payment` credentials settle through
  it; see [[Paying with x402]] and [[Paying with MPP]]). As a reverse proxy,
  `TOLLBOOTH_PAYTO` + `TOLLBOOTH_FACILITATOR_URL` build that middleware for you
  from env; `TOLLBOOTH_PAYTO` alone only advertises a quote.
- **Price every method you serve** in the middleware's routes: use `"/*"`
  (every method except OPTIONS) rather than `"GET /*"`. A request the gate
  charges passes only with a payment the middleware took, so since 0.11.0 a
  charged method the middleware does not price (POST under `"GET /*"`, or
  OPTIONS under `"/*"`) gets a 402 instead of passing through. Price OPTIONS
  with an explicit `"OPTIONS /*"` route or exempt it with a `charge(req)`
  predicate.

## Native MPP on Tempo + split payments (0.9.x)

Since 0.9.0 the gate can also charge crawlers **natively on Tempo** over MPP's own `tempo/charge` method: a Tempo dollar token settled through Tempo's hosted relay, no x402 facilitator involved. By default every 402 offers USDC.e first and OUSD second, since some agent wallets hold only one of the two. You can optionally split every payment with up to 10 extra recipients in the same on-chain transaction (a platform or agency fee, total strictly less than the price):

```js
app.use(createTollbooth({
  price: "$0.001",
  tempo: {
    apiKey: process.env.TEMPO_API_KEY,        // Tempo API key with the mpp:write scope
    recipient: "0xYourTempoPayTo",
    // currencies: defaults to ["usdc", "ousd"] (USDC.e then OUSD on Tempo mainnet); set currency or currencies to offer exactly what you list
    splits: [{ recipient: "0xPlatform", amount: "0.0002" }], // optional
  },
}));
```

From env on the CLI: `TOLLBOOTH_TEMPO_API_KEY`, `TOLLBOOTH_TEMPO_RECIPIENT` (defaults to `TOLLBOOTH_PAYTO`), optional `TOLLBOOTH_TEMPO_CURRENCY` (token names `usdc`, `pathusd`, `ousd` or addresses; default `usdc,ousd`) and `TOLLBOOTH_TEMPO_SPLITS="0xabc:0.0002,0xdef:0.0001"`. Every 402 then carries one `WWW-Authenticate: Payment` tempo/charge challenge per token next to any evm challenges from the x402 rail; a stock `mppx` client with `tempo.charge({ account })` pays the first it can. The edge gate and the Worker entry do not settle Tempo: this rail needs the Node middleware or the CLI proxy. The gate validates the credential with Tempo's relay **before** your handler runs, buffers the response, broadcasts only after a successful (<400) response, the same settle-after-handler discipline as the x402 rail, and replays it with `Payment-Receipt` and `X-Tollbooth-Paid: mpp-tempo`. A refused credential gets a 402 with fresh challenges and an RFC 9457 `problem` body; credentials are single-use (share a `replayStore` across workers). Since 0.9.2 a relay that reports failure for a payment that actually settled is checked against the chain before the 402 goes out (verification only, never a re-broadcast; `confirm: false` disables). It works with no x402 middleware at all, for Tempo-only tollbooths, and adds no dependency.

## Get paid into a Coinbase Business account

Coinbase Business accounts receive x402 payments from AI agents ([Accept Agentic Payments with x402](https://docs.cdp.coinbase.com/coinbase-business/checkout-apis/accept-x402-payments), Coinbase's documentation). Set `TOLLBOOTH_PAYTO` to the account's USDC (Base) receive address and `TOLLBOOTH_CDP_API_KEY_ID` / `TOLLBOOTH_CDP_API_KEY_SECRET` (a CDP API key; `npm i @coinbase/x402`) and the CLI settles every payment into that account through the facilitator those keys authorize. Coinbase, Coinbase Business and CDP are trademarks of Coinbase, Inc.; Agent402 is not affiliated with or endorsed by Coinbase. Guide with an Express example: [agent402.tools/guides/coinbase-business-get-paid-by-agents](https://agent402.tools/guides/coinbase-business-get-paid-by-agents).

## Beyond UA detection (the cat-and-mouse answer)

UA matching is the default, but it's evadable, so the tollbooth lets you stop
*detecting* bots and instead make access *cost something* (opt-in, defaults
unchanged):

- **`mode`:** `"bots"` (default) · `"all"` (charge everyone but a `free()` match)
  · `"strict"` (charge the AI crawlers and anything that is not a browser, a
  search engine, a link preview or a monitor). A bot that sends a browser's
  headers passes `strict` like a person does; in `all` a disguise gains
  nothing.
- **`adaptive: true`:** proof-of-work difficulty **rises with load** (capped), so
  a high-volume scraper pays escalating CPU per request regardless of disguise.
  Detection is an arms race; economics isn't.
- **Analytics:** `gate.stats()` and a `/__tollbooth/stats` endpoint show requests,
  how many were charged, proof-of-work solves, and USDC collected, so you can see
  how much of your traffic is bots and what it's worth.

## Observe before charging (`observe: true`)

You don't have to flip the meter on cold. **Observe-only mode** classifies every
request as bot vs. human and counts it, but never returns `402`. Deploy for a
week, watch the dashboard fill, then flip the flag off to start enforcing, no
other code changes.

```js
app.use(createTollbooth({ observe: true })); // or TOLLBOOTH_OBSERVE=true
```

The dashboard grows a **"Would charge"** counter, and a request the gate would
charge carries an `X-Tollbooth-Observed: would-charge` header for log
filtering (on the Node gate, the CLI proxy, the Worker and the Next.js
template). On the CLI: `npx agent402-tollbooth --observe`, or
`npx agent402-tollbooth init --observe` to write an observe-mode config.

## Free paths, and what stays free

`/robots.txt`, sitemaps, `/.well-known/*`, `/favicon.ico`, `/ads.txt`,
`/security.txt` and `/llms.txt` are read free by every client in every mode,
so a crawler you charge can still read your crawl rules. `freePaths`
(`TOLLBOOTH_FREE_PATHS`) changes the list. Classic search engines, link
preview fetchers and uptime monitors pass free in the default mode, and
the stats count them in groups of their own.

## A setup problem does not take the site down

The Cloudflare Worker and the Next.js template cannot refuse to start, so with
a missing secret, a missing Durable Object binding or a setting they cannot
read they serve every request and send no 402, and say so in the log and on
the dashboard. The CLI refuses to start instead, naming the setting (a
misspelt `TOLLBOOTH_*` name included). When the x402 facilitator does not
answer, a crawler with no payment still gets the 402 and its proof-of-work,
and a payment attempt gets a `503` with `Retry-After` and nothing is settled. A settlement that gets no answer
is a `503` too, with `charged: "unknown"`: the client sends the same payment
again and is served if it landed. One signed payment buys one page: sent again
after its page was delivered, it gets a `402` that says so. When payments keep
failing, the log and the dashboard say it. The
[tollbooth reference](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#what-happens-when-something-is-down)
has the full table.

## MPP on the edge gate (0.10.0)

The edge build takes MPP through the same `verifyX402` callback it already uses
for x402: with `secret`, `payTo` and `verifyX402` set, every 402 carries a
`WWW-Authenticate: Payment` evm/charge challenge beside the JSON `accepts`
block, and an `Authorization: Payment` credential whose challenge id
HMAC-verifies, is unexpired and was minted for that exact resource is
translated to `PAYMENT-SIGNATURE` and handed to your verifier as if an x402
client had sent it. Built-in USDC table for Base, Celo, Polygon, Arbitrum One,
OP Mainnet, Avalanche C-Chain and Sei; `mppAssetAddress` + `mppAssetName` name any other
token; `mpp: false` turns it off. Settlement authority never moves.

## Durable stats + edge analytics

By default, stats live in process memory. For one Node process, `statsFile`
(`TOLLBOOTH_STATS_FILE`) keeps the counts, and the payments still waiting for
an answer, in a file across restarts. `agent402-tollbooth payments --unknown`
lists the ones to look up, and `payments mark` settles them. On the
edge or across replicas, pass a `statsSink` to aggregate across instances:

```js
// Cloudflare Workers: aggregate across every isolate using KV
import { createEdgeTollbooth, kvStatsSink } from "agent402-tollbooth/edge";
const gate = createEdgeTollbooth({
  secret: env.TOLLBOOTH_SECRET,
  statsSink: kvStatsSink(env.TOLLBOOTH_KV),
});
ctx.waitUntil(gate.flush()); // ensure deltas land in KV after the response
```

On the Cloudflare Worker entry, **`/__tollbooth`** and **`/__tollbooth/stats`**
are auto-mounted before the gate (so they're free and unblockable). With KV
bound, the dashboard shows one consistent number across every colo. Set
`TOLLBOOTH_ADMIN_TOKEN` to make both private: sign in on the page in a
browser, or send `Authorization: Bearer <token>`. Without a token the page is
public and shows counts by group only.

On Next.js / Vercel Edge, middleware can't host endpoints itself, so a
companion **route handler** + dashboard **page** ship as drop-in snippets in
`deploy/nextjs/middleware.js`. The middleware writes via `httpStatsSink` to
the route handler, which persists into Vercel KV / Upstash.

Build your own sink by implementing `{ incr(field, n?), flush?(), snapshot() }`,
for example a Durable Object for strongly-consistent counters, or pipe into Cloudflare
Analytics Engine.

## One-click deploy

Ready-to-copy templates: [`deploy/cloudflare/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/cloudflare)
(Cloudflare Workers), [`deploy/nextjs/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/nextjs)
(Next.js / Vercel middleware), [`deploy/docker/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/docker)
(`docker compose up -d` reverse proxy), and [`deploy/wordpress/`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/wordpress)
(beta: drop-in WordPress plugin, pure PHP classifier, an optional verifier
service you run for the PoW + USDC rails). The Cloudflare Worker and Next.js
templates are proof-of-work only as shipped: the Node proxy or middleware is
what takes USDC. The reverse proxy also serves a live operator
**dashboard at `/__tollbooth`** (and JSON at `/__tollbooth/stats`).

Running 10+ client sites? See [Tollbooth for Agencies](Tollbooth-for-Agencies)
for the multi-site playbook on the self-hosted gate.

## Why it exists

The tollbooth is an open, run-it-yourself pay-per-crawl gate built on the
same 402 + proof-of-work machinery as the rest of Agent402. It turns the project
into both sides of the x402 economy: agents buy capabilities, and sites charge
agents.

Full docs and config table: [tollbooth/REFERENCE.md](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md).
MIT licensed.
