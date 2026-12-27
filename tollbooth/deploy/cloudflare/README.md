# Deploy agent402-tollbooth to Cloudflare Workers

Open pay-per-crawl on the edge. Humans browse free; AI crawlers solve a
proof-of-work per request. The Worker sits in front of your origin and proxies
allowed traffic to it.

> **The stock Worker is proof-of-work only. It does not take USDC.**
> `worker.js` holds no payment verifier and talks to no facilitator, so it
> cannot verify or settle a payment. Its 402 carries a proof-of-work challenge
> and no USDC quote, no x402 offer and no MPP challenge. `TOLLBOOTH_PAYTO` is
> not a setting of this Worker: if you set it, it is ignored and the Worker
> logs one warning. To be paid in USDC, run the Node proxy
> (`npx agent402-tollbooth` with `TOLLBOOTH_PAYTO` and
> `TOLLBOOTH_FACILITATOR_URL`, see the [tollbooth reference](../../REFERENCE.md)) or
> the Node middleware in front of your site, or write a Worker of your own
> around `createEdgeTollbooth({ payTo, verifyX402 })` with a verifier that
> verifies and settles.

## Recommended flow: observe first, charge later

Start by counting. The Worker ships an **observe mode** that classifies
every request as human vs. crawler and counts what *would* have been charged,
and returns no 402. Run it for a week, watch the `/__tollbooth` dashboard,
then start charging when the numbers look right.

1. **Week 1: observe.** Deploy with `TOLLBOOTH_OBSERVE=true`. Real traffic flows
   to your origin untouched; the dashboard fills in with would-be-charged counts.
2. **Review.** Open `https://your-worker.example.com/__tollbooth` (HTML
   dashboard) or `/__tollbooth/stats` (JSON). A request the gate would charge
   carries an `X-Tollbooth-Observed: would-charge` response header, so you can
   check the classification with `curl -i` or from logs.
3. **Week 2: charge.** Deploy again without the `--var TOLLBOOTH_OBSERVE:true`
   flag (or set it to `false`). Same code, same classification, and crawlers
   now get a 402 with a proof-of-work to solve.

## 3-step deploy

```bash
# 1. In your project, install the package and grab the wrangler.toml template
npm install agent402-tollbooth
curl -O https://raw.githubusercontent.com/MikeyPetrillo/Agent402/main/tollbooth/deploy/cloudflare/wrangler.toml

# 2. Edit wrangler.toml, set TOLLBOOTH_UPSTREAM (your origin). Set the signing secret:
npx wrangler secret put TOLLBOOTH_SECRET     # paste any long random string

# 3. Deploy in observe mode first (recommended). A shell env var does NOT reach
#    the Worker, pass it as a Worker var (or uncomment TOLLBOOTH_OBSERVE in
#    wrangler.toml [vars]):
npx wrangler deploy --var TOLLBOOTH_OBSERVE:true
```

Point your domain (or a route) at the Worker. Open
`https://your-worker.example.com/__tollbooth` to see the live dashboard.

To try it on your own machine first, put the secret in a `.dev.vars` file
(`TOLLBOOTH_SECRET=<a long random string>`) and run `npx wrangler dev`. No
Cloudflare account is needed for that.

## What the template binds: a Durable Object

The `wrangler.toml` template binds a Durable Object named `TOLLBOOTH_REPLAY`
(class `TollboothReplay`, exported by `worker.js`) and carries the migration
that creates it. It is the single-use record of solved proof-of-work tokens:
it claims each token atomically, so one solution passes once across every
isolate and location. The Worker needs it to charge. Keep both blocks.

## A setup problem does not take your site down

