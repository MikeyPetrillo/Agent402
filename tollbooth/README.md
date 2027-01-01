# agent402-tollbooth

Part of [Agent402](https://agent402.tools), open source and self-hostable. Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time. Live data comes straight from its source, with the time it was read. Pay per call by card, or from a wallet over x402 and MPP. Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls. 500+ ready tools on the same rails.

![A paid call on Agent402: the request, the 402 with its price, the signature, the settlement, the answer and the signed receipt](https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/docs/media/agent402-call.gif)

**Pay-per-crawl for any site or API, open source and self-hosted. By default, people browse free. AI crawlers,
and clients that name no user agent, get a `402 Payment Required` and pay per request**, in USDC over the [x402 protocol](https://x402.org)
or over [MPP](https://mpp.dev), or with a proof-of-work puzzle that costs them CPU and no money. The
money goes to your own wallet. No signup, no platform in between, MIT-licensed. It is the sell side
of [Agentic Finance](https://agent402.tools/agentic-finance): agents pay, sites get paid, per request.

It needs Node.js 22 or later. An assistant opening a page because a person asked, search engines,
link previews and uptime monitors read free unless you say otherwise.

## 1. Watch, and charge nobody

In an empty folder, with your site's address:

```bash
npx agent402-tollbooth init --observe --upstream https://your-origin.example
npx agent402-tollbooth --config tollbooth.env
# in a second terminal: a crawler's request, marked and let through
curl -sD - -o /dev/null -A "GPTBot/1.2" http://localhost:4021/ | grep -i x-tollbooth
```

The third prints `X-Tollbooth-Observed: would-charge`. The gate now stands in front of your site at
port 4021: send your visitors through it, and open `/__tollbooth` for who is crawling and who would
be asked to pay. Sign in with the `TOLLBOOTH_ADMIN_TOKEN` from `tollbooth.env`.

## 2. Charge

Let it watch for a week, and read
[what to check first](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#before-you-switch-from-watching-to-charging). Then stop the gate and:

- **For a proof-of-work, no money:** delete the line `TOLLBOOTH_OBSERVE=true` from `tollbooth.env` and
  start it again.
- **For USDC:** you need a wallet address and a payment service that settles your network
  ([how to pick one](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#finding-a-payment-service-for-real-money)).

```bash
npm i @x402/express @x402/core @x402/evm     # settles USDC; once, in the same folder
npx agent402-tollbooth init --force \
  --upstream https://your-origin.example --public-url https://your-site.example \
  --payto 0xYourWallet --facilitator https://your-facilitator.example --price '$0.002'
npx agent402-tollbooth --config tollbooth.env
```

`--network base-sepolia` with no `--facilitator` is a dry run on test money. The start lines say who
pays, who is free, the price, the wallet and the network: read them once. By default a crawler may
solve a proof-of-work in place of paying; `--payment-required` leaves payment as the only way in.

**Who paid?** The dashboard has a row for each payment, and so does
`npx agent402-tollbooth payments --config tollbooth.env`. Both keep payments whose outcome is not known
in sight until you [say what became of them](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#a-payment-whose-outcome-is-not-known).

**To go back,** set `TOLLBOOTH_OBSERVE=true` and restart: everyone reads free again.

## In your own Node app

```bash
npm install agent402-tollbooth
```

```js
import express from "express";
import { createTollbooth } from "agent402-tollbooth";

const app = express();
app.use(createTollbooth({ observe: true })); // counts first; remove observe to charge
app.get("/article", (_req, res) => res.send("your content"));
app.listen(3000);
```

To take USDC, hand it your `@x402/express` middleware
([example](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#accepting-usdc-x402-and-mpp-on-the-same-402)). It also runs on a plain
[`node:http` server](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#use-it-with-a-plain-nodehttp-server-no-express) and on
[Cloudflare Workers and Next.js](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#run-on-the-edge-cloudflare-workers-nextjs-deno-bun), where the
templates are proof-of-work only. A demo that needs no site: `node node_modules/agent402-tollbooth/demo.js`.

## Everything else

[REFERENCE.md](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md) is in the package too:

- [Every setting](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#configuration), and `npx agent402-tollbooth --help`
- [Who pays](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#how-it-decides-who-pays), [free paths](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#free-paths) and
  [charging or freeing one crawler](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#change-who-pays-without-code)
- [What happens when something is down](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#what-happens-when-something-is-down)
- [The dashboard and the record of payments](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#analytics)
- [Going live on mainnet](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#going-live-on-mainnet-a-checklist) and the
  [production checklist](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#production-checklist-read-this)
- [Upgrading](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#upgrading-from-0147-or-earlier)

## Legal

MIT-licensed, provided as-is without warranty; the hosted server at agent402.tools is AGPL-3.0, and its
use is subject to its [Terms of Service](https://agent402.tools/terms) and
[Privacy Policy](https://agent402.tools/privacy). A gate you run is your responsibility.
