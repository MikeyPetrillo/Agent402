# Agent402 Tollbooth for WordPress

An open-source gate for AI crawlers on WordPress. GPTBot, ClaudeBot, CCBot,
PerplexityBot and the like get `HTTP 402 Payment Required` with a
proof-of-work to solve; people, search engines (Googlebot, Bingbot), link
previews and uptime monitors browse free.

> **What it does today (beta).** By itself the plugin tells AI crawlers from
> people, counts them, and issues and checks the proof-of-work: nothing else
> to run. **It takes no money by itself.** To be paid in USDC it needs a
> payment verifier: an HTTP service that you build and run ("Take USDC",
> below). None ships with the plugin, and the
> [Cloudflare Worker template](../cloudflare/) is not one: it is a gate of its
> own. To be paid with nothing to build, run the
> [`agent402-tollbooth`](https://www.npmjs.com/package/agent402-tollbooth)
> proxy in front of the site instead. Needs WP 5.8+ and PHP 7.4+.

## What it does (and doesn't)

- The same crawler list, modes (`bots` / `all` / `strict`, and `observe`) and
  counter names as the npm package.
- **Proof-of-work, checked in PHP.** The 402 carries a challenge signed with a
  secret kept in this site's database. A solution is good for one request, for
  the address and method it was issued for, within five minutes. Two copies
  sent at once: the database lets one through. Switch it off in the settings
  to refuse charged crawlers outright.
- **An assistant fetching a page a person asked it for is free** (ChatGPT-User,
  Claude-User, Perplexity-User and the like), as in every build. To charge
  them: `add_filter('agent402_tollbooth_charge_user_fetchers', '__return_true');`
- `strict` charges the crawlers on the list and anything that is not a browser,
  a search engine, a link preview or a monitor. Feed readers and scripts pay.
  `all` charges **every visitor, people included**.
- A user agent name is not verified: a crawler that calls itself Googlebot, or
  sends a browser's headers, passes free.

## Install

1. Copy this folder into `wp-content/plugins/agent402-tollbooth/`. Or
   zip it and upload via **Plugins → Add New → Upload Plugin**.
2. **Activate** the plugin.
3. Go to **Settings → Agent402 Tollbooth**.
4. Leave the mode on `observe` for the first 7-14 days. The dashboard
   fills in with classification counts. Don't enable enforcement until
   the numbers look right.
5. When you're ready, change mode to `bots` and save. The same
   classifier, the same UA list, but crawlers now get 402.

**Page caches and CDNs.** A page cache (a caching plugin, your host's cache, a
CDN) answers before WordPress runs, so a crawler gets the cached page free and
is not counted. The plugin marks its 402 `Cache-Control: no-store` and sets
`DONOTCACHEPAGE`, so a cache that follows either never hands a person a 402. To
charge crawlers for cached pages, tell the cache to pass requests from the
crawlers' user agents through to WordPress; never let it store answers by
address alone when it ignores `no-store`.

**Keep PHP patched.** The plugin runs inside your site's PHP, so your
host's PHP version is part of its security. Run a PHP release that still
receives security updates, and apply PHP security releases as soon as your
host offers them. A vulnerability in PHP itself is fixed by updating PHP;
no plugin setting can mitigate it.

## Settings

| Field | What it does |
|---|---|
| Enabled | Master kill switch. Off = the gate is a no-op. |
| Mode | `observe` / `bots` / `all` / `strict`. See the bullet table in the [main Tollbooth docs](https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md#how-it-decides-who-pays). |
| Proof-of-work | On (the default): a charged crawler passes by solving a small computation. Off: it is refused unless it can pay. |
| USDC wallet | Your own wallet, `0x` and 40 hex digits. Used only with a verifier. A value that is no address is not saved. |
| Price | Price per request (e.g. `$0.002`), in the 402 only with a wallet and a verifier. |
| Network | `base` (mainnet, default) / `base-sepolia` / `polygon` / `arbitrum`. |
| Verifier URL | Only to take USDC: a service you run that checks and settles payments (see "Take USDC"). |
| Verifier secret | Shared HMAC key; every verifier pass must be signed with it. Required for the Verifier URL to be used. |
| Site ID | A label for this site, kept with the plugin settings. The plugin does not send it anywhere yet (see Roadmap). Default: your domain. |

## Free paths

`/robots.txt`, sitemaps (`/*sitemap*.xml`, WordPress's own `/wp-sitemap*.xml`
included, `.xml` files in `/sitemap/` and `/sitemaps/`, `/sitemap.txt`), `/.well-known/*`, `/favicon.ico`, `/ads.txt`, `/app-ads.txt`,
`/security.txt`, `/llms.txt` and `/llms-full.txt` are read free by every
client with GET or HEAD, in every mode, so a crawler you charge can still read
your crawl rules. To change the list, return your own from the
`agent402_tollbooth_free_paths` filter (an empty array for none):

```php
add_filter('agent402_tollbooth_free_paths', function ($paths) {
    $paths[] = '/feed/*';
    return $paths;
});
```

A `*` stands for part of one path segment; an entry ending `/*` covers a
folder. The match is exact on the request path. A request with a query
(`/robots.txt?p=1`, which WordPress answers with post 1) is not a free one, and
neither is a path with a `%` escape, a `;`, an `&` or a `.` or `..` segment, or a
request with a header that names another method or address.

## Upgrading

Version 0.1.4 changes who gets through and who is charged:

- **The 402 now holds a proof-of-work the plugin checks itself.** Before, a
  site with no verifier refused every charged crawler. To keep refusing them,
  switch **Proof-of-work** off after the upgrade.
- **Assistants fetching a page for a person are no longer charged**
  (ChatGPT-User, Claude-User, Perplexity-User, Meta-ExternalFetcher,
  MistralAI-User, GoogleAgent-Mariner). The filter above charges them again.
- `strict` no longer charges a browser's own requests for a page's files,
  search engines, link previews or monitors.
- A verifier that does not answer about a payment is answered with a 503 that
  says the payment may have been charged, in place of a 402.

Versions after 0.1.2 stop charging the free paths above (`/robots.txt` and the
like), and the 402 names only what the site can take: with no verifier set it
quotes no price and says the site does not serve AI clients; with a verifier
and no wallet it names the proof-of-work only. In `strict` mode a listed AI
crawler is charged even when it sends a browser-like User-Agent, as in the
Node gate. A saved mode the plugin does not know is read as `observe`.

Version 0.1.2 charges more AI crawlers and fetchers by default, the same
list as agent402-tollbooth (among them Claude-SearchBot, MistralAI-User and
GoogleOther).

Version 0.1.1 adds the **Verifier secret**: every verifier answer must now
carry an HMAC made with it (see "Take USDC"). A site that set a
Verifier URL on an earlier version and has no secret fails closed after the
upgrade: paid (x402) and proof-of-work crawlers are refused with a 402, and
an error notice on every admin page says so until the secret is set. To
restore both rails, update your verifier to sign its answers, then enter the
same secret (32 characters or more) under **Settings → Agent402 Tollbooth →
Verifier secret**. Humans and the observe-or-block gate are unaffected.

## Stats

The plugin keeps a small set of counters in `wp_options` (key
`agent402_tollbooth_stats`):

- `requests`: every non-admin request the gate sees
- `freeAllowed`: served free: people, and also search engines, previews and monitors
- `wouldCharge`: observe-mode classification of "would have been 402"
- `charged`: actual 402s sent (enforcement mode)
- `powSolved`: solved proof-of-work submissions
- `x402Paid`: settled USDC payments (needs verifier)

Plus a `lastReset` timestamp. The dashboard widget on **Settings →
Agent402 Tollbooth** renders these live.

## Take USDC (a verifier you run)

Checking and settling a payment is delegated to a service you run. **No
verifier ships with this plugin or with the Cloudflare Worker template** (that
Worker is a gate in front of an origin, not a verifier), so it is yours to
build against the contract below. It has to hold a facilitator client, settle
each payment, and remember which payments it took. Set two fields:

- **Verifier URL**: where the plugin POSTs.
- **Verifier secret**: a random string of 32 characters or more, shared
  with the verifier. The plugin ignores the Verifier URL until it is set.

On every charged request that carries `X-Payment` or `Payment-Signature`
(kind `x402`), or an `X-Pow-Solution` the plugin did not issue (kind `pow`), the
plugin POSTs `{kind, token, resource, nonce, payTo, price, network}`,
where `nonce` is 32 fresh hex characters. The request passes only when
the verifier answers `200` with:

```json
{ "ok": true, "nonce": "<the same nonce>", "sig": "<hex HMAC-SHA256>" }
```

`sig` is HMAC-SHA256, keyed with the verifier secret, over these five
lines joined with `\n`:

```
agent402-tollbooth-verify.v1
<kind>
<resource>
<nonce>
<hex sha256 of token>
```

A bare `{"ok": true}`, a wrong or missing `sig`, a different nonce, or any
other answer below 500 is a refusal: the plugin sends the 402.

No answer in 8 seconds, a dropped connection or a 5xx is not a refusal, since
the payment may already be settled. The client gets a 503 with `Retry-After`
that says it may have been charged and to send the same payment again. **So a
verifier must recognize a payment it already took and whose answer was lost:
answer `ok` for it once more, and never settle it twice.**

On a pass the plugin bumps `x402Paid` / `powSolved` and lets the request
through with the `X-Tollbooth-Paid` header set.

## What's skipped

The gate explicitly **does not** charge:

- The admin screens (`is_admin()`, which covers `/wp-admin`)
- The login page, when `wp-login.php` is the script serving the request
- `wp-cli` and cron contexts
- The free paths (`/robots.txt`, sitemaps, `/.well-known/*` and the like; see
  "Free paths")

The decision reads what WordPress is serving, not the text of the URL.

The REST API and the public site (pages, posts, the home page, the
public REST routes) **are** gated.

## Multi-site / agencies

The plugin keeps its counts in this site's `wp_options` and does not
push them anywhere yet. To roll up many sites today, run the
`agent402-tollbooth` npm package (Express middleware, or
`createEdgeTollbooth` in your own Worker) with `httpStatsSink` pointed at a
collector you run; see
[Tollbooth for Agencies](https://github.com/MikeyPetrillo/Agent402/wiki/Tollbooth-for-Agencies).

## Privacy

The gate logs nothing per-request. The stats above are aggregate
integers in `wp_options`. If you point the plugin at a verifier URL,
exactly one JSON envelope per gated request that carries a credential
goes to that verifier: `{kind, token, resource, nonce, payTo, price,
network}`. Nothing else. The verifier secret never leaves the site.

## Roadmap

- 0.2: HTTP stats push to an ingest URL you run, tagged with the Site ID.
- 0.3: Per-path overrides via a WP filter (charge a paywall page more
  than a homepage, e.g.).
- 0.4: WordPress.org submission (after the WP plugin team review). For
  now, install from this folder.

## License

MIT, same as the parent project. Source:
[`MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/wordpress`](https://github.com/MikeyPetrillo/Agent402/tree/main/tollbooth/deploy/wordpress).