The Worker cannot refuse to start, so when a setting is wrong it serves every
request and charges nothing, the same as observe mode, until you fix it. This
covers a missing or placeholder `TOLLBOOTH_SECRET`, a missing
`TOLLBOOTH_REPLAY` binding, a value it cannot read (a preset, an agent list, a
path list, a proof-of-work difficulty outside 1 to 32, a charge entry that
matches people's browsers, an on/off value that is not `true` or `false`) and a `TOLLBOOTH_*`
name it does not know (a misspelt setting; set `TOLLBOOTH_ALLOW_UNKNOWN=true`
if the name is one of your own). It says so in three places:

- the Worker log (`npx wrangler tail`): a line starting
  `agent402-tollbooth: NOT CHARGING` with the reason;
- the `/__tollbooth` page: a notice at the top;
- `/__tollbooth/stats`: `"observe": true` and a `notices` list.

With `TOLLBOOTH_UPSTREAM` missing, empty or not an address, the Worker charges
nobody, logs it, and passes each request on as it came. On a route in front of
your site that is your site. On an address with nothing behind it (a
`workers.dev` one), visitors get a 500 that names the setting. An origin that is
set and does not answer is a 502.

## Recommended for production: bind a KV namespace for the counts

Without KV the counts on the dashboard are one isolate's own and start again
with each new isolate, so a week of observe-mode numbers does not add up. A KV
namespace keeps them:

```bash
npx wrangler kv namespace create TOLLBOOTH_KV
```

Paste the returned `id` into the `[[kv_namespaces]]` block in `wrangler.toml`
(uncomment it) and redeploy. The Worker detects the binding. KV holds the
counts only; the single-use record is the Durable Object above.

## Make the dashboard private

Without a token, `/__tollbooth` and `/__tollbooth/stats` are public and show
counts by group only: no per-request data, and no user-agent text a visitor
sent. Set a token to make them private and to see the list of unmatched
user-agents:

```bash
npx wrangler secret put TOLLBOOTH_ADMIN_TOKEN   # any long random string
```

Then there are two ways in:

- **In a browser:** open `https://your-worker.example.com/__tollbooth` and
  enter the token in the sign-in form. The session lasts one hour and is kept
  in a cookie that scripts cannot read (`HttpOnly`, `SameSite=Strict`,
  `Secure` on https). The token is not put in a URL.
- **From a script:** send `Authorization: Bearer <token>` to
  `/__tollbooth/stats`.

Repeated wrong tokens are answered 429 for a minute. `TOLLBOOTH_STATS_TOKEN`,
the older name, works the same way.

## Verify it works

```bash
curl -A "Mozilla/5.0" https://your-worker.example.com/      # human  -> 200 (proxied, free)
curl -A "ClaudeBot/1.0" https://your-worker.example.com/    # crawler -> 402 Payment Required
                                                            #         (or 200 + X-Tollbooth-Observed
                                                            #          in observe mode)
curl -A "ClaudeBot/1.0" https://your-worker.example.com/robots.txt   # -> 200 (free path)
```

The 402 body carries a proof-of-work challenge and an empty `accepts` list:
the stock Worker quotes no price, because it cannot take a payment. See the
[tollbooth reference](../../REFERENCE.md) for the full configuration reference and
for the Node proxy, which takes USDC.

## Who pays

The Worker reads the same three settings as the CLI, as `[vars]`:
`TOLLBOOTH_PRESET` (`training`, `training+search` or `all`; unset is
`training+search`, which leaves an assistant fetching a page for a person free), `TOLLBOOTH_CHARGE_AGENTS` (comma list of
user-agent tokens to charge as well) and `TOLLBOOTH_FREE_AGENTS` (comma list
to leave free; a free entry wins over a charge entry). A value it cannot read
charges nobody: see "A setup problem does not take your site down" above.

People, classic search engines and link previews are not on the charged list.

## Caches, and names that are not verified

- **A Worker runs before Cloudflare's own cache**, so every request is judged
  first. A cache in front of the Worker (another CDN) is different: it answers
  a crawler from its copy, free and uncounted.
- Every 402 carries `Cache-Control: no-store`. A cache told to ignore that
  header can keep a 402 and hand it to a person: exclude status 402 there.
- **A user agent is not verified.** Anyone can send `Googlebot` and read free.
  How to check one, and what to know before you switch from watching to
  charging, is in the [tollbooth reference](../../REFERENCE.md#before-you-switch-from-watching-to-charging).

## Free paths

`/robots.txt`, sitemaps (`/*sitemap*.xml`, `.xml` files in `/sitemap/` and
`/sitemaps/`, `/sitemap.txt`), `/.well-known/*`, `/favicon.ico`,
`/ads.txt`, `/app-ads.txt`, `/security.txt`, `/llms.txt` and `/llms-full.txt`
are read free by every client with GET or HEAD, in every mode, so a crawler
you charge can still read your crawl rules. `TOLLBOOTH_FREE_PATHS` replaces
the list (comma list; `*` stands for part of one path segment, an entry ending
`/*` covers a folder; `off` for none).

## What the dashboard counts

`/__tollbooth` and `/__tollbooth/stats` show a count per listed agent, counts
for the groups the gate leaves free by design (search engines, link previews,
monitors) and, with a token set, the top unmatched non-browser user-agents by
product name (`TOLLBOOTH_AGENT_TOP_N`, default 20, `0` for none). With the KV
namespace bound the counts are summed across isolates; without it they are
one isolate's own, and start again with each new isolate.
