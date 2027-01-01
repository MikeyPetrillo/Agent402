# Self-Hosting

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]]. Agent402 is the applied layer of [[Agentic Finance]]: agents that pay and get paid on their own.

Run Agent402 on your own infrastructure for full control over pricing, data, rate limits, and uptime.

## Why self-host

- **Privacy.** Inputs and outputs stay on your infrastructure, except where a tool's job is to call out: URL fetches, and the upstream APIs whose keys you configure.
- **No rate limits.** You control concurrency, burst policies, and who gets access.
- **Custom pricing.** Set your own per-call prices or run everything free.
- **Reliability.** No dependency on a third-party host; deploy where your agents already run.

## Prerequisites

- **Node.js >= 24.24.0** (the `engines` field in `package.json`; the hosted instance runs Node 24). That version is a security release of the Node 24 line. `npm install` only warns on an earlier 24.x and the server starts on it, printing a warning at boot: update Node before you serve the public (`nvm install` reads the repository's `.nvmrc`)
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
cp .env.example .env
node --env-file=.env src/server.js
```

[`.env.example`](https://github.com/MikeyPetrillo/Agent402/blob/main/.env.example) is a short starter file, in the order you need it: the two lines that boot free mode (`FREE_MODE=true`, `PORT=3000`), then paid mode, then each optional payment rail, then the keys tools need. Everything past the first two lines is commented out, so the copy boots as it is.

The server does not read `.env` on its own. Load it one of three ways:

- **Node:** `node --env-file=.env src/server.js`, as above. `npm start` runs the same server without reading the file, so with `npm start` pass the variables in the environment instead (`FREE_MODE=true npm start`).
- **Docker:** `docker run --env-file .env ...` (see below).
- **A platform:** set the same names as service variables.

The file is one `NAME=value` per line, with no quotes and no spaces around the equals sign, which is the form both loaders read.

The boot log says where state lives, which listed tools cannot run yet and what each needs, and every payment rail as offered (and on how many networks), set but not offered (with the reason), or off, then:

```
Agent402 listening on :3000 with <N> paid tools
```

`<N>` is the size of your catalog, so it moves with the switches you set. Check the server from a second terminal:

```bash
curl http://localhost:3000/health
curl -X POST http://localhost:3000/api/hash -H "Content-Type: application/json" -d '{"text":"hello"}'
```

The first answers `{"ok":true,...}`. The second is a free call to a pure-CPU tool: it answers the SHA-256 of `hello` (`2cf24dba...`) and asks for no payment, because `FREE_MODE=true`.

`node scripts/self-host-quickstart.js` runs these steps as written on this page (the copy of `.env.example`, the boot, both checks) and fails when one of them stops working.

### Docker

The repository ships its own `Dockerfile` (Node 24, Chromium, ffmpeg and OCR data, running as a non-root user), so the browser, media and OCR tools work in the container:

```bash
docker build -t agent402 .
docker run -p 3000:3000 -e FREE_MODE=true agent402
```

To load your settings file instead, replace `-e FREE_MODE=true` with `--env-file .env`.

The image lets Node's heap grow to 6 GB, the hosted service's figure. On a small host, lower it at build time (`docker build --build-arg NODE_OLD_SPACE_MB=1024 -t agent402 .` for a machine with 2 GB of memory) or at run time (`docker run -e NODE_OPTIONS="--max-old-space-size=1024" ...`). Keep it under about three quarters of the container's memory.

For persistent state (stats, memory, PoW replay protection), mount a volume at `/data` (`-v agent402-data:/data`). The image sets `NODE_ENV=production`, and in paid mode a production server refuses to start without somewhere durable for used proof-of-work challenges: a `/data` volume, or `STATE_DATABASE_URL`, or `POW_ALLOW_EPHEMERAL=true` to accept that a restart forgets them.

### Railway

1. Fork the repo on GitHub.
2. Create a new Railway project from your fork.
3. Add a persistent volume mounted at `/data`.
4. Set environment variables in the Railway dashboard (see [[Self-Hosting Variables|Self-Hosting-Variables]]).
5. Deploy. Railway builds the repository's `Dockerfile`.

> **Protect in-flight calls across redeploys:** set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=120` on the service (the hosted deploy job sets 120). Without a grace period between SIGTERM and SIGKILL, every redeploy kills in-flight requests. With it, the server's built-in graceful drain lets ordinary active requests finish (up to 75s) before exiting; report composites still running are cut off and answer 503. Settlement runs after the handler and only on a response under 400, so a request cut off this way is not charged on x402. Some calls are paid before they run; a failed one can be retried free with the same payment, or is owed and refunded after review. An owed refund is reviewed within 7 days.

## Environment variables

Set these on your host. None are committed to the repo. The common set, one row per variable with what it enables, is on [[Self-Hosting Variables|Self-Hosting-Variables]]. Every variable the server reads, with its purpose and default, is in the generated [configuration reference](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/configuration.md) (see [[Configuration]]), and [`.env.example`](https://github.com/MikeyPetrillo/Agent402/blob/main/.env.example) is the short starter file the quick start copies (generated by `node scripts/gen-self-host-docs.js --write`).

## Which tools need what

Most of the catalog runs with nothing but the server. The rest needs a key for its upstream or a program installed beside the server. This section is generated from the server's own tables (`node scripts/gen-self-host-docs.js --write`).

<!-- self-host:tools -->
**Listed, and need something of yours to run.** These stay in the catalog. Without what they need, the boot log names them, `/api/find` and `/api/route` mark them `available: false`, and the search and browser tools answer a free 503 ahead of every payment gate (no 402 is sent for them).

| Tools | Need | How |
|---|---|---|
| `search`, `search-lite`, `search-news`, `search-images`, `search-videos`, `search-suggest`, `multi-search`, `llm-context` | `BRAVE_API_KEY` | set `BRAVE_API_KEY` |
| `answer` | `BRAVE_ANSWERS_API_KEY` or `BRAVE_API_KEY` | set `BRAVE_ANSWERS_API_KEY` (or `BRAVE_API_KEY`) |
| `render`, `screenshot`, `page-speed`, `html-frames`, `browser-session` | Chromium (or `RENDER_WORKER_URL` and `RENDER_WORKER_TOKEN`) | run `npx playwright install --with-deps chromium`, or point `RENDER_WORKER_URL` and `RENDER_WORKER_TOKEN` at a render worker |
| `media-info`, `audio-convert`, `audio-normalize`, `video-join` | ffmpeg and ffprobe | install ffmpeg from your OS package manager (the project's Dockerfile does) |
| every model-backed tool: the `/v1` tiers, the report products, and the image, speech, transcription, embedding and summary tools | `OPENROUTER_API_KEY` | set `OPENROUTER_API_KEY` (the `/v1` tiers, the report products and the model-backed tools run through it) |

**Not listed until a switch or key is set.** The hosted service sets these and a bare self-host does not: the tools in the first table are the whole difference between the two catalogs.

| Tools | Set | Notes |
|---|---|---|
| `uk-company`, `uk-company-search`, `uk-company-officers`, `uk-company-psc`, `uk-company-filings` | `COMPANIES_HOUSE_API_KEY` |  |
| `x-search-recent`, `x-user`, `x-user-tweets`, `x-tweet`, `x-users-lookup` | `X_BEARER_TOKEN` |  |
| `judge`, `judge-long-context`, `decisions` | `TYPESAFE_API_KEY` | judge-long-context also needs its rate in the upstream cost table |
| `decide`, `decide-execute` | `DECIDE_SERVICE_URL`, `DECIDE_INTERNAL_TOKEN` | the decide service (services/decide) runs beside the server |
| `batch` | `BATCH_JOBS` | `BATCH_JOBS=on` |
| `coin-alert` | `COINGECKO_API_KEY` | `COIN_ALERTS=off` turns it off again |
| `form-inbox` | `FORM_INBOX`, `FORM_INBOX_KEY`, `CREDITS_SALES` | `FORM_INBOX=on`, paid from a credits key |
| `transcribe-long` | `TRANSCRIBE_LONG`, `OPENROUTER_API_KEY` | `TRANSCRIBE_LONG=on` |
| `v1-audio-speech` | `OPENROUTER_TTS_ENABLED`, `OPENROUTER_API_KEY` | `OPENROUTER_TTS_ENABLED=true` |
| `room-types-batch` | `X402_UPTO_NETWORKS` | listed while a metered payment option (upto, or credits) is offered |

Off on the hosted service too, and listed the same way when you set them:

| Tools | Set | Notes |
|---|---|---|
| `kalshi-*` | `KALSHI_TOOLS` | `KALSHI_TOOLS=on` lists the prediction market tools |
| `stock-*` | `STOCK_DATA_PROVIDER`, `DATABENTO_API_KEY` | `STOCK_DATA_PROVIDER` names the adapter; the stock tools and packs are listed with its key |
| `token-brief` | `RUGCHECK_TOOLS` | `RUGCHECK_TOOLS=on` lists the token safety tools |
| `hunter-domain-search`, `hunter-email-finder`, `hunter-email-verify`, `hunter-company` | `HUNTER_API_KEY` |  |
| `apollo-people-search`, `apollo-org-enrich`, `apollo-person-match` | `APOLLO_API_KEY` |  |
| `contractor-report` | `CONTRACTOR_REPORT` | `CONTRACTOR_REPORT=on` |
<!-- /self-host:tools -->

## Say who runs your server

The hosted service at agent402.tools is run by its own company, and its legal pages, mailboxes and wallet belong to that company. A server you run is yours. Its pages do not show the hosted company's name, terms, privacy notice, security address or wallet name, and its outbound requests link your own `/crawler` page. Tell it who you are:

| Variable | What it sets |
|---|---|
| `OPERATOR_NAME` | Who runs the server (a person, team or company). The footer, `/company`, `/.well-known/x402`, `/openapi.json` and the connector name it |
| `OPERATOR_LEGAL_ENTITY` | Optional registered name behind it, shown on `/company` |
| `OPERATOR_SITE_NAME` | Optional name of your site. It replaces "Agent402" in the header, the footer and page titles, and a plain mark replaces the Agent402 logo there and in the icon files. The agent card, `/llms.txt`, the OpenAPI title, the x402 manifest, the connector and the mail your server sends use it too (your host name when it is unset). The footer still says the server runs the Agent402 software |
| `OPERATOR_CONTACT_EMAIL` | Where a buyer reaches you. Every place a page says where to write uses it |
| `SECURITY_CONTACT_EMAIL` | Where a vulnerability report goes (an email address or an https page), published in `/.well-known/security.txt` |
| `OPERATOR_TERMS_URL`, `OPERATOR_PRIVACY_URL`, `OPERATOR_REFUND_URL` | Your own terms, privacy notice and refund policy. `/terms`, `/privacy` and `/refunds` link them, and the refund-terms document linked in each 402 names the refund policy |
| `OPERATOR_DOCS` | `off` leaves the software's own docs and guides out of your menus, sitemap, search and `/llms.txt`. `/guides` goes to `/docs`, and an old `/docs/<page>` link goes to that page in the public repository. `/docs`, `/docs/api` and the pages made from your own catalog stay |
| `WALLET_ENS` | Optional display name for your receiving wallet |

With none of them set the pages say "This server is run by its operator.", `/terms`, `/privacy`, `/dpa`, `/company`, `/security`, `/trust`, `/refunds` and `/accessibility` are short notices that the matter is set by the operator (each links the software license), `/.well-known/security.txt` answers `404`, and a paid boot prints a warning that lists what is missing. The home page's wallet link, the payment manifest and every 402 carry the `WALLET_ADDRESS` you set.

The release notes, blog and disclosures (`/changelog`, `/blog`, `/transparency`) belong to the hosted service too: your menu, footer and sitemap leave them out, and an old link to one is redirected to agent402.tools.

To confirm nothing of the hosted company is left, run this against your server after each change of settings:

```bash
node scripts/check-own-copy.js https://tools.example.com
```

It reads your main pages and documents, pays for nothing, and lists any remaining text of the hosted company with the setting that replaces it: its name, mailboxes, wallet and refund promises, any link or command with its address, and any code sample that would call it in place of your server. The notices that your server is not the hosted service are left out of the check. `--all` reads every page and document the sitemaps list and everything those link on your server, a few thousand requests.

A self-hosted server names only the networks in its own `PAYMENT_NETWORKS`: the page of any other chain says it is not accepted there. Checkout and mail carry your site's name and address, and they make no sales tax statement: your taxes, and what you tell buyers about them, are yours to set.

A self-hosted server also makes no claim about a test pipeline, an outside heartbeat or a paid canary: those watch the hosted service. If you build your own, publish them on your own pages.

The software is AGPL-3.0-or-later, and the Agent402 name and logo are marks of its publisher: read [TRADEMARKS.md](https://github.com/MikeyPetrillo/Agent402/blob/main/TRADEMARKS.md) before you name a public service. `OPERATOR_SITE_NAME` names your site on the surfaces listed above; the page copy still says Agent402 where it describes the software.

## Your own prices and off switches

Point `TOOL_OVERRIDES_FILE` at a JSON file (or put the same document in `TOOL_OVERRIDES_JSON`):

```json
{
  "prices": { "hash": 0.002, "extract": 0.01 },
  "disabled": ["screenshot"],
  "disabledCategories": ["crypto"]
}
```

- `prices` maps a tool's slug to its price in US dollars per call. The new price is what the 402 asks, and what `/api/pricing`, `/llms.txt`, `/openapi.json`, the tool page and the connector show.
- `disabled` lists slugs this server does not offer, and `disabledCategories` lists whole categories (the `category` field in `/api/pricing`). A disabled tool leaves every listing, and its route answers `404` with `"error": "tool_disabled"`. A skill pack that runs a disabled tool is switched off with it, and the boot log names it.
- The file is checked at boot. A slug or category the catalog does not have, a price that is not a dollar amount, or a tool priced per request (the metered model routes) stops the boot with one line that names the entry. A tool priced per request can be disabled, not repriced.
- `GET /api/pricing` lists every slug with its category. The boot log prints each change under `[overrides]`.

## When a setting is wrong

The server stops with one line that names the setting when:

- `PORT` is not a number from 1 to 65535 (write it with no quotes), or the port is already in use;
- `BASE_URL` has no `https://` (write `https://tools.example.com`, not `tools.example.com`);
- `WALLET_ADDRESS` is not an address. A value that looks like a private key or a recovery phrase is refused and never printed. If one was ever saved in a shared file, a log or your host's settings, treat that wallet as exposed and move its funds.

`FREE_MODE` takes the one value `true`. `FREE_MODE=1` leaves the server in paid mode, and the boot log says so.

## Security headers

A self-hosted server sends `Strict-Transport-Security: max-age=63072000`: browsers use https for this host for two years. It leaves out `includeSubDomains` and `preload`, which would also bind your other subdomains to https. Add them at your proxy if you want them. Browsers ignore the header over plain http.

## Settings that credits keys need

Credits need more than their switch. All of these, or nothing is sold:

- `CREDITS_SALES=on`.
- `STRIPE_SECRET_KEY`, your card checkout.
- `CREDITS_GUARDS_FILE` (or `CREDITS_GUARDS_JSON`), your private limits table. [`docs/example-credits-guards.json`](https://github.com/MikeyPetrillo/Agent402/blob/main/docs/example-credits-guards.json) shows the format; every value in it is a placeholder to replace.
- `EMAIL_FROM` with `RESEND_API_KEY` or `ZEPTOMAIL_TOKEN`. A buyer signs in with an emailed code before paying.

The boot log's `Prepaid credits` line names each one that is missing. See [[Credits]] for the table and the rest.

## Your own tools and upgrades

Put a tool of your own in a folder and name the folder in `OPERATOR_TOOLS_DIR`. The server reads every `.js` and `.mjs` file in it at boot and sells what they export next to its own tools: the price, the tool page, `/api/pricing`, `/openapi.json` and the MCP listing carry it. The files stay outside the source, so an upgrade leaves them alone. This one is [`examples/own-tools/reverse-text.js`](https://github.com/MikeyPetrillo/Agent402/blob/main/examples/own-tools/reverse-text.js):

```js
export default {
  route: "POST /api/own/reverse-text", // POST or GET, then /api/own/ and the slug
  name: "Reverse text",
  slug: "reverse-text",
  category: "text",
  price: "$0.001",
  description: 'Reverse a string. Example: {"text":"abc"} gives {"reversed":"cba"}.',
  discovery: {
    bodyType: "json", // for a POST; a GET leaves it out
    input: { text: "abc" }, // the example a buyer is shown
    inputSchema: { properties: { text: { type: "string", description: "The text to reverse" } }, required: ["text"] },
    output: { example: { reversed: "cba" } },
  },
  handler: (input) => {
    // A thrown error with a 4xx statusCode is an answer the buyer is not charged for.
    if (typeof input.text !== "string") throw Object.assign(new Error('"text" is required'), { statusCode: 400 });
    return { reversed: [...input.text].reverse().join("") };
  },
};
```

```bash
OPERATOR_TOOLS_DIR=./examples/own-tools FREE_MODE=true npm start
curl -s -X POST http://127.0.0.1:3000/api/own/reverse-text -H 'content-type: application/json' -d '{"text":"abc"}'  # the example tool
```

- A file exports one tool, or a list of tools. The route of your own tool is `POST` or `GET`, then `/api/own/` and the slug.
- The folder is on this machine. The server does not fetch tools from an address, and it does not read folders inside the folder.
- The files are code that runs as part of the server, with the same access to its keys and data. Put in only code you trust, and keep the folder writable by you alone.
- A mistake stops the boot with the file, the tool and the field named: a slug another tool has, a price that is not a dollar amount, an example that leaves out a required input.
- The fields are `route`, `name`, `slug`, `category`, `price`, `description`, `discovery`, `handler`, and if you want them `tags`, `aliases`, `mimeType` and `validateInput`. A tool whose price depends on the call, or one that needs a settlement rule of its own, is still a change to the source under `src/tools/`.
- A changed file is read at the next start.
- In Docker, mount the folder and name the path inside the container: `-v "$PWD/my-tools:/app/my-tools:ro" -e OPERATOR_TOOLS_DIR=/app/my-tools`.

`GET /health` shows the running version in `meta.version`, so you can confirm an upgrade took.

## Free mode vs paid mode

See [[Free Mode and Paid Mode|Paid-Mode]].

## Optional infrastructure

### Redis (response caching)

Set `REDIS_URL` to enable response caching for eligible routes. The server defines a `CACHEABLE_ROUTES` set internally: deterministic, read-only tools whose output can be safely replayed. Cache is env-gated: no `REDIS_URL`, no caching, no behavior change.

### Postgres (analytics)

Set `ANALYTICS_DATABASE_URL` (or `DATABASE_URL`) to enable call-level analytics tracking. This records per-tool call counts, latency, and error rates. Also env-gated: without the variable, analytics is a silent no-op.

### State database (Postgres) or SQLite (built-in)

Set `STATE_DATABASE_URL` to a Postgres connection string to keep the server's state (documents, records, logs, memory namespaces, PoW replay, and the leases every scheduled loop runs under) in a `state` schema (`STATE_DB_SCHEMA` renames it). This is what lets two containers overlap during a deploy, and it is how the hosted instance runs. The file stores are imported once on first boot with it set.


Without `STATE_DATABASE_URL`, stats, memory namespaces, and PoW replay protection use SQLite (better-sqlite3, WAL mode), and the other stores are files beside them. The directory is `AGENT402_DATA_DIR` when you set it, else the `/data` volume when one is mounted, else the temp directory under `NODE_ENV=production` (the project's container image sets it, and a container's temp directory is its own), else `data/` inside your checkout, created private to your user. The first line the server logs names the directory in use:

```
[state] file stores live in /home/you/Agent402/data (this checkout's own data directory; set AGENT402_DATA_DIR to move it)
```

Keep that directory across deploys and back it up: it holds the ledgers ([Backing up a self-hosted server](#backing-up-a-self-hosted-server) says how). Two servers never share one directory: give each its own `AGENT402_DATA_DIR`. To run more than one server behind one address, see [[Running More Than One Replica|Running-More-Than-One-Replica]]. A server that finds stores an earlier version left in `/tmp` names them in a boot warning and says how to keep them; it does not read them on its own.

## Backing up a self-hosted server

What to back up depends on where your state lives. With `STATE_DATABASE_URL` set, the state is in Postgres: back that database up with your Postgres tooling, or with the offsite backup below. Without it, the state is the data directory the first boot line names.

### What the data directory holds

Which files exist depends on the features you use; list the directory to see yours. The main ones:

| File or directory | Holds |
|---|---|
| `agent402-sales.db` | the sales ledger |
| `agent402-refunds.db` | the refund ledger (refunds owed) |
| `agent402-revenue.db` | the revenue ledger |
| `agent402-receipts.db` | issued receipts |
| `agent402-decide.db` | the decision ledger |
| `agent402.db` | memory namespaces |
| `agent402-stats.db` | call statistics |
| `agent402-pow.db` | used proof-of-work challenges |
| `agent402-economy.db` | ecosystem history |
| `status.db` | status history |
| `credits/` | prepaid credit balances, one JSON file per key |
| `human-checkout/` | card report purchases, one JSON file per record |
| `stripe-subscriptions.json`, `mpp-subscriptions.json` | card and MPP subscriptions |
| `agent402-referral-settlements.json` | open marketplace settlements |
| other `*.json` and `*.ndjson` files | smaller stores: alerts, follow-ups, monitor runs, counters |

Each `.db` file is a SQLite database in WAL mode, so while the server runs it is three files: the database, its `-wal` and its `-shm`. Recent writes sit in the `-wal` file until SQLite folds them into the database. A store whose own variable names another path (`SALES_LEDGER_DB`, `REFUND_DB_DIR`, `CREDITS_DIR`, `HUMAN_CHECKOUT_DIR` and the like) lives there instead: include that path in the copy.

### Copy it safely

A plain `cp` of a `.db` file while the server is running is not a safe backup: it can miss the writes still in the `-wal` file, or catch the database in the middle of a write. Use one of these instead.

**While the server runs**, let SQLite make the copy. This needs the `sqlite3` command-line tool from your OS package manager:

```bash
DATA=/home/you/Agent402/data            # the directory the boot line names
DEST=/backups/agent402-$(date -u +%F)
mkdir -p "$DEST"
for db in "$DATA"/*.db; do
  sqlite3 "$db" ".backup '$DEST/$(basename "$db")'"
done
rsync -a --exclude '*.db' --exclude '*-wal' --exclude '*-shm' "$DATA"/ "$DEST"/
```

`.backup` reads a consistent snapshot under a live writer. `sqlite3 "$db" "VACUUM INTO '/backups/copy.db'"` does the same and compacts the copy; it refuses to overwrite a file that exists. The `rsync` line copies the file stores. A file copied while the server writes can lack the newest records, so for a copy you plan to move to another machine, use the next way.

**With the server stopped**, copy the whole directory, each `.db` together with its `-wal` and `-shm`:

```bash
cp -a /home/you/Agent402/data /backups/agent402-$(date -u +%F)
```

A copy in the same directory or on the same disk does not survive losing the disk. Move it to another machine or bucket.

### Optional: the nightly offsite backup

The server can upload a backup to an S3-compatible bucket once a day. It is off until the four bucket settings are set, and the boot log says which: `[backup] not configured (BACKUP_S3_* unset)` or `[backup] nightly scheduler armed (...)`.

| Setting | What it does |
|---|---|
| `BACKUP_S3_ENDPOINT` | The bucket's S3 endpoint, an `https://` URL. Requests are path-style: the bucket name follows the host |
| `BACKUP_S3_BUCKET` | The bucket name |
| `BACKUP_S3_KEY_ID`, `BACKUP_S3_SECRET` | The access key pair the uploads are signed with. It needs to write and list in the bucket |
| `BACKUP_S3_REGION` | The region the requests are signed for (default `auto`) |
| `BACKUP_DATA_DIR` | The directory whose files are backed up (default `/data`). This setting does not follow `AGENT402_DATA_DIR`: when your data directory is anywhere else, set it to the directory the boot line names |
| `BACKUP_ENCRYPTION_KEY` | A 32-byte key, as 64 hex characters or base64. Each object is encrypted with it (AES-256-GCM) before upload. Unset, objects upload as plain gzip and the boot log warns. A value that is not a 32-byte key stops the run: nothing uploads in plain |
| `BACKUP_UTC_HOUR` | The UTC hour the daily run starts in (default 4, range 0 to 23). The server checks every ten minutes and makes one attempt per UTC day, so it has to be running during that hour |
| `BACKUP_KEEP_DAYS` | The retention period in days (default 14, range 2 to 90). The server deletes no backup: set a lifecycle rule on the bucket's `backups/` folder to the same number. This setting is what the run compares the bucket against, to report whether old days are expiring |
| `BACKUP_MAX_RUN_MB` | The most compressed megabytes one run uploads (default 512, range 16 to 4096). A file over what is left of the budget is held back for that run and counted in its log line (`held=`) |
| `BACKUP_MAX_TOTAL_GB` | A ceiling on what the bucket's `backups/` folder may hold (default 20, range 1 to 500). When it already holds more, the run uploads nothing and reports failed, which points at a missing lifecycle rule |
| `BACKUP_RETRY_MAX` | Extra attempts for one bucket request that the bucket pushes back (HTTP 429 or 503) or that fails in transport (default 6, range 0 to 12) |
| `BACKUP_RETRY_BASE_MS`, `BACKUP_RETRY_CAP_MS` | The wait before the first retry (default 1000) and the longest wait between retries (default 30000). The wait doubles each time, with jitter |
| `BACKUP_STALE_HOURS` | Hours without a successful run before the backup status reads `stale` (default 26) |

Make a key with `node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'` and keep a copy of it away from the server: an encrypted backup cannot be read without it.

What a run uploads, under `backups/YYYY-MM-DD/`:

- With `STATE_DATABASE_URL` set, the state database first: one consistent snapshot, each table as `state/<table>.ndjson.gz` beside `state/_schema.json.gz`.
- Each file in the top level of `BACKUP_DATA_DIR` as `<file>.gz`. A `.db` file is copied through SQLite's online backup, so a live writer does not tear it.
- Each directory there (`credits/`, `human-checkout/`) as one bundle, `<dir>.ndjson.gz`, holding the files directly inside it.
- `_manifest.json.gz` last, listing each object with its size and SHA-256.

With a key set, each name ends in `.enc`. Names containing `cache` or `tmp`, `.log` files and the `-wal` and `-shm` files are skipped. A second run on the same day overwrites that day's objects.

The run logs `[backup] OK day=... uploaded=...`, or `INCOMPLETE` or `FAILED` with the reason. `GET /api/gateway-status` carries the result as one word under `backup`: `off`, `ok`, `held`, `failed`, `stale`, `unencrypted` and a few more.

### Restore

Stop the server first.

**From a copy you made yourself:** put the files back into the data directory. Before you write a `.db` file, delete the `-wal` and `-shm` files left beside the one it replaces, unless your copy carries its own pair: sidecars from the old database make the restored one read as corrupt or empty.

**From the offsite backup:** download the day's objects with any S3 client, then run `scripts/backup-restore.js` on each. It decrypts (`BACKUP_ENCRYPTION_KEY` in the environment, for `.enc` objects), unzips, and writes the result:

```bash
# one file; stale -wal and -shm beside the target are removed for you
node scripts/backup-restore.js agent402-sales.db.gz.enc --out /home/you/Agent402/data/agent402-sales.db

# a directory bundle, back into its directory
node scripts/backup-restore.js credits.ndjson.gz.enc --unbundle /home/you/Agent402/data/credits

# the state database, into an empty or existing one
STATE_DATABASE_URL=postgres://... node scripts/backup-restore.js --state-dir ./2026-01-31/state
```

`--state-dir` creates the tables from the schema object, then loads each table. Over existing tables it adds only the rows that are missing; add `--replace` to empty each table first. Run the script with no arguments to print its usage line.

Then start the server, read the first boot line to confirm the directory, and check `curl http://localhost:3000/health`.

### Test a restore

A backup you have not restored is a guess. From time to time, restore into a scratch directory, without touching the live one:

```bash
mkdir /tmp/restore-test
# restore or copy the files into /tmp/restore-test, as above
for db in /tmp/restore-test/*.db; do sqlite3 "$db" "PRAGMA integrity_check;"; done
AGENT402_DATA_DIR=/tmp/restore-test FREE_MODE=true PORT=3001 node src/server.js
```

Each `integrity_check` prints `ok`. The boot line names `/tmp/restore-test`, and `curl http://localhost:3001/health` answers `{"ok":true,...}`. Start this server without your `.env`, so no payment rail, mail or scheduled job runs against the copy. Delete the scratch directory afterward.

## Health checks

- **`GET /health`**: returns `200` and a deliberately small public body: `{ ok, meta: { toolCount, build } }`. Process uptime and the operating-mode/feature flags are **operator-only** and appear only on the token-authenticated response. Use this path as your load-balancer or container health probe.
- **CI heartbeat**: the repo's `heartbeat.yml` workflow probes the hosted instance every 15 minutes and auto-opens a GitHub issue on failure. You can adapt the same workflow for your own deployment.

## Verifying your deployment

```bash
# The quick start, end to end: boots a server of its own and checks it
node scripts/self-host-quickstart.js

# Every tool against its own documented example, on a server you started
FREE_MODE=true PORT=3000 node src/server.js &
TARGET_URL=http://localhost:3000 node scripts/test-all.js
```

The second sweep calls live upstreams, so a tool whose key or program you have not set up answers 503 there; the boot log and the section above name those.

## See also

- [[Getting Started]]: your first call in 60 seconds
- [[Architecture]]: how the server, paywall, and facilitators fit together
- [[Security Model]]: SSRF defense, PoW scoping, paid tools
- [[Operations]]: CI pipeline, heartbeat watchdog, deploys
- [[Configuration]], [[Troubleshooting]] and [[Upgrading]]
- [[Running More Than One Replica|Running-More-Than-One-Replica]]: the shared stores a second server needs
- Per rail: [[Solana]], [[Stellar]], [[Algorand]], [[Tempo]], [[Card Payments|Card-Payments]], [[Credits]]

## Optional: charge per call with x402

The same server can require payment per call: useful if you host a public
instance. Payments are the default posture: a bare `npm start` **fails closed**,
exiting unless `WALLET_ADDRESS` is set: running without payments is the
explicit opt-in (`FREE_MODE=true npm start`). To charge, set `WALLET_ADDRESS` and
the CDP facilitator keys (free at [portal.cdp.coinbase.com](https://portal.cdp.coinbase.com)),
and agents pay in USDC on Base (or Solana, Polygon, Arbitrum One, Monad, Celo, Arc, Ink, Stellar,
Algorand, or USDG on Robinhood Chain via `PAYMENT_NETWORKS=…,robinhood` +
`ROBINHOOD_FACILITATOR_URL`, or USD1 on BNB Chain with `BNB_RAIL=on` and
`BNB_PAYMENT_TOKENS=usd1`) via standard x402 clients:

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

**MPP dual-stack.** The paywall also speaks MPP (Machine Payments Protocol,
the IETF-track `Payment` HTTP auth scheme from [tempoxyz/mpp](https://github.com/tempoxyz/mpp)):
the same 402 carries a `WWW-Authenticate: Payment` challenge, `Authorization:
Payment` credentials settle, and settled responses return a `Payment-Receipt`.
MPP has two methods here: `evm` settles identically to x402 (EIP-3009 USDC,
same facilitator, same price); `tempo` settles natively via
[Tempo](https://tempo.com)'s own relay (TIP-1034/TIP-20, no x402 facilitator
involved), a genuinely separate settlement path; set `TEMPO_API_KEY` to
enable it. An [`mppx`](https://www.npmjs.com/package/mppx) client works out
of the box for either method; set `MPP_SECRET_KEY` to enable the shim on your
own instance. Same URL either way: the buyer's client picks the dialect.

Agents without a wallet still use most pure-CPU tools by solving a single-use
sha256 proof-of-work (a fraction of a second on a laptop; the MCP servers do it automatically). Details:
[wiki: Paying with x402](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-x402)
· [Paying with MPP](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-MPP)
· [Paying with Compute](https://github.com/MikeyPetrillo/Agent402/wiki/Paying-with-Compute).
