# Deploy agent402-tollbooth on Next.js (Vercel)

Open pay-per-crawl in your existing Next.js app, with no signup. Humans browse
free; AI crawlers solve a proof-of-work per request. One file: `proxy.js` on
Next.js 16 and later, `middleware.js` on Next.js 15 and earlier.

> **This template is proof-of-work only as shipped. It does not take USDC.**
> The file passes no payment verifier, so the gate cannot verify or
> settle a payment and its 402 quotes no price. To be paid in USDC, write
> the middleware around `createEdgeTollbooth({ payTo, verifyX402 })` with a
> function of yours that verifies and settles the payment, or run the Node proxy
> (`npx agent402-tollbooth` with `TOLLBOOTH_PAYTO` and
> `TOLLBOOTH_FACILITATOR_URL`) in front of the site.

## 3-step deploy

```bash
# 1. Install the package
npm install agent402-tollbooth

# 2. Add the gate to your project root (next to app/ or pages/).
#    Next.js 16 and later call the file proxy.js:
curl -o proxy.js https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/tollbooth/deploy/nextjs/middleware.js
#    Next.js 15 and earlier call it middleware.js:
curl -o middleware.js https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/tollbooth/deploy/nextjs/middleware.js

# 3. Set the signing secret, then deploy
#    Vercel → Settings → Environment Variables → add TOLLBOOTH_SECRET (any long random string)
#    optional: TOLLBOOTH_PRESET, TOLLBOOTH_CHARGE_AGENTS, TOLLBOOTH_FREE_AGENTS (who pays)
vercel deploy   # or push to your connected Git branch
```

Keep one of the two names, not both. That's it, the gate sees every matched route.
Tune `config.matcher` in the file to charge only the paths you want (e.g. `/articles/:path*`).

## The dashboard (optional)

The gate's file cannot serve a page of its own, so the dashboard is two route
handlers, given at the end of it:
`app/%5F_tollbooth/route.js` (the page) and `app/%5F_tollbooth/stats/route.js`
(the counts). **Name the folder `%5F_tollbooth`, as written**: Next.js keeps a
folder that starts with `_` private and answers 404 for it; `%5F` is how it
spells the underscore, and the address is still `/__tollbooth`.

**Stats do not fail or slow a page.** The counts go to `TOLLBOOTH_STATS_URL` after
the answer has been sent. A collector that is down or hangs is left alone for 30
seconds at a time, and an address that is not `https://` while a token is set is
one line in the log, with the counts kept in memory.

## Who pays

Training crawlers and AI search indexers. An assistant fetching a page a person
asked it for is free, unless you set `TOLLBOOTH_PRESET=all`.

## Caches, and names that are not verified

- **Next.js middleware runs before Next's own cache**, so every request is
  judged first. A CDN of your own in front of the app is different: it answers
  a crawler from its copy, free and uncounted.
- Every 402 carries `Cache-Control: no-store`. A cache told to ignore that
  header can keep a 402 and hand it to a person: exclude status 402 there.
- **A user agent is not verified.** Anyone can send `Googlebot` and read free.
  How to check one, and what to know before you switch from watching to
  charging, is in the [tollbooth reference](../../REFERENCE.md#before-you-switch-from-watching-to-charging).

## Notes for production

- **`TOLLBOOTH_SECRET` is required to charge.** PoW tokens are HMAC-signed and
  must verify across stateless edge invocations. Without it (or with a setting
  the gate cannot read, or a misspelt `TOLLBOOTH_` name) the middleware serves every request and charges
  nothing, and logs a line starting `agent402-tollbooth: NOT CHARGING` with
  the reason: a setup problem does not take your site down.
- **Observe first.** Set `TOLLBOOTH_OBSERVE=true` to count without charging: a
  request the gate would charge is served with an
  `X-Tollbooth-Observed: would-charge` header.
- **`/robots.txt`, sitemaps, `/.well-known/*`, `/favicon.ico`, `/ads.txt`,
  `/security.txt` and `/llms.txt` are free** for every client.
  `TOLLBOOTH_FREE_PATHS` replaces the list (`off` for none).
- **Replay protection is best-effort** at the edge (invocations don't share
  memory). For strict single-use, pass a `store` backed by a durable KV (Vercel
  KV / Upstash), see the [tollbooth reference](../../REFERENCE.md).
- **UA matching is the default, not a security boundary.** A bot forging a human
  UA only gains the same free access a human has. To charge everyone, people
  included, use `createEdgeTollbooth({ mode: "all" })` of your own.

## Verify it works

```bash
curl -A "Mozilla/5.0" https://your-app.vercel.app/      # human  -> 200, free
curl -A "ClaudeBot/1.0" https://your-app.vercel.app/    # crawler -> 402 Payment Required
```
