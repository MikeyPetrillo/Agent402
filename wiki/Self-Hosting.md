# Self-Hosting

> **Payment wires:** every paid endpoint accepts **x402** and **MPP** (Machine Payments Protocol) on the same 402 - see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Run Agent402 on your own infrastructure for full control over pricing, data, rate limits, and uptime.

## Why self-host

- **Privacy.** Inputs and outputs stay on your infrastructure, except where a tool's job is to call out: URL fetches, and the upstream APIs whose keys you configure.
- **No rate limits.** You control concurrency, burst policies, and who gets access.
- **Custom pricing.** Set your own per-call prices or run everything free.
- **Reliability.** No dependency on a third-party host; deploy where your agents already run.

## Prerequisites

- **Node.js >= 24.15.0** (the `engines` field in `package.json`; the hosted instance runs Node 24)
- **git**
- **Optional:** Redis (response caching), Postgres (the state database via `STATE_DATABASE_URL`, and analytics/call tracking)
- **Optional:** Chromium + ffmpeg if you want browser/media tools (Chromium via `npx playwright install --with-deps chromium`, ffmpeg from your OS package manager; the project's own `Dockerfile` installs both). Transcription (`transcribe`, `transcribe-pro`) needs ffmpeg for every file except PCM WAV: without it, such a file answers `503`
- **Optional:** OCR language data if you want `image-ocr`: `node scripts/fetch-tessdata.js` installs the pinned, hash-checked files into `tessdata/` (or pass a directory and set `OCR_TESSDATA_DIR`); the project's own `Dockerfile` runs it at build time

## Quick start

### Manual (recommended)

Clone [the repository](https://github.com/MikeyPetrillo/Agent402), then:

```bash
cd Agent402
npm install
FREE_MODE=true npm start        # everything runs free, no wallet needed
```

The server starts on port 3000 by default (`PORT` env var overrides).

### Docker

The repository ships its own `Dockerfile` (Node 24, Chromium, ffmpeg and OCR data, running as a non-root user), so the browser, media and OCR tools work in the container:

```bash
docker build -t agent402 .
docker run -p 3000:3000 -e FREE_MODE=true agent402
```

For persistent state (stats, memory, PoW replay protection), mount a volume at `/data`.

### Railway

1. Fork the repo on GitHub.
2. Create a new Railway project from your fork.
3. Add a persistent volume mounted at `/data`.
4. Set environment variables in the Railway dashboard (see [[Self-Hosting Variables|Self-Hosting-Variables]]).
5. Deploy. Railway builds the repository's `Dockerfile`.

> **Protect in-flight calls across redeploys:** set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=120` on the service (the hosted deploy job sets 120). Without a grace period between SIGTERM and SIGKILL, every redeploy kills in-flight requests. With it, the server's built-in graceful drain lets ordinary active requests finish (up to 75s) before exiting; report composites still running are cut off and answer 503. Settlement runs after the handler and only on a response under 400, so a request cut off this way is not charged on x402. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Environment variables

Set these on your host. None are committed to the repo. The common set, one row per variable with what it enables, is on [[Self-Hosting Variables|Self-Hosting-Variables]]. every variable the server reads, with its purpose and default, is in the generated [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md) (see [[Configuration]]), and [`.env.example`](https://github.com/MikeyPetrillo/Agent402/blob/main/.env.example) is a commented starting file.

## Free mode vs paid mode

See [[Free Mode and Paid Mode|Paid-Mode]].

## Optional infrastructure

### Redis (response caching)

Set `REDIS_URL` to enable response caching for eligible routes. The server defines a `CACHEABLE_ROUTES` set internally: deterministic, read-only tools whose output can be safely replayed. Cache is env-gated: no `REDIS_URL`, no caching, no behavior change.

### Postgres (analytics)

Set `ANALYTICS_DATABASE_URL` (or `DATABASE_URL`) to enable call-level analytics tracking. This records per-tool call counts, latency, and error rates. Also env-gated: without the variable, analytics is a silent no-op.

### State database (Postgres) or SQLite (built-in)

Set `STATE_DATABASE_URL` to a Postgres connection string to keep the server's state (documents, records, logs, memory namespaces, PoW replay, and the leases every scheduled loop runs under) in a `state` schema (`STATE_DB_SCHEMA` renames it). This is what lets two containers overlap during a deploy, and it is how the hosted instance runs. The file stores are imported once on first boot with it set.


Without `STATE_DATABASE_URL`, stats, memory namespaces, and PoW replay protection use SQLite (better-sqlite3, WAL mode) stored in `/data`, and the other stores are files there. This works out of the box with no configuration: just ensure the `/data` directory is writable and persistent across deploys.

## Health checks

- **`GET /health`**: returns `200` and a deliberately small public body: `{ ok, meta: { toolCount, build } }`. Process uptime and the operating-mode/feature flags are **operator-only** and appear only on the token-authenticated response. Use this path as your load-balancer or container health probe.
- **CI heartbeat**: the repo's `heartbeat.yml` workflow probes the hosted instance every 15 minutes and auto-opens a GitHub issue on failure. You can adapt the same workflow for your own deployment.

## Verifying your deployment

```bash
# Smoke test: every tool should answer its own documented example
FREE_MODE=true PORT=3000 node src/server.js &
TARGET_URL=http://localhost:3000 node scripts/test-all.js
```

## See also

- [[Getting Started]]: your first call in 60 seconds
- [[Architecture]]: how the server, paywall, and facilitators fit together
- [[Security Model]]: SSRF defense, PoW scoping, wallet-only tools
- [[Operations]]: CI pipeline, heartbeat watchdog, deploys
- [[Configuration]], [[Troubleshooting]] and [[Upgrading]]
- Per rail: [[Solana]], [[Stellar]], [[Algorand]], [[Tempo]], [[Card Payments|Card-Payments]], [[Credits]]

## Optional: charge per call with x402

The same server can require payment per call - useful if you host a public
instance. Payments are the default posture: a bare `npm start` **fails closed**,
exiting unless `WALLET_ADDRESS` is set - running without payments is the
explicit opt-in (`FREE_MODE=true npm start`). To charge, set `WALLET_ADDRESS`
+ CDP facilitator keys (free at [portal.cdp.coinbase.com](https://portal.cdp.coinbase.com))
and agents pay in USDC on Base (or Solana, Polygon, Arbitrum One, Monad, Celo, Avalanche C-Chain, Sei, OP Mainnet, Arc, Ink, Stellar,
Algorand - or USDG on Robinhood Chain via `PAYMENT_NETWORKS=…,robinhood` +
`ROBINHOOD_FACILITATOR_URL`) via standard x402 clients:

Every 402 is valid under `@x402/core`'s own schemas (at most five tags, CI-checked
on all routes) and carries a typed output schema twice: in the `bazaar` discovery
extension and as `accepts[0].outputSchema` on the first accept, so a client that
reads the spec's field sees the response shape before paying.

Optional: `GATEWAY_NANOPAYMENTS=on` adds a Circle Gateway batched accept on Arc
and Base beside the plain one (same price, same payTo; buyers who deposited
USDC into Gateway sign per call with no gas, and Gateway settles off chain into
your Gateway balance, withdrawn with `scripts/gateway-withdraw.js`). Off by
default; see the wiki's Self-Hosting page. Buyers pay it from `agent402-client`
with the `gateway` option ([wiki: Circle Gateway](https://github.com/MikeyPetrillo/Agent402/wiki/Circle-Gateway)).

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("https://agent402.tools/api/extract", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://agent402.tools/guides/x402-in-5-minutes" }),
});
```

**MPP dual-stack.** The paywall also speaks MPP (Machine Payments Protocol -
the IETF-track `Payment` HTTP auth scheme from [tempoxyz/mpp](https://github.com/tempoxyz/mpp)):
the same 402 carries a `WWW-Authenticate: Payment` challenge, `Authorization:
Payment` credentials settle, and settled responses return a `Payment-Receipt`.
MPP has two methods here: `evm` settles identically to x402 (EIP-3009 USDC,
same facilitator, same price); `tempo` settles natively via
[Tempo](https://tempo.com)'s own relay (TIP-1034/TIP-20, no x402 facilitator
involved) - a genuinely separate settlement path, set `TEMPO_API_KEY` to
enable it. An [`mppx`](https://www.npmjs.com/package/mppx) client works out
of the box for either method; set `MPP_SECRET_KEY` to enable the shim on your
own instance. Same URL either way - the buyer's client picks the dialect.

Agents without a wallet still use every pure-CPU tool by solving a single-use
sha256 proof-of-work (a fraction of a second on a laptop; the MCP servers do it automatically). Details:
[wiki: Paying with x402](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-x402)
· [Paying with MPP](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-MPP)
· [Paying with Compute](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-Compute).
