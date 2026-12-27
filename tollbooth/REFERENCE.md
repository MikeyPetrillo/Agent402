# agent402-tollbooth reference

Everything about the gate, in one file. New here? The
[README](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/README.md) is one page and
gets a site running.

- [See it work](#see-it-work)
- [Install](#install)
- [Set up a site in one command](#set-up-a-site-in-one-command)
- [Use it as Express middleware](#use-it-as-express-middleware)
- [Use it with a plain `node:http` server (no Express)](#use-it-with-a-plain-nodehttp-server-no-express)
- [Use it as a reverse proxy (any language/framework)](#use-it-as-a-reverse-proxy-any-languageframework)
- [Run on the edge (Cloudflare Workers, Next.js, Deno, Bun)](#run-on-the-edge-cloudflare-workers-nextjs-deno-bun)
- [Accepting USDC: x402 and MPP on the same 402](#accepting-usdc-x402-and-mpp-on-the-same-402)
- [Native MPP on Tempo (0.9.0)](#native-mpp-on-tempo-090)
- [Configuration](#configuration)
- [How it decides who pays](#how-it-decides-who-pays)
- [Observe before charging](#observe-before-charging)
- [Analytics](#analytics)
- [Durable stats (survive restart, aggregate across instances)](#durable-stats-survive-restart-aggregate-across-instances)
- [Single-use proof-of-work across workers and instances (`replayStore`)](#single-use-proof-of-work-across-workers-and-instances-replaystore)
- [Edge analytics (Cloudflare Worker / Next.js)](#edge-analytics-cloudflare-worker--nextjs)
- [Production checklist (read this)](#production-checklist-read-this)
- [What "payment required" means by default](#what-payment-required-means-by-default)
- [What happens when something is down](#what-happens-when-something-is-down)
- [Going live on mainnet: a checklist](#going-live-on-mainnet-a-checklist)
- [Upgrading from 0.14.7 or earlier](#upgrading-from-0147-or-earlier)
- [Upgrading from 0.10.8 or earlier](#upgrading-from-0108-or-earlier)
- [Notes](#notes)
- [Charge in USDG on Robinhood Chain](#charge-in-usdg-on-robinhood-chain)
- [Legal](#legal)
- [Get paid into a Coinbase Business account](#get-paid-into-a-coinbase-business-account)

## What it is

**Open-source, self-hostable pay-per-crawl for x402 and MPP. Put it in front of
any site or API: humans browse free, AI crawlers and agents pay per request** -
in USDC over the [x402 protocol](https://x402.org), over
[MPP](https://mpp.dev) (the Machine Payments Protocol `Payment` HTTP auth
scheme, settled through the same stack), or for free by solving a
proof-of-work. No platform lock-in, no card processor required, no Merchant-of-Record, no signup.
It is the sell side of [Agentic Finance](https://agent402.tools/agentic-finance),
where agents pay and sites get paid, per request, with no account in between.

Tollbooth is MIT-licensed and runs in front of *any* origin (Express, a reverse
proxy, Next.js, a Cloudflare Worker). You hold the wallet. It answers x402 and
MPP on one 402, including native MPP on Tempo with split payments, and its
**proof-of-work free tier** gives a walletless agent a path through. Built on
the same hardened 402 + proof-of-work machinery as
[Agent402](https://github.com/MikeyPetrillo/Agent402).

## See it work

The demo script is in the npm package:

```bash
npm install agent402-tollbooth
node node_modules/agent402-tollbooth/demo.js
```

```text
agent402-tollbooth: live pay-per-crawl demo

① A human opens the page (normal browser)
   → HTTP 200 FREE  "📄 The Future of Machine Payments: full article text…"
   Humans are never charged.

② An AI crawler hits the same page (ClaudeBot)
   → HTTP 402 Payment Required
   pay with USDC: $0.002 USDC on base → 0x…
   …or free with proof-of-work: a 18-bit sha256 puzzle

③ The crawler has no wallet, so it spends CPU instead
   solved in 0.32s (nonce=100208)
   → HTTP 200 OK (paid via pow)  "📄 The Future of Machine Payments: full article text…"

✓ Pay-per-crawl, end to end: humans free, bots pay (USDC or compute), settled to your own wallet with no signup.
```

## Install

```bash
npm install agent402-tollbooth
```

The Node build requires Node.js 22 or later (on Node.js 26, use 26.15.1 or later: CVE-2026-143945); the edge build runs on any runtime with Web Crypto and Fetch.

TypeScript declarations ship with the package (since 0.12.0): `index.d.ts` for
`agent402-tollbooth` (`createTollbooth`, `TollboothConfig`, the stores and sinks)
and `edge.d.ts` for `agent402-tollbooth/edge`.

## Set up a site in one command

```bash
npx agent402-tollbooth init \
  --upstream https://your-origin.example \
  --public-url https://your-site.example \
  --payto 0xYourWallet \
  --facilitator https://your-facilitator.example \
  --list /articles,/docs
npm i @x402/express @x402/core @x402/evm   # once, in the same folder: the packages that settle USDC
npx agent402-tollbooth --config tollbooth.env
```

Run the three commands in one folder. The gate reads the settlement packages
from its own install or from the folder it is started in, so `npx` finds them
either way; `npm i agent402-tollbooth @x402/express @x402/core @x402/evm` in
that folder pins the gate's version beside them. A proof-of-work only config
(no `--payto`) needs no extra package.

`init` writes `tollbooth.env` (mode 0600): the `TOLLBOOTH_*` settings below, a
fresh `TOLLBOOTH_SECRET` and a fresh `TOLLBOOTH_ADMIN_TOKEN`. `--config <file>`
(or `TOLLBOOTH_CONFIG`) starts the gate from it; a setting already in the
environment wins over the file. Without `--payto` the config charges AI
agents in proof-of-work only; with it, `--facilitator` is required (a
`base-sepolia` dry run defaults to `https://x402.org/facilitator`). `--price`
(default `$0.001`), `--network` (default `base`), `--mode`, `--port`,
`--preset`, `--charge-agents` and `--free-agents` (who pays, below) set the
rest; `--force` replaces an existing file. A setting on two lines of the file
stops the start, with both lines named.

- **Who a new config charges.** `init` writes
  `TOLLBOOTH_PRESET=training+search`: training crawlers and AI search indexers
  pay, and fetchers a person triggered (an assistant opening one page for its
  user) read free. `--preset all` charges those too, `--preset training`
  charges training crawlers only. The library, the CLI, the Worker, the
  Next.js template and the WordPress plugin do the same when nothing is set.
- **Count first.** `--observe` writes `TOLLBOOTH_OBSERVE=true`: the gate
  classifies and counts and charges nothing. Remove the line to start
  charging.
- `--payment-required` (with `--payto`) writes a config with no proof-of-work
  on offer; `--free-paths` sets the free paths (below).
- **The counts survive a restart.** `init` writes
  `TOLLBOOTH_STATS_FILE=tollbooth-stats.json`, in the folder the gate is started
  in; `--stats-file <path>` names another, `--stats-file off` writes none. See
  [Durable stats](#durable-stats-survive-restart-aggregate-across-instances).
- **The dashboard.** The gate serves `/__tollbooth`. Open it in a browser and
  sign in with the `TOLLBOOTH_ADMIN_TOKEN` from the file, or send the token
  from a script: `curl -H "Authorization: Bearer <token>" http://localhost:4021/__tollbooth/stats`.
- **Behind a proxy, pass `--public-url`.** The proof-of-work and the quote
  name the address the site is reached at. Without it the gate uses the
  `Host` the client sent, and warns at start.

`--list` makes the site listable in an x402 index: while the gate settles
payments it serves `/.well-known/x402` free, naming those paths at the gate's
price, payTo and network, and it answers an index's paywall probe and router
(the `Agent402-Probe` and `Agent402-Router` user-agents) with the same 402 as
any other agent. `init` prints the registration call for the Agent402 index:

```bash
curl -X POST https://agent402.tools/api/index/register \
  -H 'content-type: application/json' -d '{"origin":"https://your-site.example"}'
```

## Use it as Express middleware

```js
import express from "express";
import { createTollbooth } from "agent402-tollbooth";

const app = express();

// Humans pass through; known AI crawlers get 402 and must pay or solve a PoW.
// payTo puts a USDC quote in the 402 (or set TOLLBOOTH_PAYTO); without it the
// 402 offers proof-of-work only.
app.use(createTollbooth({ price: "$0.002", payTo: "0xYourWallet" }));

app.get("/article", (_req, res) => res.send("…your content…"));
app.listen(3000);
```

```bash
curl -A "Mozilla/5.0" localhost:3000/article     # human  -> 200, free
curl -A "ClaudeBot/1.0" localhost:3000/article   # bot    -> 402 Payment Required
```

The 402 body advertises both rails:

```jsonc
{
  "error": "Payment Required",
  "message": "…humans browse free; bots pay in USDC via x402 or by solving a proof-of-work.",
  "accepts": [{ "scheme": "exact", "network": "base", "maxAmountRequired": "$0.002", "asset": "USDC", "payTo": "0x…", "resource": "http://localhost:3000/article" }],
  "proofOfWork": { "algorithm": "sha256", "challenge": "…", "difficulty": 18, "token": "…", "rule": "Find a nonce so sha256(challenge+\":\"+nonce) has >= 18 leading zero bits; resend with header X-Pow-Solution: <token>:<nonce>" }
}
```

A crawler that can't (or won't) pay USDC solves the puzzle and retries with
`X-Pow-Solution: <token>:<nonce>` - sub-second of CPU, single-use, bound to that
exact URL.

## Use it with a plain `node:http` server (no Express)

The gate is a `(req, res, next)` function that writes its own answers with
Node's response API, so a site built on `node:http` mounts it in the same
process, with no proxy hop: call it first and run your own handler in `next`.

```js
import http from "node:http";
import { createTollbooth } from "agent402-tollbooth";

const gate = createTollbooth({ observe: true }); // count first; remove observe to charge

http.createServer((req, res) => {
  gate(req, res, (err) => {
    if (err) { res.statusCode = 500; return res.end("error"); }
    res.end("...your content...");               // your existing handler
  });
}).listen(3000);
```

The package is an ES module. A CommonJS site loads it with a dynamic import
(`require("agent402-tollbooth")` is not offered):

```js
// server.cjs, or any .js file in a package without "type": "module"
const http = require("node:http");

async function main() {
  const { createTollbooth } = await import("agent402-tollbooth");
  const gate = createTollbooth();
  http.createServer((req, res) => gate(req, res, () => res.end("...your content..."))).listen(3000);
}
main();
```

`example-http.cjs` in the package is that file, runnable (`node
node_modules/agent402-tollbooth/example-http.cjs`). Notes for a `node:http` site:

- A plain request carries no scheme, so the gate binds proofs and quotes to
  `https://<Host header>`. Set `resourceBaseUrl` (or `TOLLBOOTH_RESOURCE_BASE`)
  to your public address when it differs, for example behind a CDN that
  rewrites `Host`.
- The `x402` option takes the same `@x402/express` `paymentMiddleware(...)` as
  under Express. The gate adds the few request and response helpers that
  middleware calls (`req.header`, `req.path`, `res.status`, `res.json`,
  `res.send` and the like) to the plain request and response before it hands
  them over.
- `gate.stats()` returns the counters as an object: serve it from a route of
  your own, behind your own check.
- Node.js 22 or later is required, here as everywhere in this package. Node.js
  18 and 20 are not supported: the suites run on 22 and 24 only.

## Use it as a reverse proxy (any language/framework)

Point it at your existing site - no code changes there:

```bash
# A dry run on Base Sepolia: x402.org's facilitator settles testnet USDC only.
TOLLBOOTH_UPSTREAM=https://your-site.com \
TOLLBOOTH_PAYTO=0xYourWallet \
TOLLBOOTH_NETWORK=base-sepolia \
TOLLBOOTH_FACILITATOR_URL=https://x402.org/facilitator \
npx agent402-tollbooth          # listens on :4021, proxies humans free, charges bots
```

`npx agent402-tollbooth --help` lists every setting the proxy reads and
`--version` prints the installed version; neither starts a gate. A flag or a
`TOLLBOOTH_*` variable it does not know stops the start and names the nearest
real one (see [A misspelt setting](#a-misspelt-setting)).

For real money, drop `TOLLBOOTH_NETWORK` (Base is the default) and point
`TOLLBOOTH_FACILITATOR_URL` at a facilitator that settles Base mainnet, or set
`TOLLBOOTH_CDP_API_KEY_ID` and `TOLLBOOTH_CDP_API_KEY_SECRET` to settle through
Coinbase's facilitator. [Finding a payment service](#finding-a-payment-service-for-real-money)
says what to look for.

With `TOLLBOOTH_PAYTO` **and** `TOLLBOOTH_FACILITATOR_URL` set, the proxy
settles real money over **both wires** from env alone (0.8.0): it builds the
standard `@x402/express` v2 stack in-process (verify, proxy the request, settle
only on a successful response, exactly once) and mints MPP challenges on the
same 402, so a stock `@x402/fetch` client and a stock `mppx` client both pay.
Install the x402 packages once in the folder you start the gate from (`npm i
@x402/express @x402/core @x402/evm`; they are optional peers so the package
stays dependency-free otherwise, and the CLI reads them from its own install
or from that folder) and pick a facilitator that settles your network
([what to look for](#finding-a-payment-service-for-real-money));
`https://x402.org/facilitator` covers base-sepolia for a dry run. USDC on the EVM chains in `TOLLBOOTH_NETWORK`'s
list (`base` default); other assets and rails use the library API below.
`TOLLBOOTH_PAYTO` alone still only *advertises* a quote (nothing can verify or
settle it, every paid request is refused) and now says so loudly at boot.

In your own Express app the same proxy is `createProxy(upstream)`, mounted after
the gate. When your site cannot be reached, or its answer ends early while the
gate holds it for a payment, the client gets a 502 and the payment (x402, MPP evm
or a native Tempo credential) is not settled.
An answer that ends early after part of it was sent closes the connection, so
the client sees that it is incomplete.

### What the proxy leaves as it is

People get your site as it was. The proxy streams bodies both ways at any size,
answers `Expect: 100-continue`, and passes repeated headers (every
`Set-Cookie`), compression, lengths, ranges and event streams through unchanged.
Set `TOLLBOOTH_MAX_BODY_BYTES` for a limit; a larger body is answered 413.

Your site is told the address visitors use in `X-Forwarded-Proto`,
`X-Forwarded-Host` and `X-Forwarded-For`: from `TOLLBOOTH_RESOURCE_BASE` when it
is set, else from the request itself. **If anything in front of the gate ends
TLS, set it** to your public `https://` address. A site that sends http visitors
to https would otherwise send them round in a circle, and the gate's log says so
when it sees it. A visitor's own `X-Forwarded-*` headers are replaced. To believe
the ones your own load balancer writes, name its address in
`TOLLBOOTH_TRUST_PROXY` (`loopback,10.0.0.0/8`).

`Host` is the public one when the upstream is a private name (localhost, a
container, a private address) and the upstream's own otherwise, which is what a
hosted origin routes on. `TOLLBOOTH_UPSTREAM_HOST=public` or `upstream` sets it
for good. A redirect or a cookie domain that names the upstream is put back on
the public address.

**WebSockets** are relayed to your site and not charged, whoever opens them. This
needs Node 22.21, or 24.9 or later; on an older one the start line says they are
not relayed. In your own app, pass the proxy's handler to your server:
`server.on("upgrade", proxy.upgrade)`. A site that answers an upgrade with
anything but 101 has only its status passed on.

An upstream that is the gate's own address is refused at the start, and a loop
through another proxy is answered 508.

## Run on the edge (Cloudflare Workers, Next.js, Deno, Bun)

The same gate is also built on the Web Crypto + Fetch APIs (`edge.js`), so it runs
anywhere - no Node required. The gate returns a `402 Response` when the client
must pay, or `null` to let it through.

**Ready-to-deploy templates** (copy a folder, don't assemble from docs):

- **Cloudflare Workers** → [`deploy/cloudflare/`](deploy/cloudflare/) - a ready
  `wrangler.toml` + a 3-step deploy guide. Proof-of-work only.
- **Next.js / Vercel** → [`deploy/nextjs/`](deploy/nextjs/) - a drop-in
  gate file (`proxy.js` on Next.js 16 and later, `middleware.js` before it) + a
  3-step deploy guide. Proof-of-work only as shipped.
- **Docker** → [`deploy/docker/`](deploy/docker/) - a `Dockerfile`, its
  entrypoint and a `docker-compose.yml` to run the reverse proxy in front of any site with
  `docker compose up -d` (includes the live `/__tollbooth` dashboard).

The short version of each:

```toml
# wrangler.toml  (full template: deploy/cloudflare/wrangler.toml)
name = "tollbooth"
main = "node_modules/agent402-tollbooth/worker.js"
compatibility_date = "2026-01-01"
[vars]
TOLLBOOTH_UPSTREAM = "https://your-origin.example.com"
# The stock Worker is proof-of-work only: it does not take USDC (see below).
# npx wrangler secret put TOLLBOOTH_SECRET
# The single-use record of solved tokens: the Worker needs it to charge.
[[durable_objects.bindings]]
name = "TOLLBOOTH_REPLAY"
class_name = "TollboothReplay"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["TollboothReplay"]
# optional, for counts that add up across isolates:  [[kv_namespaces]] binding = "TOLLBOOTH_KV"
```

```js
// proxy.js on Next.js 16 and later, middleware.js before it  (full template: deploy/nextjs/middleware.js)
import { NextResponse } from "next/server";
import { edgeGateFromEnv } from "agent402-tollbooth/edge";
const gate = edgeGateFromEnv({ TOLLBOOTH_SECRET: process.env.TOLLBOOTH_SECRET });

export default async function tollbooth(req) {
  return (await gate(req)) ?? NextResponse.next();
}
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
```

**The stock Cloudflare Worker and the Next.js template are proof-of-work
only.** Neither ships a payment verifier, so neither can verify or settle a
USDC payment, and their 402 carries a proof-of-work challenge and no price.
The Worker does not read `TOLLBOOTH_PAYTO` as a quote (set, it is ignored with
a warning). To be paid in USDC, run the Node proxy or the Node middleware in
front of the site (next section), or pass a `verifyX402` of your own to
`createEdgeTollbooth`: a function that verifies **and settles** the payment,
since the edge gate only asks it yes or no.

**A setup problem on the edge does not take the site down.** A Worker or an
edge middleware cannot refuse to start, so an error there would be answered to
every visitor. With a missing or placeholder secret, a missing Durable Object
binding or a setting it cannot read, the stock Worker and the Next.js template
serve every request and charge nothing, as in observe mode, and say so in the
log (a line starting `agent402-tollbooth: NOT CHARGING`) and, on the Worker,
on `/__tollbooth` and in the stats (`notices`). `edgeGateFromEnv(env)` is the
helper both use. A Worker with no usable `TOLLBOOTH_UPSTREAM` also charges
nobody and passes each request on as it came: on a route in front of your site
that is your site. Only on an address with nothing behind it do visitors get an
error, which names the setting. `createEdgeTollbooth({...})` itself still throws
on a bad option, so your own code sees the error where it is made; with no
`secret` it watches and says so.

**Any Fetch-API runtime** (Deno, Bun, custom): `const gate = createEdgeTollbooth({ secret }); const blocked = await gate(request); return blocked ?? fetch(request);`

> On the edge, pass a stable `secret` (PoW tokens are HMAC-signed). For
> single-use replay protection across stateless invocations, supply a `store`
> (e.g. a Cloudflare KV wrapper - the Worker entry wires this for you).
> The `x402:` middleware mode and the native Tempo rail are Node/Express
> features. The edge gate and the Worker entry do not settle Tempo: they mint
> no `tempo/charge` challenge (not in USDC.e, pathUSD or OUSD), because a
> Tempo payment is broadcast after your response is known and the edge gate
> does not see the response. A wallet that pays only on Tempo needs the Node
> middleware or the CLI proxy in front of your site. The edge gate offers proof-of-work plus the `verifyX402` callback,
> and since 0.10.0 **MPP on that same verifier**: with `secret`, `payTo` and
> `verifyX402` set, every 402 also carries a `WWW-Authenticate: Payment`
> evm/charge challenge for the quote, and an `Authorization: Payment`
> credential (HMAC-bound to our challenge, unexpired, minted for that exact
> resource) is translated to `PAYMENT-SIGNATURE` and handed to `verifyX402` as
> if an x402 client had sent it. `mpp:false` turns it off; `mppAssetAddress` +
> `mppAssetName` name a token outside the built-in USDC table (Base, Celo,
> Polygon, Arbitrum, OP Mainnet, Avalanche, Sei).

## Accepting USDC: x402 and MPP on the same 402

The proof-of-work rail works with **zero config**. To also settle real money,
hand the gate your standard, audited x402 middleware (`@x402/express` v2) as
`x402:` - the gate never reinvents settlement, it delegates to it:

```js
import { createTollbooth } from "agent402-tollbooth";
import { paymentMiddleware } from "@x402/express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";

// Base Sepolia (eip155:84532) for a dry run: x402.org's facilitator settles
// testnet USDC only. For real money use eip155:8453 (Base) with a facilitator
// that settles it.
const NETWORK = "eip155:84532";
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: "https://x402.org/facilitator" }))
  .register(NETWORK, new ExactEvmScheme());
const x402 = paymentMiddleware(
  { "/*": { accepts: [{ scheme: "exact", network: NETWORK, price: "$0.001", payTo: "0xYourWallet" }] } },
  server,
);

// For the dry run every client is charged and only a payment opens the gate, so
// your own test client is asked to pay. For real traffic drop `mode` and `pow`:
// AI crawlers are charged, people browse free, and proof-of-work stays on offer.
app.use(createTollbooth({ mode: "all", pow: false, payTo: "0xYourWallet", x402 }));
```

What you get on every charged request:

- **x402 v2 clients pay.** The gate lifts the middleware's `PAYMENT-REQUIRED`
  header onto its own 402, so a stock `@x402/fetch` client negotiates and pays
  as if the middleware were mounted bare. Verify, your handler, and settlement
  run in the middleware's own order (v2 settles after the handler ends the
  response) - exactly once.
- **MPP clients pay** (default on when `x402` is set; `mpp: false` to turn off).
  The same 402 gains `WWW-Authenticate: Payment` challenges (`evm`/`charge`,
  one per EVM chain the middleware advertises among `mppNetworks`, default
  Base + Celo). An inbound `Authorization: Payment` credential whose challenge
  id HMAC-verifies is re-encoded as `PAYMENT-SIGNATURE` and settled by the
  same middleware; the settled response carries a `Payment-Receipt`. A stock
  [`mppx`](https://www.npmjs.com/package/mppx) client works unmodified. The
  codec is dependency-free (no mppx on the server side) and byte-compatible
  with the reference client - proven in the parent repo's CI by a real mppx
  purchase through this package.
- **Proof-of-work first**, unchanged: a walletless agent always has a free path
  (unless you set `pow: false`, as the dry run above does).
- **Only a taken payment opens the gate.** The middleware calls `next()` for a
  request it does not price (a method or path outside its routes, OPTIONS on a
  wildcard). A charged request passes only when it carries a payment and the
  middleware took it (it buffered the response to settle after the handler, or
  set a settlement header); anything else gets the gate's 402. Price every
  method you serve in the middleware's routes (`"/*"` covers every method
  except OPTIONS).

- **One price.** The `accepts` in the 402's body is read off the middleware's
  own header, so a client that reads either is asked the same amount. When
  the gate's `price` names another one, the middleware's is what is asked, and
  the log and the dashboard say so.
- **HEAD takes no payment.** A paid `HEAD` would use the payment up for an answer
  with no page, so it gets the 402 with the terms, and the payment stays good for
  the `GET`.

Set a stable `TOLLBOOTH_SECRET` (or `mppSecret`) so MPP challenge ids verify
across workers - the same caveat as proof-of-work tokens.

### `verifyX402` (legacy, deprecated in 0.7.0)

Older versions took a verify-only callback (`verifyX402(req, opts) => boolean`)
and shipped `x402VerifierFromExpress()` to build one from a payment middleware.
**With `@x402/express` v2 that helper grants on verify and never settles**: v2
settles after the handler ends the response, and the helper handed it a stub
response the real handler never ended, so buyers were served and never charged
(measured in the parent repo's test suite). It only ever settled with v1
middlewares that settled before calling `next()`. It still works for those and
for custom verifiers you wrote yourself, and now warns once at construction;
everyone else should pass the middleware as `x402:` above. `verifyX402` still
receives `opts.signal` (aborted on `TOLLBOOTH_VERIFY_TIMEOUT_MS`).

A callback that takes the payment itself should **throw the payment service's
reason** when it fails, not only answer `false`. The gate reads it: a service
that gave no answer may have taken the money, so the client is told to send the
same payment again, and "already used" after such a silence means it landed, so
the page is served. A plain `false` says neither, and the client is told its
payment may have been charged.

## Native MPP on Tempo (0.9.0)

Tollbooth can charge crawlers in dollar tokens **natively on Tempo** - MPP's own
payment method - with no x402 facilitator at all, and (optionally) split every
payment with a platform fee in the same on-chain transaction. By default every
402 offers USDC.e first and OUSD second, at the same price: some agent wallets
hold only one of the two, so offering both lets either kind pay you.

```js
app.use(createTollbooth({
  price: "$0.001",
  tempo: {
    apiKey: process.env.TEMPO_API_KEY,        // Tempo API key with the mpp:write scope
    recipient: "0xYourTempoPayTo",
    // currencies: defaults to ["usdc", "ousd"] (USDC.e then OUSD on Tempo mainnet); set currency or currencies to offer exactly what you list
    splits: [{ recipient: "0xPlatform", amount: "0.0002" }], // optional, up to 10, total < price
  },
}));
```

The `tempo` object takes `apiKey` (required), `recipient` (required, your
Tempo payTo), `currency` or `currencies` (each entry a TIP-20 token address or
a name: `usdc` = USDC.e `0x20C000000000000000000000b9537d11c60E8b50`, `pathusd`
= pathUSD `0x20c0000000000000000000000000000000000000`, `ousd` = OUSD
`0x20c0000000000000000000006a37DA5C996874BE`, all six decimals; one challenge
minted per entry, first = preferred; default `usdc` then `ousd`; set either
option and the gate offers exactly what you listed, nothing added), `splits`
(up to 10, total below the price, same transaction),
`chainId` (default 4217, Tempo mainnet), `apiBaseUrl` (relay, default
`https://api.tempo.xyz`), `decimals` (6), `timeoutSeconds` (300), plus the
confirm knobs below. A bad config throws at construction - the gate never boots
minting unpayable challenges.

Or from env on the CLI: `TOLLBOOTH_TEMPO_API_KEY`, `TOLLBOOTH_TEMPO_RECIPIENT`
(defaults to `TOLLBOOTH_PAYTO`), optional `TOLLBOOTH_TEMPO_CURRENCY` (CSV of
token names or addresses, default `usdc,ousd`), `TOLLBOOTH_TEMPO_SPLITS="0xabc:0.0002,0xdef:0.0001"`,
`TOLLBOOTH_TEMPO_API_BASE` (relay override), `TOLLBOOTH_TEMPO_RPC_URL` (confirm
RPC override). Tempo works with NO x402 middleware at all (a Tempo-only
tollbooth) and next to one.

Every 402 then carries one `WWW-Authenticate: Payment` tempo/charge challenge
per token (next to any evm challenges from the x402 rail, if you run both); a
stock `mppx` client with `tempo.charge({ account })` pays the first it can, and
a wallet that holds only OUSD pays the OUSD one. Each token adds about 430
bytes to the 402's headers (more with splits or a description); list one token
if your proxy's header limit is tight. The gate validates the
credential with Tempo's relay BEFORE your handler runs, buffers the response,
and broadcasts ONLY after a successful (<400) response - the same
settle-after-handler discipline as the x402 rail - then replays the response
with a `Payment-Receipt` header and `X-Tollbooth-Paid: mpp-tempo`. A refused
credential gets a 402 with fresh challenges and an RFC 9457 `problem` in the
body. Challenges are HMAC-bound to your `TOLLBOOTH_SECRET`; each credential is
single-use through the same `replayStore` that records proof-of-work solves
(keys prefixed `tempo:`). **Without a `replayStore` that record is per
process**: behind a load balancer, under `cluster`, or across instances, one
Tempo credential is accepted once per process until its challenge expires, and
the gate logs a warning at startup. Pass `sqliteReplayStore(db)` or
`redisReplayStore(client)` (or `TOLLBOOTH_REPLAY_SQLITE` for the CLI) in any
deploy with more than one process. No new dependency: the relay is spoken to
over plain `fetch`.

**Chain-truth confirm (0.9.2):** a relay can report settlement failure for a
payment that actually landed - measured live: a buyer whose packed signature
ends with a yParity-style v byte (0x00/0x01) gets normalized by the Tempo
node, so the canonical txid stops matching the hash of the submitted bytes
and the relay's post-broadcast check refuses a settled payment; the buyer is
told 402 and retries into a double charge. On any broadcast failure the gate
now derives the only txids the credential's own signed bytes could have
landed under (submitted form + v-swapped twin - the txid commits to the
bytes, so the binding is exact) and, if one of them succeeded on-chain paying
your recipient at least the challenge amount in the challenge currency,
serves the response as paid. Verification only - nothing is re-broadcast, so
it can never double-charge; with no proof of a payment the page is not served.
Options: `confirm: false` disables, `confirmRpcUrl` overrides the Tempo RPC
(default `https://rpc.tempo.xyz`, env `TOLLBOOTH_TEMPO_RPC_URL`). Still
dependency-free (keccak-256 is implemented in-package and pinned against the
live incident transaction in the tests).

## Configuration

| Option | Default | What |
|---|---|---|
| `price` | `"$0.001"` | Advertised price per request (x402 quote) |
| `payTo` | – | Wallet address; set to advertise a USDC x402 quote |
| `network` | `"base"` | x402 network |
| `pow` | `true` | Enable the free proof-of-work rail |
| `paymentRequired` | `false` (`TOLLBOOTH_PAYMENT_REQUIRED`) | `true`: a charged client must pay; no proof-of-work is offered or accepted. See [What "payment required" means by default](#what-payment-required-means-by-default) |
| `freePaths` | robots.txt, sitemaps, `/.well-known/*` and the like (`TOLLBOOTH_FREE_PATHS`) | Paths every client reads free with GET or HEAD, in every mode (array or comma list; `[]` or `"off"` for none). See [Free paths](#free-paths) |
| `powDifficulty` | `18` | PoW difficulty in leading zero bits (~0.1–0.5s of CPU) |
| `mode` | `"bots"` | Who pays: `"bots"` (the charged AI crawlers) · `"all"` (everyone but `free()`, **people included**) · `"strict"` (the charged AI crawlers, and any client that is not a browser, a search engine, a link preview or a monitor) |
| `adaptive` | `false` | Raise PoW difficulty as charged-request load climbs (anti-abuse under traffic spikes) |
| `maxDifficulty` | `base+6` | Ceiling for adaptive difficulty |
| `adaptivePerBit` | `300` | +1 difficulty bit per N charged requests/min |
| `botUserAgents` | the preset's agents | User-agents to charge in `"bots"` mode (a list of your own, in place of a preset) |
| `preset` | `TOLLBOOTH_PRESET` or `"training+search"` | Which built-in groups the list charges: `"training"`, `"training+search"` or `"all"` (the same agents as `AI_BOTS`) |
| `chargeAgents` | `TOLLBOOTH_CHARGE_AGENTS` | User-agent tokens charged on top of that list (array or comma list) |
| `chargeKnownFree` | `false` (`TOLLBOOTH_CHARGE_KNOWN_FREE`) | `true`: `chargeAgents` may name search engines, link previews and monitors. By default an entry that matches one is refused |
| `freeAgents` | `TOLLBOOTH_FREE_AGENTS` | User-agent tokens exempt from the charge in every mode (array or comma list). A free entry wins over a charge entry |
| `charge(req)` | mode | Custom "should this client pay?" predicate (wins over `mode`) |
| `free(req)` | – | Custom force-allow predicate (wins over everything) |
| `x402` | – | Your `@x402/express` `paymentMiddleware(...)`: owns verify + settle; enables x402 v2 clients and (by default) MPP |
| `mpp` | `true` when `x402` set | Accept MPP (`WWW-Authenticate: Payment` / `Authorization: Payment`) through the `x402` middleware |
| `mppSecret` | `powSecret` / `TOLLBOOTH_SECRET` | HMAC secret binding MPP challenge ids (stable across workers) |
| `mppNetworks` | `[8453, 42220]` | EVM chain ids to offer as MPP challenges (`"all"` = every EVM chain the middleware advertises) |
| `tempo` | env (`TOLLBOOTH_TEMPO_*`) or off | Native MPP on Tempo (0.9.0): `{ apiKey, recipient, currency \| currencies, splits, chainId, apiBaseUrl, decimals, timeoutSeconds, confirm, confirmRpcUrl }` - mints `tempo/charge` challenges, validates with Tempo's relay before the handler, broadcasts after a <400 response. Works with or without `x402` |
| `tempo.confirm` | `true` | Chain-truth confirm (0.9.2): on a relay broadcast failure, check the chain for the credential's own txid before answering 402; `false` disables |
| `tempo.confirmRpcUrl` | `https://rpc.tempo.xyz` (`TOLLBOOTH_TEMPO_RPC_URL`) | Tempo JSON-RPC used by the confirm step |
| `verifyTimeoutMs` | `10000` (`TOLLBOOTH_VERIFY_TIMEOUT_MS`) | How long a payment check may take. After it the client gets a `503`; nothing was sent for settlement on x402 |
| `settleTimeoutMs` | `20000` (`TOLLBOOTH_SETTLE_TIMEOUT_MS`) | How long a settlement may take. After it the client gets a `503` that says the payment may have been charged. See [What happens when something is down](#what-happens-when-something-is-down) |
| `verifyX402(req, opts)` | – | Legacy verify-only USDC check (deprecated for settle-after-handler middlewares; see above) |
| `resourceBaseUrl` | `""` (`TOLLBOOTH_RESOURCE_BASE`) | The public address of the site, used for the `resource` field and the PoW binding. Unset, the gate uses the `Host` the client sent |
| `observe` | `false` | Observe-only: classify and count, charge nothing. For pre-launch traffic measurement. Text is read as the CLI reads it (`"true"`, `"off"`); a value that is no yes or no, an empty one included, watches and is logged |
| `onPaymentAlert(alert)` | – | Called when [payments keep failing](#when-payments-keep-failing), at most once an hour, with `{ text, failures, since, last, reason }`. On the edge gate too |
| `alertWebhook` | – (`TOLLBOOTH_ALERT_WEBHOOK`) | An address the same object is sent to (POST, JSON). Node gate and CLI |
| `statsSink` | in-memory | Durable stats backend. Built-ins: `memorySink`, `kvStatsSink(kv)`, `httpStatsSink(url)`. |
| `statsFile` | – (`TOLLBOOTH_STATS_FILE`) | A file the counts are kept in, so they survive a restart of one Node process. See [Durable stats](#durable-stats-survive-restart-aggregate-across-instances) |
| `message` | a sentence naming what the gate takes | The `message` of the 402. Unset, it says "proof-of-work" for a proof-of-work only gate, and names the asset only when the gate can take a payment |
| `allowUnknown` | `false` (`TOLLBOOTH_ALLOW_UNKNOWN`) | `true`: an option or a `TOLLBOOTH_*` variable this version does not read is a warning. See [A misspelt setting](#a-misspelt-setting) |
| `replayStore` | **this process's memory** | Shared single-use record for solved proof-of-work tokens and Tempo credentials. Required for multi-worker / multi-instance / serverless. Built-ins: `sqliteReplayStore(db)`, `redisReplayStore(client)`. See below. |

### Environment variables

`npx agent402-tollbooth --help` prints this list too; both are checked against
the one list in `settings.js` by the package's tests.

<!-- settings-table:start -->
Read by the bundled proxy / Express entry point (`index.js`):

| env | default | meaning |
|---|---|---|
| `TOLLBOOTH_UPSTREAM` | – | Origin the built-in reverse proxy forwards to. Set but empty stops the start. Not set at all, the proxy runs as a bare gate with no site behind it, and says so at start and on the dashboard |
| `TOLLBOOTH_TRUST_PROXY` | none | Addresses of your own proxy in front of the gate (IP addresses, ranges, `loopback`, `linklocal`, `uniquelocal`), whose `X-Forwarded-*` headers are believed. See [What the proxy leaves as it is](#what-the-proxy-leaves-as-it-is) |
| `TOLLBOOTH_UPSTREAM_HOST` | `auto` | The `Host` your site is sent: `public`, `upstream`, or `auto` (public for an upstream on a private name) |
| `TOLLBOOTH_ERROR_PAGE` | a plain page | An HTML file of yours, shown to browsers when your site does not answer (status 502 or 504). Other clients get JSON. Read once at start |
| `TOLLBOOTH_MAX_BODY_BYTES` | no limit | Answer 413 to a request body larger than this many bytes |
| `TOLLBOOTH_CONFIG` | – | A config file `init` wrote (same as `--config <file>`); the environment wins over it |
| `TOLLBOOTH_LIST_PATHS` | – | Comma list of paths (not `/`) the gate names at `/.well-known/x402` so an x402 index can list the site; served only while the gate settles payments |
| `TOLLBOOTH_PAYTO` | – | Wallet address; advertises a USDC x402 quote (and, with `TOLLBOOTH_FACILITATOR_URL`, settles it) |
| `TOLLBOOTH_FACILITATOR_URL` | – | x402 facilitator that settles your network. With `TOLLBOOTH_PAYTO` the CLI builds a real `@x402/express` middleware and takes payment over x402 **and** MPP (0.8.0). Needs `@x402/express @x402/core @x402/evm` installed; refuses to start without them. The gate listens first and reads the facilitator's `/supported` list in the background: one that does not settle `exact` on `TOLLBOOTH_NETWORK` is one error line naming the network, and the gate runs on with no payment on offer |
| `TOLLBOOTH_FACILITATOR_HEADERS` | – | Optional JSON object of auth headers sent on the facilitator's `/verify`, `/settle`, `/supported` (e.g. `{"X-API-Key":"…"}`) |
| `TOLLBOOTH_CDP_API_KEY_ID` + `TOLLBOOTH_CDP_API_KEY_SECRET` | – | Settle through Coinbase's facilitator (CDP) instead of a URL. Needs `npm i @coinbase/x402`. `TOLLBOOTH_PAYTO` can be any USDC address on Base, a Coinbase Business account's USDC (Base) receive address included. |
| `TOLLBOOTH_PRICE` | `"$0.001"` | Advertised price per request |
| `TOLLBOOTH_NETWORK` | `"base"` | x402 network. CLI settlement mode accepts `base`, `base-sepolia`, `polygon`, `arbitrum`, `optimism`, `avalanche`, `celo`, `sei`, `monad`, or a raw `eip155:<id>` |
| `TOLLBOOTH_MPP` | on when `x402` set | `false` to switch MPP off |
| `TOLLBOOTH_MPP_SECRET` | `TOLLBOOTH_SECRET` | HMAC secret for MPP challenge ids |
| `TOLLBOOTH_MPP_NETWORKS` | `8453,42220` | CSV of EVM chain ids to offer as MPP challenges, or `all` |
| `TOLLBOOTH_TEMPO_API_KEY` | – | Tempo API key (`mpp:write` scope). Presence switches on the native Tempo rail (0.9.0) |
| `TOLLBOOTH_TEMPO_RECIPIENT` | `TOLLBOOTH_PAYTO` | Tempo payTo (0x address) |
| `TOLLBOOTH_TEMPO_CURRENCY` | `usdc,ousd` (USDC.e then OUSD on Tempo) | CSV of tokens to offer, each a name (`usdc`, `pathusd`, `ousd`) or a TIP-20 token address (one challenge each, first = preferred) |
| `TOLLBOOTH_TEMPO_SPLITS` | – | `0xabc:0.0002,0xdef:0.0001` - split recipients + USD amounts paid in the same transaction (≤10, total below the price) |
| `TOLLBOOTH_TEMPO_API_BASE` | `https://api.tempo.xyz` | Tempo relay base URL override |
| `TOLLBOOTH_TEMPO_RPC_URL` | `https://rpc.tempo.xyz` | Tempo JSON-RPC for the chain-truth confirm step (0.9.2) |
| `TOLLBOOTH_ASSET` | `"USDC"` | Asset symbol in the quote (`USDG` charges in USDG on Robinhood Chain) |
| `TOLLBOOTH_PAYMENT_REQUIRED` | `false` | `true`: a charged agent must pay; no proof-of-work is offered or accepted (CLI flag `--payment-required`; option `paymentRequired`). The default is unchanged: see [What "payment required" means by default](#what-payment-required-means-by-default) |
| `TOLLBOOTH_POW_BITS` | `18` | Proof-of-work difficulty in leading zero bits, a whole number from 1 to 32 |
| `TOLLBOOTH_MODE` | `"bots"` | Who pays: `bots` · `all` · `strict` |
| `TOLLBOOTH_PRESET` | `training+search` | Which groups of AI agents the list charges: `training`, `training+search` or `all` (CLI flag `--preset`; option `preset`) |
| `TOLLBOOTH_CHARGE_AGENTS` | – | Comma list of user-agent tokens to charge on top of the list in force, e.g. `SomeBot,OtherBot` (CLI flag `--charge-agents`; option `chargeAgents`) |
| `TOLLBOOTH_CHARGE_KNOWN_FREE` | `false` | `true`: `TOLLBOOTH_CHARGE_AGENTS` may name search engines, link previews and monitors, which read free otherwise (CLI flag `--charge-known-free`; option `chargeKnownFree`). By default an entry that matches one, such as `bot`, stops the start |
| `TOLLBOOTH_FREE_AGENTS` | – | Comma list of user-agent tokens exempt from the charge in every mode, e.g. `GPTBot,OAI-SearchBot` (CLI flag `--free-agents`; option `freeAgents`). A free entry wins over a charge entry |
| `TOLLBOOTH_FREE_PATHS` | `/robots.txt`, sitemaps, `/.well-known/*`, `/favicon.ico`, `/ads.txt`, `/app-ads.txt`, `/security.txt`, `/llms.txt`, `/llms-full.txt` | Comma list of paths every client reads free with GET or HEAD, in every mode (CLI flag `--free-paths`; option `freePaths`). `off` for none. See [Free paths](#free-paths) |
| `TOLLBOOTH_HEALTH_PATHS` | `/healthz,/health` | Paths an empty-User-Agent GET or HEAD reads free (a health check); `off` for none |
| `TOLLBOOTH_ADAPTIVE` | `false` | Raise PoW difficulty as charged-request load climbs |
| `TOLLBOOTH_ADAPTIVE_PER_BIT` | `300` | +1 difficulty bit per N charged requests/min |
| `TOLLBOOTH_SECRET` | random | HMAC secret binding PoW challenges (set it to survive restarts / run multiple instances) |
| `TOLLBOOTH_SHUTDOWN_GRACE_MS` | `10000` | On SIGTERM or SIGINT the CLI stops taking connections, lets requests in flight finish and exits 0; a request still running after this many ms (at most 120000) is cut and the exit code is 1. A second signal exits at once |
| `TOLLBOOTH_REPLAY_SQLITE` | – | Path to a SQLite file every process shares as the single-use PoW record. Set it whenever more than one process serves the same `TOLLBOOTH_SECRET`. Needs Node 22.5+ (built-in `node:sqlite`) or an installed `better-sqlite3`; refuses to start if neither driver loads, or if the file cannot be opened (the message names the path) |
| `TOLLBOOTH_REPLAY_STORE` | – | `memory` states that one process serves this secret, so the in-memory single-use record is right and the start-up warning about it is not printed. Leave it unset with more than one process, and set `TOLLBOOTH_REPLAY_SQLITE` (or pass `replayStore`) |
| `TOLLBOOTH_RESOURCE_BASE` | the `Host` the client sent | The public address of the site (`https://your-site.example`; `init --public-url`), used for the `resource` field and the PoW binding. Set it behind a proxy or CDN: the gate warns at start when `TOLLBOOTH_UPSTREAM` is set and this is not. The origin's address is not sent to a client |
| `TOLLBOOTH_VERIFY_TIMEOUT_MS` | `10000` | Stop waiting for a payment check after this many ms; nothing was sent for settlement on x402 |
| `TOLLBOOTH_SETTLE_TIMEOUT_MS` | `20000` | Stop waiting for a settlement after this many ms; the client is told it may have been charged |
| `TOLLBOOTH_OBSERVE` | `false` | `true`: observe-only, classify and count, charge nothing (CLI flag `--observe`). An on/off setting takes `true` or `false` (also `1`/`0`, `yes`/`no`, `on`/`off`); another word stops the start. Set but empty, it is read as `true`, with a line in the log: an unclear setting charges nobody |
| `TOLLBOOTH_ALERT_WEBHOOK` | – | An address told (POST, JSON) when [payments keep failing](#when-payments-keep-failing), at most once an hour. Unset: the log and the dashboard only |
| `TOLLBOOTH_AGENT_TOP_N` | `20` | How many unmatched non-browser user-agents the stats show (0 to 100; option `agentTopN`). `0` keeps none |
| `TOLLBOOTH_PAYMENT_LOG` | `500` | How many payments the [record of payments](#the-record-of-payments) keeps, for at most 90 days (0 to 5000; option `paymentLog`). `0` keeps none |
| `TOLLBOOTH_ADMIN_TOKEN` | – | Token for the `/__tollbooth` dashboard **and** `/__tollbooth/stats`, on the proxy and the Worker: sign in with it in a browser, or send `Authorization: Bearer <token>`. Unset logs a warning and leaves the dashboard publicly reachable, with counts by group only (no user-agent text) |
| `TOLLBOOTH_STATS_TOKEN` | – | The older name. Reads `/__tollbooth/stats` (and signs in to the page when no admin token is set) |
| `TOLLBOOTH_STATS_FILE` | – | A file the counts are kept in, so they survive a restart (option `statsFile`; `init` writes one). One gate per file: a second one serves the site and keeps its counts in memory |
| `TOLLBOOTH_ALLOW_UNKNOWN` | `false` | `true`: a `TOLLBOOTH_*` variable or a flag this version does not read is a warning. By default the CLI refuses to start on one and names the nearest real setting |
| `PORT` | `4021` | Listen port |

Cloudflare Worker (`worker.js`, set in `wrangler.toml`). The stock Worker is
proof-of-work only, so of the settings above it reads `TOLLBOOTH_UPSTREAM`,
`TOLLBOOTH_SECRET`, `TOLLBOOTH_POW_BITS`, `TOLLBOOTH_OBSERVE`,
`TOLLBOOTH_PRESET`, `TOLLBOOTH_CHARGE_AGENTS`, `TOLLBOOTH_CHARGE_KNOWN_FREE`, `TOLLBOOTH_FREE_AGENTS`,
`TOLLBOOTH_FREE_PATHS`, `TOLLBOOTH_AGENT_TOP_N`, `TOLLBOOTH_ADMIN_TOKEN`,
`TOLLBOOTH_STATS_TOKEN` and `TOLLBOOTH_ALLOW_UNKNOWN`, and no payment setting
(`TOLLBOOTH_PAYTO`, `TOLLBOOTH_FACILITATOR_URL`, `TOLLBOOTH_PRICE`,
`TOLLBOOTH_NETWORK`, `TOLLBOOTH_ASSET`, the Tempo and CDP keys). Its own:

| binding / env | meaning |
|---|---|
| `TOLLBOOTH_REPLAY` | Durable Object binding giving **atomic**, strict single-use PoW replay protection across isolates. The stock `wrangler.toml` binds it. The Worker needs it to charge: without it the Worker serves every request and charges nobody, and the log and `/__tollbooth` say so |
| `TOLLBOOTH_ALLOW_NON_ATOMIC_REPLAY` | `"true"` explicitly accepts non-atomic (KV or per-isolate) replay protection instead of a Durable Object, and the Worker charges on it |
| `TOLLBOOTH_KV` | KV namespace for durable stats |
| `TOLLBOOTH_STATS_BUCKET` | Stats bucket name within `TOLLBOOTH_KV` (default `"default"`) |
<!-- settings-table:end -->

### A setting set to nothing

`TOLLBOOTH_PRICE=` with nothing after it is read as not set, and the start names
it with what that means (no price of your own, no wallet, a public dashboard).
Three are different, because reading them as not set could hide your site or
charge by surprise: an empty `TOLLBOOTH_UPSTREAM` or `TOLLBOOTH_CONFIG` stops the start, and
an empty `TOLLBOOTH_OBSERVE` watches. An option in code follows the same rule. The
Worker and the Next.js template serve everyone and log it.

### A misspelt setting

`TOLLBOOTH_OBSERV=true` used to be read as nothing at all, so a gate its owner
believed was observing went on charging. Now a name the gate does not know is
caught at start:

- **The CLI** refuses to start on an unknown flag or an unknown `TOLLBOOTH_*`
  variable (in the environment or in the config file) and names the nearest
  real one: `TOLLBOOTH_OBSERV (did you mean TOLLBOOTH_OBSERVE?)`.
- **The library** (`createTollbooth`, `createEdgeTollbooth`) throws on an
  option it does not read, and on a `TOLLBOOTH_*` variable within two letters
  of a real setting. Another `TOLLBOOTH_*` variable, which may be your own
  app's, is one warning.
- **The Worker and the Next.js template** cannot refuse to start, so they
  serve every request, charge nothing, and name the setting in the log.
- An on/off setting (`TOLLBOOTH_OBSERVE`, `TOLLBOOTH_ADAPTIVE`,
  `TOLLBOOTH_PAYMENT_REQUIRED`) takes `true` or `false`, or `1`/`0`,
  `yes`/`no`, `on`/`off`. Another word (`ture`) is an error in place of a
  silent "off".

`TOLLBOOTH_ALLOW_UNKNOWN=true` (option `allowUnknown: true`) turns each of
these into a warning: for a variable of your own under the same prefix, or a
setting a later version reads.

## How it decides who pays

By default (`mode: "bots"`) it charges requests whose `User-Agent` matches a known
**AI/LLM crawler or fetcher** (GPTBot, ClaudeBot, Claude-SearchBot, Claude-User,
CCBot, PerplexityBot, Perplexity-User, MistralAI-User, Bytespider,
Google-Extended, GoogleOther, Amazonbot, …; the full list is `AI_BOTS`, in three
groups you can choose between: see Presets below). Classic
search indexers (Googlebot, Bingbot), link preview fetchers (the card a chat
app or a social network draws for a shared link) and uptime monitors are
intentionally **not** charged in this mode, so your SEO indexing, your link
cards and your monitoring stay free. A request with no `User-Agent` at all is charged in every mode: no browser
sends none, so it falls under the same rule as `mode: "strict"` (a request that
is not a real-browser request pays). The one exception is a health check: an
empty-User-Agent `GET` or `HEAD` of a health path passes free in the `bots`
and `strict` modes, so a load balancer's probe (HAProxy `option httpchk`, a raw
HTTP/1.0 check) keeps the backend up. The paths are `healthPaths`, default
`["/healthz", "/health"]` (`[]` for none; the CLI reads
`TOLLBOOTH_HEALTH_PATHS`, a comma list or `off`). The match is exact on the
raw request path, with no query: `/healthz?x=1`, `/healthz/`, `/HEALTHZ`, and any path
with a `%` escape or a `.` or `..` segment pay. Upgrading from 0.12 to 0.13:
an empty User-Agent on any other path now pays; a probe on another path is
exempted with `free: (req) => req.path === "/your-probe"`.

### Free paths

Some files are how a crawler learns your rules, and they are read free by
every client, a charged crawler included, with `GET` or `HEAD`, in every mode:

`/robots.txt` · sitemaps (`/*sitemap*.xml`, `/sitemap/*.xml`,
`/sitemaps/*.xml`, the same with `.gz`, and `/sitemap.txt`) ·
`/.well-known/*` · `/favicon.ico` · `/ads.txt` · `/app-ads.txt` ·
`/security.txt` · `/llms.txt` · `/llms-full.txt`

A 402 on `robots.txt` reads to most crawlers as "no rules here", which is the
opposite of what a site that charges crawlers wants. `freePaths`
(`TOLLBOOTH_FREE_PATHS`, `--free-paths`) replaces the list: an array or a
comma list of paths, where `*` stands for part of one path segment and an
entry ending `/*` covers everything under a folder. `off` (or `[]`) frees
nothing, which is how the gate behaved before this setting existed. `/*` alone is refused: to
charge nothing, use observe mode. The match is on the raw request path. **A
request with a query is not a free one**: many sites choose the page by it, so
`/robots.txt?p=1` can be an article. It is judged by who asks, like any page:
people, search engines, previews and monitors read it free as they do the rest.
Nor is a path with a `%` escape, a backslash, a `;`, an `&`, a `.` or `..`
segment, or a script's name (`.php`) inside a folder, or a request with a header
that names another method or address (`X-HTTP-Method-Override`,
`X-Original-URL`, `X-Rewrite-URL` and the like; one that says the same as the
request is fine). While you set no list of your own, the CLI proxy
also reads your site's `robots.txt` (at start, then hourly) and frees the
sitemaps it names, each as one exact `.xml`, `.xml.gz` or `.txt` path. In your
own Node app, `gate.freeSitemaps(robotsText)` does the same. The Node middleware, the CLI proxy, the edge
gate, the Worker and the Next.js template all apply the same list; the
WordPress plugin has its own (the `agent402_tollbooth_free_paths` filter).

### Presets: training crawlers, AI search indexers, user-triggered fetchers

The built-in list is three groups, by what each operator says its agent is for:

| group | agents |
|---|---|
| Training crawlers and bulk collection | `GPTBot`, `ClaudeBot`, `Claude-Web`, `anthropic-ai`, `CCBot`, `Bytespider`, `Google-Extended`, `Amazonbot`, `cohere-ai`, `cohere-training-data-crawler`, `Meta-ExternalAgent`, `Applebot-Extended`, `Diffbot`, `Omgilibot`, `ImagesiftBot`, `Timpibot`, `PetalBot`, `FriendlyCrawler`, `AI2Bot`, `GoogleOther`, `Google-CloudVertexBot`, `FirecrawlAgent`, `PanguBot`, `img2dataset`, `Webzio-Extended`, `YandexAdditional`, `bedrockbot`, `Kangaroo Bot`, `Scrapy`, `python-requests`, `python-httpx` |
| AI search indexers | `OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot`, `YouBot`, `DuckAssistBot`, `PhindBot`, `iaskspider`, `Andibot`, `meta-webindexer`, `ExaSearchBot` |
| User-triggered fetchers | `ChatGPT-User`, `Claude-User`, `Perplexity-User`, `Meta-ExternalFetcher`, `MistralAI-User`, `GoogleAgent-Mariner` |

A preset picks which groups the gate charges:

| `TOLLBOOTH_PRESET` / `preset` | charges | leaves free |
|---|---|---|
| `training` | training crawlers and bulk collection | AI search indexers, user-triggered fetchers |
| `training+search` (the default, also when unset) | those, and AI search indexers | user-triggered fetchers |
| `all` | all three groups | – |

```bash
TOLLBOOTH_PRESET=training npx agent402-tollbooth --config tollbooth.env   # or: --preset training
npx agent402-tollbooth init --upstream https://your-site.example --preset training+search
```

```js
app.use(createTollbooth({ preset: "training" }));
```

- **With no preset the gate leaves user-triggered fetchers free**, in every
  build: an assistant opening one page a person asked it for is close to that
  person's own visit. Many sites also invite AI search indexers in
  `robots.txt`, because that is how they are found and cited. A crawler that
  does not pay or solve the proof-of-work gets the 402 and not the page, so
  pick `training` when you want those visits to stay free too.
- The groups are a best reading of each operator's published description. An
  agent whose operator publishes no search or user-triggered purpose is in the
  first group. `TOLLBOOTH_FREE_AGENTS` and `TOLLBOOTH_CHARGE_AGENTS` (below)
  move a single agent either way.
- A preset replaces the built-in list only. Pass `preset` or a
  `botUserAgents` list of your own, not both.
- The Cloudflare Worker reads `TOLLBOOTH_PRESET` too.

`init` checks your `robots.txt` against the choice. After it writes the
file it reads `/robots.txt` from the site (`--public-url` when given, else
`--upstream`) and prints a warning naming each agent that file allows by name
and the gate would charge, with the `--free-agents` list and the presets that
clear it. It is advice: the file is written either way, a `robots.txt` that
cannot be read is one note, and `--no-robots-check` skips the read. When the
public address does not answer, it reads the file from `--upstream`.

### Change who pays without code

Two settings change the list, for the CLI, the Cloudflare Worker and `init`
alike (and as the `chargeAgents` and `freeAgents` options in code):

```bash
TOLLBOOTH_CHARGE_AGENTS=SomeBot,OtherBot   # also charge these
TOLLBOOTH_FREE_AGENTS=GPTBot,OAI-SearchBot # leave these free
# or as flags:
npx agent402-tollbooth --config tollbooth.env --free-agents GPTBot,OAI-SearchBot
npx agent402-tollbooth init --upstream https://your-site.example --charge-agents SomeBot
```

- Each entry is a token matched anywhere in the `User-Agent`, case aside, the
  same way the built-in list is matched. An entry needs at least 3 characters;
  a shorter one is refused at start, with the entry named. So is a charge
  entry that is part of a common browser's `User-Agent` (`Mozilla`, `Chrome`,
  `Safari`): it would charge people.
- **An entry that matches a search engine, a link preview or a monitor is
  refused too**, with the ones it matches named: `bot` alone is part of
  `Googlebot`, `bingbot`, `Slackbot` and more, and a search engine that is charged can
  drop your site from its results. Name the crawler you mean. To charge them on
  purpose, add `TOLLBOOTH_CHARGE_KNOWN_FREE=true` (`--charge-known-free`). A
  Worker cannot refuse to start, so it watches and says why.
- The start lines "who pays" and "who is free" are worked out by asking the gate's
  own rules about each group, so they show what your lists do.
- **A free entry wins over a charge entry.** An agent named on both lists, or
  on the free list and the built-in list, passes free. The free list applies
  in every mode, `all` and `strict` included, ahead of a `charge()` function of
  your own (a `free()` function of your own is asked first).
- A flag wins over the environment, and the environment over the config file.
- A `User-Agent` is the client's own word. A free entry exempts anyone who
  sends that token, so in `strict` or `all` mode it is a door you open on
  purpose.

**Don't want to play whack-a-mole with bot detection?** That's the point of the
other modes - you stop trying to *identify* bots and instead make access *cost
something*:
- `mode: "all"` charges every client (except a `free()` match). A "more
  sophisticated" bot gains nothing by disguising itself - everyone pays or solves
  a proof-of-work.
- `mode: "strict"` charges the AI crawlers of the preset in force, even when
  they send a browser-like UA, and any other client that is not a browser:
  scripts, feed readers, SEO crawlers, an unnamed client. Free are browsers,
  the search engines, link previews and monitors the gate knows, and the AI
  agents your preset leaves free. A browser is a browser's UA and one more sign
  a browser sends: an HTML `Accept`, the `Sec-Fetch-*` headers, a style sheet
  or image `Accept`, or a `Referer` on your own site. So a page's CSS, images
  and fetch requests are free with the page. To charge one of the free ones,
  name it in `TOLLBOOTH_CHARGE_AGENTS`, with `TOLLBOOTH_CHARGE_KNOWN_FREE=true` for a
  search engine, a link preview or a monitor.
  **Known limit:** these are headers any client can send. A bot that sends a
  browser's headers gets the same free pass a person gets. Use `mode: "all"`
  (or your own `charge:` predicate) for hard guarantees.
- `adaptive: true` makes proof-of-work **harder as load climbs**, so a high-volume
  scraper pays escalating CPU per request regardless of how it looks - detection is
  cat-and-mouse, economics isn't.

## Observe before charging

Don't want to flip a meter on cold? **Run the gate in observe-only mode for a
week first** - every request is still classified (bot vs. human) and counted,
but nothing ever gets a 402:

```js
app.use(createTollbooth({ observe: true })); // or: TOLLBOOTH_OBSERVE=true
```

On the CLI: `--observe` or `TOLLBOOTH_OBSERVE=true` (`init --observe` writes
it), and the start-up line says "observing only" in place of "charging". On
the Cloudflare Worker and Next.js: set `TOLLBOOTH_OBSERVE=true` in env.

The dashboard grows a **"Would charge"** counter so you can show your team -
or your client - exactly how much of their traffic is AI bots **before** you
start returning 402s. Removing the flag flips on enforcement with no other
changes: read [Before you switch from watching to charging](#before-you-switch-from-watching-to-charging) first. In observe mode a request the gate would charge carries an
`X-Tollbooth-Observed: would-charge` response header, on the Node middleware,
the CLI proxy, the Worker and the Next.js template alike (handy for log
filtering); humans see nothing.

### Before you switch from watching to charging

- **Read the "would charge" names.** `agents.charged` lists who gets a 402 the
  moment you switch (`split.watched` counts the ones let through while observing). The list holds general tools too (`python-requests`,
  `python-httpx`, `Scrapy`): if a script or a partner of yours uses one, put
  its own token in `TOLLBOOTH_FREE_AGENTS` or give it another user agent.
- **A crawler that neither pays nor solves the proof-of-work leaves without
  the page.** For an AI search indexer that means your page is not read, so it
  cannot be read for that crawler's answers. `TOLLBOOTH_PRESET=training`
  keeps those free.
- **We cannot tell you how many crawlers will pay.** Your own counters can:
  after the switch compare `charged` with `powSolved`, `x402Paid`, `mppPaid`
  and `tempoPaid`. By default a crawler can pass with a proof-of-work and pay
  nothing ([what "payment required" means](#what-payment-required-means-by-default)).
- **The gate counts only what reaches it.** Pages a cache answers are not in
  the numbers and get no 402 ([Caches and CDNs](#caches-and-cdns)).
- **Names are not verified**: see [A user agent is not verified](#a-user-agent-is-not-verified).
- **Test it.** `curl -A "GPTBot/1.2" -i https://your-site.example/` gives a
  402; the site in a browser, `/robots.txt`, and
  `curl -A "Googlebot/2.1" -i https://your-site.example/` give 200.
- **To go back,** set `TOLLBOOTH_OBSERVE=true` and restart. Nothing else changes.

### Caches and CDNs

Every 402 carries `Cache-Control: no-store`. The gate does not change the
caching headers of your pages, and it decides per request, so what matters is
which side of it the cache is on:

- **A cache in front of the gate** (a CDN before the proxy or your app) answers
  a crawler from its copy: the crawler reads free and is not counted. Have the
  cache pass requests from the crawlers' user agents through to the gate, or
  send your pages as `Cache-Control: private` or `no-store` if you do not need
  them cached there.
- **A cache behind the gate** (between it and your origin, or in your app after
  the middleware) is the simple case: every request is judged first.
- **A cache told to ignore `Cache-Control`** ("cache everything" with a fixed
  lifetime, or caching by status code) can keep a 402 and hand it to a person.
  Exclude status 402 from such a rule.

After a change, fetch one page as a crawler, then as a browser, then as a
crawler again: 402, 200, 402.

### A user agent is not verified

The gate reads the `User-Agent` a client sends. Nothing proves it: anyone can
send `Googlebot` and read free in `bots` and `strict` mode. The large search
engines publish a way to check, and it works on the address in your logs:

- **Reverse DNS, then forward.** `host <address>` gives a name; for Googlebot it
  ends in `googlebot.com`, `google.com` or `googleusercontent.com`, for Bingbot in
  `search.msn.com`. Then `host <that name>` must give the same address back.
  Skip the second step and a faked reverse record passes.
- **Published address lists:** [Google](https://developers.google.com/crawling/docs/crawlers-fetchers/verify-google-requests),
  [Bing](https://www.bing.com/toolbox/bingbot.json).

To enforce it, block the impostors at your firewall or CDN, or do the check in
a `charge(req)` function of your own (keep the answer per address, and treat a
failed lookup as real, so a DNS problem does not lock a search engine out).

### Who is crawling: per-agent counts

Observe mode also says **which** agents make up the traffic, and which ones
the list does not know. The stats carry an `agents` object, shown on
`/__tollbooth` and in `/__tollbooth/stats` (and kept when the gate charges):

```jsonc
"agents": {
  "charged":    { "GPTBot": 1840, "ClaudeBot": 912 },       // listed agents the settings charge, by list entry; "(no user-agent)" for a charged request that names none
  "paid":       { "GPTBot": 31 },                           // payments that settled, by agent (private pages only)
  "notCharged": { "OAI-SearchBot": 77 },                    // known AI agents the settings leave free (free list, or a group outside the preset)
  "known": {                                                // agents the gate leaves free by design, by list entry
    "search":  { "Googlebot": 4310, "bingbot": 512 },       //   classic search engines
    "preview": { "facebookexternalhit": 61 },               //   link preview fetchers
    "monitor": { "UptimeRobot": 288 }                       //   uptime and performance monitors
  },
  "unmatched":  [                                           // non-browser user-agents no list names, most requests first
    { "label": "some-new-indexer", "userAgent": "some-new-indexer/1.1 (+https://example.com/bot)", "count": 31022 },
    { "label": "curl", "userAgent": "curl/8.7.1", "count": 12 }
  ],
  "unmatchedOther": 128,                                    // requests from unmatched user-agents not in the rows above
  "topN": 20
}
```

`split` says what became of the requests in `charged`, and `days` the same by day:

```jsonc
"split": { "GPTBot": { "watched": 1200, "asked": 580, "solved": 20, "paid": 31, "notServed": 4, "freeFile": 5 } },
"days":  { "2026-01-02": { "GPTBot": { "asked": 41, "paid": 3 }, "Googlebot": { "free": 212 } } }
```

`watched`: let through in observe mode. `asked`: told to pay, with no payment
sent. `solved`: a proof-of-work. `paid`: got its page for a payment. `notServed`:
sent a payment and got no page. `freeFile`: read a [free path](#free-paths). The
parts sum to the agent's `charged` count; what is missing was counted before
these parts existed. `days` keeps the last 14 days (UTC), at most 40 names a day
and the rest as `(others)`. A public page leaves `paid` and `notServed` out.

- **Aggregate only.** A count per name and day. No request, path, time or address is
  kept here, and a browser's user-agent is not recorded. A payment has a row of
  its own in [the record of payments](#the-record-of-payments).
- `unmatched` is how you find a crawler the list missed: add it with
  `TOLLBOOTH_CHARGE_AGENTS`. Each row is grouped and labeled by the product
  name the client gives for itself (`label`: `curl` for `curl/8.7.1`), so one
  tool on many versions is one row; `userAgent` keeps one example of the text
  as sent. Search engines, link previews and monitors the gate knows are
  counted under `known`, not here. "Non-browser" is a reading of the text (no
  `Mozilla/5.0`, or a browser-like string that names a bot, crawler, spider,
  scraper or fetcher, or carries a `+http` contact URL), not proof of what
  sent it.
- `TOLLBOOTH_AGENT_TOP_N` (option `agentTopN`) sets how many unmatched rows
  are shown: default 20, at most 100. `0` turns the unmatched list off, and
  then no unmatched user-agent text is kept at all.
- A user-agent is the client's own word, so it is treated as hostile text:
  only printable ASCII is kept, it is cut to 120 characters, the dashboard
  escapes it, and the gate holds at most 200 unmatched names (600 listed
  names), so invented user-agents cannot grow memory. When the 200 are full, a
  new name takes the place of the smallest count; a count is therefore a
  floor, and the heavy crawlers stay.
- **The unmatched list is shown only with a token.** Without
  `TOLLBOOTH_ADMIN_TOKEN` (or `TOLLBOOTH_STATS_TOKEN`) the stats page is
  public, and a public page shows counts by group only: `unmatched` is empty,
  `unmatchedHidden` is `true` and the requests are counted in
  `unmatchedOther`. In your own app, `gate.publicStats()` (or
  `publicStats(await gate.snapshot())`) gives the same view for a page anyone
  can read; `gate.stats()` is the full one.
- Where the counts live: in this process's memory by default (`gate.stats()`),
  so they start again on a restart, unless `statsFile` is set (below). On the Cloudflare Worker with a
  `TOLLBOOTH_KV` namespace bound, `kvStatsSink` stores them beside the
  counters and `/__tollbooth/stats` sums them across isolates. An
  `httpStatsSink` collector is not sent them: there, `gate.snapshot()` carries
  the counts of the process that answers.

## Analytics

The middleware keeps aggregate counters, and a bounded record of payments:
- `gate.stats()` → sync, in-process mirror: `{ requests, freeAllowed, wouldCharge, charged, powSolved, x402Paid, mppPaid, tempoPaid, paymentUnavailable, outcomeUnknown, outcomeResolved, agents, difficultyNow, observe }` (`agents`: the per-agent counts above).
- Every request is counted once in exactly one of these, so they sum to `requests` (`uncounted` is what is left: being answered now, or counted before these existed):

  | Counter | What became of the request |
  |---|---|
  | `freeAllowed` | Served free: people, free agents, free files |
  | `wouldCharge` | Served while observing; charging, it would be asked to pay |
  | `asked` | `402`, and it had sent no payment |
  | `powSolved` | Solved the proof-of-work, got the page |
  | `paidServed` | Got the page for a payment |
  | `paymentRefused` | `402`: its payment was refused, at the check or at settlement. No money was seen to move |
  | `paymentUsedBefore` | `402`: the payment service says this payment was used before, and the gate has no record of sending it. It may be a copy, or a buyer who paid just before a restart; see [the record](#a-payment-whose-outcome-is-not-known) |
  | `paymentReused` | `402`: its payment had already bought a page |
  | `paymentNotTaken` | Its payment was good and the page failed, or it left first. Nothing was settled |
  | `paymentNoAnswer` | `503`: the payment service gave no answer to the check. Nothing was settled |
  | `paymentPending` | `503`: told to come back, the payment's outcome is not known yet |
  | `clientLeft` | The client left before an answer |

  `charged` keeps its meaning: every `402` sent.
- `alert` → set while [payments keep failing](#when-payments-keep-failing), else `null`.
- `x402Paid`, `mppPaid` and `tempoPaid` count **settled** payments only, and only their answers carry `X-Tollbooth-Paid`. A payment sent for settlement with no answer is in `outcomeUnknown`; when its verdict comes it is in `outcomeResolved` too, and in the paid count if it landed. The dashboard shows what is still open by itself.
- `gate.payments(limit?)` → the record of payments, newest first (below).
- `gate.snapshot()` → async, reads from the configured durable sink (defaults to memory).
- `gate.flush()` → flush any buffered deltas to the durable sink (call inside `ctx.waitUntil` on edge runtimes).

The reverse-proxy CLI exposes them as JSON at **`/__tollbooth/stats`** and as a
live **dashboard at `/__tollbooth`** - requests, how many were charged,
proof-of-work solves, USDC collected, and what share of your traffic is bots.

### The record of payments

So you can match what arrived in your wallet to who paid for what, the Node gate
and the CLI keep one row per payment, shown on `/__tollbooth` and as `payments`
in `/__tollbooth/stats` (the newest 100) once you sign in, and from
`gate.payments()` in your own code.

**What a row holds:** the time, the agent's name, the path (without its query),
the amount, the paying wallet, the transaction, the network, how it was paid and
the outcome:

| Outcome | Meaning |
|---|---|
| `settled` | The money arrived |
| `unknown` | Sent for settlement with no answer: it may have arrived. The row changes when the verdict comes, or when you [say what became of it](#a-payment-whose-outcome-is-not-known) |
| `refused` | The settlement was refused; no money moved |
| `not taken` | The payment was good, but the page answered an error, so it was not sent for settlement |

**What it does not hold:** a visitor's address, a query string, or anything
about a request that made no payment. A payment refused at the first check has
no row (but for one that was [used before](#a-payment-whose-outcome-is-not-known)), and a solved proof-of-work is only counted.

**For how long:** the newest 500 (`TOLLBOOTH_PAYMENT_LOG`, 0 to 5000), and at most
90 days. A full record drops rows that took no money first. It is in this
process's memory, and in the stats file when you set one; with neither a file
nor a longer-lived process it is gone at a restart. It is not sent to a
`statsSink`, not shown on a page without a token, and not part of `gate.stats()`.
A wallet address can be personal data where you are: `TOLLBOOTH_PAYMENT_LOG=0`
keeps no rows. The Worker and the Next.js template keep none.

### A payment whose outcome is not known

A payment service can take the money and then lose its answer. The gate writes
the payment down before it is sent, so a restart or a crash does not forget it
(with `TOLLBOOTH_STATS_FILE` set). The client is told it may have been charged,
and to send the same payment again: it gets its page once the service says it
landed. A payment that has been `unknown` stays so until there is proof.

When the client does not come back, look it up yourself:

```bash
npx agent402-tollbooth payments --unknown --config tollbooth.env
npx agent402-tollbooth payments mark 3fa94c0d12be settled --config tollbooth.env     # the money arrived
npx agent402-tollbooth payments mark 3fa94c0d12be not-taken --config tollbooth.env   # it did not
```

The list has a link to the transaction, or to the paying wallet when the
transaction is not known. Marked `settled`, the same payment gets its page when
the client sends it again. The command asks the running gate with
`TOLLBOOTH_ADMIN_TOKEN` (`--url` names it, by default `http://127.0.0.1` at
`PORT`); with the gate stopped it uses the stats file. In code:
`gate.markPayment(id, "settled" | "not taken")`.

A mark can be taken back with `payments mark <id> undo`
(`gate.markPayment(id, "unknown")`), counts included, as long as the payment has
bought no page since.

A payment that was used before, and that this gate has no record of sending, is
answered `402` and is not served: a signature that is on the chain can be copied
by anyone. It is in the record as `unknown` and **not proven**, for you to look up
and mark. It may be a buyer whose answer was lost just before a restart with no
stats file, so do look. These rows are counted in `paymentUsedBefore` and not in
`outcomeUnknown`, at most 50 are kept, and they are the first to go when the
record is full, so junk cannot push a real payment out. With no stats file, such a
payment may also get its page a second time, if the service still calls it good.

### When payments keep failing

Five payment attempts in a row that end without a page raise an alert: one line
in the log, a banner on the dashboard and `alert` in the stats, each saying what
failed last and what to check. The next payment that works ends it. A payment
that already bought its page does not count. To be told elsewhere, set
`onPaymentAlert` or `TOLLBOOTH_ALERT_WEBHOOK`: off by default, at most once an
hour, with no wallet and no visitor in it. Anyone can send bad payments, so an
alert means "look", not "broken". On the edge each isolate counts its own.

### Opening the dashboard

With `TOLLBOOTH_ADMIN_TOKEN` set (`init` writes one) the page and the JSON are
private. There are two ways in, on the CLI proxy and the Cloudflare Worker
alike:

- **In a browser:** open `/__tollbooth`. It shows a sign-in form; enter the
  token. The gate sets a session cookie for one hour (`HttpOnly`,
  `SameSite=Strict`, `Secure` when the site is on https, limited to
  `/__tollbooth`) and the page has a sign-out button. The cookie holds a
  signed expiry, not the token.
- **From a script:** `curl -H "Authorization: Bearer <token>" https://your-site.example/__tollbooth/stats`.

The token is compared in constant time and is not read from a URL, so it does
not end up in a log or a browser history. After five wrong tokens from one
client in a minute, in the form or in a header, further tries are answered
`429` until the minute is over. Behind a proxy that is not named in
`TOLLBOOTH_TRUST_PROXY`, every visitor comes from the proxy's address, so
someone else's five wrong tokens hold up yours for that minute too (a browser
that is signed in is not held up). Name the proxy and each visitor is told
apart. The log says when it happens. After fifty from all clients together, wrong tokens
are answered `429` and the right one still opens the page. Without a token the page
is public and shows counts by group only.

## Durable stats (survive restart, aggregate across instances)

By default, stats live in process memory and start again on a restart.

**One Node process: a file.** One setting keeps the counts across restarts,
with nothing else to run:

```js
app.use(createTollbooth({ statsFile: "/var/lib/tollbooth/stats.json" }));
// or for the CLI: TOLLBOOTH_STATS_FILE=/var/lib/tollbooth/stats.json  (init --stats-file <path>)
```

The file holds the counters, the per-agent counts and the
[record of payments](#the-record-of-payments), and nothing about a request that
made no payment. It is read once at start and written when the counts changed: at most once every
few seconds, on `gate.flush()` and when the process exits. Each write goes to
a new file (mode 0600) that is renamed over the old one, so a crash mid-write
keeps the last good copy. Its size is bounded: a few tens of kilobytes of counts,
and a few hundred bytes for each payment kept. It also holds hashes of the
newest 2000 payments that bought their page, so a restart does not let one buy
another, and the payments still waiting for an answer, which are written before
they are sent.

A file that cannot be read is never written over. It is moved aside under a dated
name (`stats.json.unread-20260102T030405Z`), with your record of payments in it,
and a new file is started. Where it cannot be moved it is left as it is and the
counts stay in memory only. The log and the dashboard say which. A file that cannot be written is
one warning and a notice on the dashboard, and the gate runs on.

**One gate per file.** The gate holds `<file>.lock` beside it while it runs. A
second gate started on the same file serves the site as usual, keeps its own
counts and record in memory, and says so in the log and on its dashboard; the
first one says it too. When the first one stops, the second adds what it counted
to the file and goes on from there. A lock left by a crash or a `kill -9` is
taken at once on the same machine, and after about six seconds from another machine or
container. When what is at that name is a link, a pipe or a folder, the gate leaves
it alone, serves the site with its counts in memory, and says so. Give each gate a file of its own, or use a sink (below). In your own
code, `await gate.close()` writes the file and lets go of it, before you start
another gate on it; within one process the newest gate has the file.

**Several replicas, or the edge: a sink.** Pass a `statsSink`:

```js
// Cloudflare Workers: aggregate across all isolates using the same KV namespace
// that holds the PoW single-use store.
import { createEdgeTollbooth, kvStatsSink } from "agent402-tollbooth/edge";
const gate = createEdgeTollbooth({
  secret: env.TOLLBOOTH_SECRET,
  statsSink: kvStatsSink(env.TOLLBOOTH_KV, { bucket: "default" }),
});
// inside fetch():
ctx.waitUntil(gate.flush()); // make sure deltas land in KV after the response
```

Stats do not hold up or fail a request. `httpStatsSink` sends no token over
plain `http://`: it says so once and counts in memory. A collector that does not
answer is left alone for 30 seconds, and what it missed goes with the next batch.

```js
// Any Node deploy: POST batched deltas to a tiny collector (Vercel KV /
// Upstash / your own API).
import { createTollbooth, httpStatsSink } from "agent402-tollbooth";
app.use(createTollbooth({
  statsSink: httpStatsSink(process.env.TOLLBOOTH_STATS_URL, {
    token: process.env.TOLLBOOTH_STATS_TOKEN,
  }),
}));
```

Sink interface (build your own - e.g. a Cloudflare Durable Object for strict
consistency):

```ts
type StatsSink = {
  incr(field: string, n?: number): void;        // fire-and-forget
  flush?(): Promise<void>;                       // optional explicit flush
  snapshot(): Promise<Record<string, number>>;   // aggregated view
};
```

## Single-use proof-of-work across workers and instances (`replayStore`)

**The default single-use record lives in ONE PROCESS'S MEMORY.** Read that
sentence twice if you run more than one process, because the two settings
interact:

- A stable `TOLLBOOTH_SECRET` is what makes a token minted by worker 1 verify on
  worker 2. Without it, multi-process deploys reject every solution.
- With it, and with no shared replay store, each process keeps its own
  "already used" list. One 18-bit solve is then redeemable **once per process**
  inside the token's 5-minute TTL, and again after a worker recycles. Four
  workers means four requests for one solve.

The gate cannot count the processes behind a load balancer, so it goes by the
secret: with a stable secret (`TOLLBOOTH_SECRET` or `powSecret`) and no
`replayStore`, it prints one warning at start, once per process, naming both
ways out. Several processes: pass a shared store (below). One process: say so
with `createTollbooth({ replayStore: "memory" })`, or `TOLLBOOTH_REPLAY_STORE=memory`
in the environment, and the warning is not printed.

Pass a `replayStore` and every process claims against the same record:

```js
// Several Node workers on one host (cluster, pm2, one container with N processes).
import Database from "better-sqlite3";                 // or node:sqlite on Node 22.5+
import { createTollbooth, sqliteReplayStore } from "agent402-tollbooth";

const db = new Database("/var/lib/tollbooth/replay.db");
db.pragma("journal_mode = WAL");     // concurrent writers
db.pragma("busy_timeout = 5000");    // wait for the write lock instead of throwing

app.use(createTollbooth({ replayStore: sqliteReplayStore(db) }));
```

```js
// Instances across hosts, or a serverless runtime that can reach Redis.
import { createClient } from "redis";
import { createTollbooth, redisReplayStore } from "agent402-tollbooth";

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();
app.use(createTollbooth({ replayStore: redisReplayStore(redis) }));
```

`redisReplayStore` also accepts an ioredis client (their `SET` signatures differ;
the factory detects which one it was handed). Neither driver is a dependency of
this package: you pass a client you already opened, so the tollbooth still
installs with nothing but Express.

The bundled reverse proxy takes the SQLite path from the environment, so the CLI
needs no code:

```bash
TOLLBOOTH_SECRET=$(openssl rand -hex 32) \
TOLLBOOTH_REPLAY_SQLITE=/var/lib/tollbooth/replay.db \
TOLLBOOTH_UPSTREAM=https://your-origin.example \
npx agent402-tollbooth
```

Store interface (build your own against Postgres, DynamoDB, a Durable Object -
this is the same contract the edge gate's `store` option uses, so an
implementation ports between the two unchanged):

```ts
type ReplayStore = {
  // MUST be atomic: true only the first time this token is seen, false after.
  claim(token: string, expiresAtMs: number): boolean | Promise<boolean>;
};
```

Three things worth knowing before you write one:

- **It may be async.** `claim` can return a promise; `verify()` then returns a
  promise too, and the gate awaits it. A synchronous store keeps the gate
  synchronous, so existing single-process deploys are unaffected.
- **A throw is a refusal, not a pass.** If `claim` throws or rejects, the gate
  answers `402` with `X-Pow-Error: replay store unavailable`. Let your store
  throw when its backend is unreachable - guessing "probably unused" would hand
  out exactly the free passes the store exists to stop.
- **Non-atomic is not enough.** A separate "read, then write" pair lets two
  concurrent redemptions of one token both see "unseen" and both pass. SQLite's
  `INSERT OR IGNORE` on a primary key and Redis `SET NX` are atomic; a plain
  eventually-consistent key/value `get` + `put` is not.

Scope note: the SQLite store's guarantee is per **database file**, which covers
many processes sharing a disk. It does not cover hosts sharing a network
filesystem (SQLite locking is not reliable there) - use Redis or Postgres for
that shape.

## Edge analytics (Cloudflare Worker / Next.js)

The Cloudflare Worker entry (`worker.js`) auto-mounts both the dashboard and
JSON endpoint, BEFORE the gate so they're never paywalled:

- **`/__tollbooth`** → live dashboard
- **`/__tollbooth/stats`** → JSON snapshot. Set `TOLLBOOTH_ADMIN_TOKEN` to make both private; then sign in on the page in a browser, or send `Authorization: Bearer <token>` (see [Opening the dashboard](#opening-the-dashboard))

With a `TOLLBOOTH_KV` namespace bound, the stats aggregate across all isolates
of all Cloudflare colos serving the Worker - one consistent view.

On Next.js / Vercel Edge, middleware can't mount dashboards itself (it'd gate
them), so two companion **route handlers** do: `app/%5F_tollbooth/stats/route.js`
serves the JSON and `app/%5F_tollbooth/route.js` the dashboard page. Name the
folder `%5F_tollbooth`: Next.js keeps a folder that starts with `_` private and
never serves it, and `%5F` is its way to write the underscore. Both are in [`deploy/nextjs/middleware.js`](deploy/nextjs/middleware.js)
as drop-in copyable snippets.

## Production checklist (read this)

- **Set a stable `TOLLBOOTH_SECRET`.** Required for any multi-process/clustered
  Node deploy and for all edge deploys - without it, proof-of-work tokens use a
  random per-process secret and are rejected across restarts/workers/isolates.
- **If more than one process shares that secret, supply a `replayStore`.** The
  default single-use record is per process, so a stable secret plus no shared
  store means one solve buys one free request per worker within its TTL. Node:
  `replayStore: sqliteReplayStore(db)` / `redisReplayStore(client)`, or
  `TOLLBOOTH_REPLAY_SQLITE=<path>` for the bundled proxy
  ([details](#single-use-proof-of-work-across-workers-and-instances-replaystore)).
  The gate warns once at start while a stable secret has no shared store; a
  one-process deploy silences it with `replayStore: "memory"` or
  `TOLLBOOTH_REPLAY_STORE=memory`.
- **For serverless/edge, supply a durable replay `store`** (the stock
  `wrangler.toml` binds a Durable Object as `TOLLBOOTH_REPLAY` for atomic
  claims; KV is eventually consistent and the Worker entry does not charge on
  it without an explicit override: it serves every request, charges nothing
  and says so). The in-memory default is per-isolate, so a solved token could
  otherwise be reused across isolates within its TTL.
- **Set the public address behind a proxy or CDN** (`TOLLBOOTH_RESOURCE_BASE`,
  `resourceBaseUrl`, `init --public-url`), so the proof-of-work and the quote
  name the address clients use.
- **Set `TOLLBOOTH_ADMIN_TOKEN`** so the dashboard is private and shows the
  unmatched user-agents.
- **The reverse proxy pins the host** to your configured upstream (a client can't
  redirect it elsewhere) and **strips client-forged trust/forwarding headers**
  (`X-Tollbooth-Paid`, `X-Forwarded-Host`, etc.) before forwarding, then writes
  its own `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`. The
  Express middleware removes the same headers, and `X-Forwarded-For`, before it
  hands a request on, unless the request came from a proxy your app trusts
  (Express's `trust proxy` setting): then only the gate's own `X-Tollbooth-*`
  and `X-Pow-Error` headers are removed and the proxy's forwarding headers stay
  for `req.ip` and `req.protocol`. With `trust proxy` set to a hop count,
  `true` or a function that trusts by position, which names no address, only the three Express reads are kept
  (`X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`); name your
  proxy's address to keep the rest, such as `X-Real-IP`.
- **UA matching is the default, not a security boundary** - a bot can forge a
  human UA to get the *same free access a human gets* (it gains nothing more). To
  stop relying on detection entirely, use `mode: "all"` / `mode: "strict"`, and
  turn on `adaptive` so high-volume abuse pays escalating proof-of-work.

## What "payment required" means by default

The status code is `402 Payment Required`, and by default it does **not**
mean a payment is the only way in. With the default settings a charged client
gets a 402 that offers a proof-of-work beside the price, and it passes by
solving the proof-of-work (a fraction of a second of CPU) in place of paying.
That default slows and counts crawlers; it collects money only from clients
that choose to pay. This is unchanged.

To make payment the only way in, set `paymentRequired: true`
(`TOLLBOOTH_PAYMENT_REQUIRED=true`, `--payment-required`): no proof-of-work is
offered or accepted, and a charged client that does not pay is not served.
(`pow: false` does the same and stays supported.) It needs something that
takes a payment: a settling `x402` middleware, the Tempo rail, or on the CLI
`TOLLBOOTH_PAYTO` with a facilitator. The stock Cloudflare Worker takes no
payment, so there the setting is a setup problem (it serves and charges
nothing, and says so).

## What happens when something is down

A problem with one dependency is kept away from clients it does not concern.
People, free agents and free paths are served in every row below. Every call
to a facilitator has a time limit, and the CLI listens before it makes one.

A payment whose settlement got no answer may still have landed. The client is
told so (`503`, `charged: "unknown"`, `Retry-After`) and told to send the same
payment again, not to sign a new one. At the time it was told, the gate asks
again even if the first settlement still hangs: the chain takes one signed
payment once, so the money moves once, and a payment that landed is served. A
client that comes back early is told what is left of the wait. The record is
in one process's memory; on another process or after a restart the payment's own
single-use nonce on the chain is what stops a second charge.

**One payment buys one page.** The gate knows a payment by its wallet and nonce
(or its signed transaction), not by the header's text, and takes it up before it
asks anyone: copies sent together wait for the first. How it decides:

- The page was sent whole: the payment is used. Sent again, for this page or
  another, it gets a `402` that says so, and the payment service is not asked.
- The connection closed before the page was sent whole: the page is still owed.
  The same method and address with the same signed payment gets it, with no second
  settlement, at most five times in all.
- The client left before the page was ready, the page failed, or the payment was
  refused: nothing was taken, and the payment may be tried again.

A payment is known by what its payer signed: the wallet and nonce of an
authorization, the signed message of a transaction, the total on a channel's
voucher. Written another way (its padding, letter case, spaces, field order,
type, other fields or signatures beside it) it is the same payment. A channel's
deposit carries a deposit and a voucher, and neither buys a second page. One that
carries two payments at once, or an x402 payment the gate cannot tell from
another, is answered `402` and is not sent for settlement. A transaction of a
network the gate cannot read (it reads EVM, Solana, Stellar, Algorand and Tempo)
is known by all its bytes, so there the payment service is what refuses a changed
copy; the same goes for bytes added to an ERC-7710 permission. A NEAR or TON
payment (`signedDelegateAction`, `settlementBoc`) is answered `402`, not taken.
A request for a channel's money back goes to your `x402` middleware, which
answers it; it never buys a page. A header that is no x402 payment at all is
left to your own `verifyX402`, which then has to see to single use itself.

"Sent whole" is what this process can see. If a proxy in front of the gate took
the page and lost it on the way, the gate counts it as sent. Used payments are
remembered until their signature runs out (an hour at least), up to 20,000 in
memory, and in the stats file when you set one. With a `replayStore`, the first
process to have a payment settled serves it and the others do not. The edge gate
answers before your page is made, so there a payment is used once its request is
let through; it is owed again only where the runtime reports that the client
left (`request.signal`). It remembers in one isolate's memory, and across
isolates through `store` when you pass one. The stock Worker takes no payment, so
none of this applies to it.

| Dependency | When it does not answer | A charged client with no payment | A client that sent a payment |
|---|---|---|---|
| x402 facilitator, at start (CLI) | The gate listens first and asks in the background. A facilitator that answers but does not settle your network is one error line, and no payment is offered | `402` with the proof-of-work | as in the next row |
| x402 facilitator, on a request | Closed for the payment, open for the rest | `402` with the proof-of-work as usual, plus `paymentUnavailable: true` | `503`, `Retry-After: 30`, body `charged: false`. The request is not served and is not charged on x402; a fresh proof-of-work is in the body |
| x402 facilitator, at settle (after your handler ran): it refuses | Closed | – | The response is withheld and the client gets a `402` with the reason in plain words (`payment.reason`) and the terms again: no settlement, no content |
| x402 facilitator, at settle: no answer in `TOLLBOOTH_SETTLE_TIMEOUT_MS`, or a dropped connection | Closed until the outcome is known | – | The response is withheld: `503`, `Retry-After: 30`, `charged: "unknown"`. The same payment sent again is served once it landed |
| Tempo relay, at validate | Closed for the payment | `402` as usual | `503`, `Retry-After: 30`, `charged: false` |
| Tempo relay, at broadcast | Closed, after one check of the chain for the credential's own transaction | – | Served when the chain shows the payment. The relay refused it: `402`. The relay gave no answer: `503`, `charged: "unknown"`; the same credential sent again is broadcast under the same idempotency key |
| Shared replay store (`replayStore`, the Worker's Durable Object) | Closed for the solver | `402` as usual | A solved proof-of-work is refused (`X-Pow-Error: replay store unavailable`); solve a fresh one once the store is back |
| Stats sink, stats file, Worker KV | Open | No effect on any request; counts may be missed, with one warning | No effect |
| Your origin's `robots.txt` (CLI, for the sitemaps it names) | – | The usual sitemap paths stay free; it is read again a minute later | – |
| Your origin (CLI proxy, Worker) | – | `402` as usual | `502`; the payment (x402, MPP evm or a native Tempo credential) is not settled |
| Worker or Next.js settings (secret, bindings, lists) | Open: it observes | Served, marked `X-Tollbooth-Observed: would-charge`; no 402 is sent | Served; the stock Worker and template take no payment |
| CLI or library settings | The CLI refuses to start and `createTollbooth` throws, with the reason, before any request is taken | – | – |

## Going live on mainnet: a checklist

1. **A receive address.** A wallet address you control on the chain you
   charge on (`TOLLBOOTH_PAYTO`, `--payto`). USDC arrives there directly; the
   gate holds no funds and no keys. The zero address, a burn address, the contract
   of a known token (USDC's own address is an easy one to paste by mistake), and a
   mixed-case address whose checksum is wrong, stop the start. The start lines name the price, the
   wallet and the network: read them once.
2. **A facilitator that settles that chain.** `TOLLBOOTH_FACILITATOR_URL`
   (`--facilitator`) must name a facilitator whose `/supported` list has the
   `exact` scheme on your `TOLLBOOTH_NETWORK` (`base` by default). The CLI
   reads that list once it is listening and prints one error line naming the
   network when it is missing; check the log after the first start. `https://x402.org/facilitator` settles Base Sepolia test USDC
   only: use it for the dry run, not for mainnet. See
   [Finding a payment service](#finding-a-payment-service-for-real-money).
3. **The packages that settle.** In the folder you start the gate from:
   `npm i @x402/express @x402/core @x402/evm` (optional peers; a
   proof-of-work only gate needs none of them).
4. **The public address** (`--public-url`, `TOLLBOOTH_RESOURCE_BASE`) when the
   gate sits behind a proxy or CDN.
5. **A stable `TOLLBOOTH_SECRET`** and, with more than one process, a shared
   replay store (`TOLLBOOTH_REPLAY_SQLITE`).
6. **Dry run first**: the same config with `--network base-sepolia`, then
   `--observe` on mainnet for a few days, then charge.
7. **Check it from outside**: `curl -A "GPTBot/1.2" -i https://your-site.example/`
   answers `402` with a `PAYMENT-REQUIRED` header whose `resource.url` is your
   public address; a browser gets the page; `/robots.txt` answers `200` to
   both.

### Finding a payment service for real money

The payment service (the x402 facilitator) checks a signed payment and sends it
to the chain. **We do not host one for your site to use on Base.** The one in our
repository settles Stellar only and is there to run yourself. So on Base you
pick one, by what it does:

- `GET <its address>/supported` lists `"x402Version": 2`, `"scheme": "exact"` and
  `"network": "eip155:8453"` (Base mainnet; `eip155:84532` is test money). Check it:
  `curl -s https://the-service.example/supported | grep eip155:8453`
- `POST /verify` and `POST /settle` work with no key, or with a header you can put
  in `TOLLBOOTH_FACILITATOR_HEADERS`. A public `/supported` does not prove that
  `/settle` is open: one real payment does.
- It pays the network fee, and its page says what it charges and how many
  settlements it allows.
- It never asks for your wallet's private key. The gate needs only your address.

If you would rather have an account and a key, a CDP API key settles on Base with
no address to look up: [see below](#get-paid-into-a-coinbase-business-account).
To take payment with no x402 facilitator at all, use the
[Tempo rail](#native-mpp-on-tempo-090) (it needs a Tempo API key). Then test with
a small payment from a second wallet and find it in the record of payments.

## Upgrading from 0.14.7 or earlier

- **One signed payment buys one page.** A payment sent again after its page was
  delivered gets a `402` that says so. It used to be left to the payment service.
- **An empty `TOLLBOOTH_UPSTREAM` stops the start** (it used to start with no site
  behind it), and `observe` in code reads text as the CLI does.
- **More paths are free by default**: `/sitemap.txt`, and `.xml` files in
  `/sitemap/` and `/sitemaps/`.
- **A charge entry that matches search engines, link previews or monitors stops
  the start** (`bot`, `Googlebot`). `TOLLBOOTH_CHARGE_KNOWN_FREE=true` charges them as
  before.
- **A setting on two lines of the config file stops the start**; the last one used to
  win. So does a wallet that is a token's contract or a burn address.
- **A second gate on one stats file keeps its counts in memory** until the first one
  stops; the two used to overwrite each other.
- **A `HEAD` request takes no payment**: it gets the 402.
- **A free path or a health path with a query is not free by its path any more**,
  nor is one with a header that names another method or address.
- **A payment the gate cannot read is not taken.** One written in an odd way (its
  padding, letter case or field order) is read as the payment it is.
- **The 402's body names the middleware's price** where the gate's own `price`
  differed from it.
- **New counters sum to `requests`** ([Analytics](#analytics)); the older ones keep
  their meaning. A stats file that cannot be read is moved aside, not replaced.

- **Who you charge changes if you set no preset.** An assistant fetching
  a page for a person is free now: `ChatGPT-User`, `Claude-User`,
  `Perplexity-User`, `Meta-ExternalFetcher`, `MistralAI-User` and
  `GoogleAgent-Mariner` paid before and do not any more, in the library, the
  CLI, the Worker, the Next.js template and the WordPress plugin.
  **`TOLLBOOTH_PRESET=all` (`preset: "all"`) charges them as before.** Until you
  set a preset the gate says so once at start and on the dashboard (WordPress:
  on the Plugins screen); `training+search` keeps the default without the
  notice. A config that names a preset, or a `botUserAgents` list, is not
  affected.
- **`strict` mode charges fewer clients.** A browser's own requests for a page's
  files, the known search engines, link previews and monitors, and the AI
  agents your preset leaves free, are free. Name one in
  `TOLLBOOTH_CHARGE_AGENTS` to charge it.
- **A value the gate cannot use stops the start**, with the setting named: a
  price, wallet, upstream, port, mode or proof-of-work difficulty that is not
  one, and a charge entry that matches people's browsers. The Worker and the
  Next.js template serve everyone, charge nobody and log it.
- **A settlement with no answer is a `503` with `charged: "unknown"`**, where it
  was a `402`. A client should send the same payment again.
- **A facilitator that does not settle your network no longer stops the CLI.**
  It prints the error and serves people; no payment is offered until fixed.
- **`/robots.txt` and the other [free paths](#free-paths) are no longer
  charged.** `freePaths: "off"` (`TOLLBOOTH_FREE_PATHS=off`) restores the old
  behavior.
- **Unknown names stop the start.** An option the library does not read, a
  flag or a `TOLLBOOTH_*` variable the CLI does not read, and an on/off value
  that is not `true` or `false` are errors now
  ([A misspelt setting](#a-misspelt-setting)); `TOLLBOOTH_ALLOW_UNKNOWN=true`
  starts anyway.
- **`TOLLBOOTH_RESOURCE_BASE` no longer falls back to `TOLLBOOTH_UPSTREAM`.**
  Unset, the gate names the `Host` the client sent, so the origin's address is
  not sent to clients. Set it to your public address.
- **A public stats page shows counts by group only.** The unmatched
  user-agent list needs a token. `agents.unmatched` rows carry a `label`, and
  search engines, link previews and monitors moved to `agents.known`.
- **The Worker's dashboard page needs the token when one is set** (it used to
  stay public and show no numbers). Sign in on the page.
- **The Worker no longer answers 500 for a setup problem**, and its module no
  longer exports `WORKER_402_MESSAGE` (the Workers runtime refused to load a
  module with a text export); `describe402` in `agent402-tollbooth/edge` gives
  the same sentence.
- **When the facilitator does not answer**, a charged client with no payment
  gets the 402 (it used to get a 500), and a payment attempt gets a 503 with
  `Retry-After`.
- **Your site is sent the visitors' own `Host`** when the upstream is a private
  name such as localhost (it was the upstream's), with `X-Forwarded-Proto` and
  `X-Forwarded-Host`. `TOLLBOOTH_UPSTREAM_HOST=upstream` restores the old one.
- **The proxy has no body limit** (it cut a body at 10 MB). Set
  `TOLLBOOTH_MAX_BODY_BYTES` for one.
- **`x402Paid` and `mppPaid` count settled payments only**, and
  `X-Tollbooth-Paid` is on a settled answer only. They used to count a payment
  that was then refused, dropped or not needed. `outcomeUnknown` is new.
- **An empty `TOLLBOOTH_OBSERVE` watches** (it charged), and a facilitator with no
  wallet stops the start.
- **`httpStatsSink` does not throw** for a token over plain http: it logs the
  problem and counts in memory.
- **`init` writes `TOLLBOOTH_PRESET=training+search`** for a new config, the
  same as the default. An existing config file is not changed.

## Upgrading from 0.10.8 or earlier

In x402 middleware mode, a request the gate charges now needs a payment the
middleware took. Before, when the middleware did not price the request's method
it called `next()` and the request passed through unpaid; now it gets the
gate's 402. With only `"GET /*"` priced, for example, a charged POST, PUT or
DELETE was served free before and is refused now.

- **Price every method you serve.** `"/*"` prices every method except OPTIONS;
  list explicit routes (`"POST /*"`, `"PUT /*"`, ...) when a method needs its
  own price.
- **OPTIONS:** the middleware's `"/*"` never matches it, so a charged OPTIONS
  request gets the 402. Price it with an explicit `"OPTIONS /*"` route, or keep
  it out of the charge with a `charge(req)` predicate.
- The reverse proxy CLI already prices `"/*"` and needs no change.

## Notes

- Proof-of-work tokens are HMAC-signed, expiry-checked, single-use, and bound to
  the exact resource (path + query, dots and all) - a solution for one URL can't
  be replayed or reused on another. Single-use is recorded **per process** unless
  you pass a `replayStore`.
- MIT licensed. Part of [Agent402](https://github.com/MikeyPetrillo/Agent402).

## Charge in USDG on Robinhood Chain

The quote's network and asset are operator-configured, so the gate can charge
crawlers in **USDG (Global Dollar) on Robinhood Chain** (chain id 4663)
instead of USDC:

```bash
TOLLBOOTH_PAYTO=0xYourWallet \
TOLLBOOTH_NETWORK=eip155:4663 \
TOLLBOOTH_ASSET=USDG \
npx agent402-tollbooth          # advertises the USDG quote; settle it via the library API below
```

(The CLI's built-in settlement mode - `TOLLBOOTH_FACILITATOR_URL` - registers
the exact **USDC** scheme only and refuses to start with another asset rather
than advertise a quote it cannot settle.) In code: `createTollbooth({ payTo, network: "eip155:4663", asset: "USDG", x402 })`,
where `x402` is a `@x402/express` middleware whose facilitator settles chain
4663 (advertise `eip155:4663` in its `accepts`). Defaults are unchanged (USDC
on Base). MPP challenges are only minted for chains in `mppNetworks` (Base +
Celo by default - what a stock mppx client can sign); add `4663` there or pass
`"all"` if your buyers' MPP clients can sign USDG on Robinhood Chain.

## Legal

Use of the hosted instance at agent402.tools is subject to its [Terms of Service](https://agent402.tools/terms) (acceptable-use policy included) and [Privacy Policy](https://agent402.tools/privacy). This package is MIT-licensed; the hosted server is AGPL-3.0. Both are provided as-is without warranty, and self-hosted deployments are their operator's responsibility.

## Get paid into a Coinbase Business account

Coinbase documents x402 payments into a Coinbase Business account in
[Accept Agentic Payments with x402](https://docs.cdp.coinbase.com/coinbase-business/checkout-apis/accept-x402-payments).
Agent402 tollbooth settles to any USDC address on Base, a Coinbase Business
account's receive address included: point `TOLLBOOTH_PAYTO` at the account's
USDC receive address on Base and settle through Coinbase's facilitator with a
CDP API key.

```bash
npm i agent402-tollbooth @x402/express @x402/core @x402/evm @coinbase/x402
TOLLBOOTH_PAYTO=0xYourCoinbaseBusinessBaseAddress \
TOLLBOOTH_CDP_API_KEY_ID=... TOLLBOOTH_CDP_API_KEY_SECRET=... \
TOLLBOOTH_PRICE='$0.005' TOLLBOOTH_UPSTREAM=http://localhost:8080 \
npx agent402-tollbooth
```

Load the three values from a `.env` or a secret store rather than typing the
key on the command line. Live-proven 2026-08-27 with real USDC through
Coinbase's facilitator ([tx](https://basescan.org/tx/0x8175178ac4e2229dfd9385a3c78c491ffe554b08fdf52cf92f99425c983ec5d1));
note the facilitator refuses a payer paying itself (`self_send_not_allowed`),
so test from a second wallet. Every paid request settles as USDC to that address; humans
browse your site normally. Full walkthrough with an Express example:
https://agent402.tools/guides/coinbase-business-get-paid-by-agents

