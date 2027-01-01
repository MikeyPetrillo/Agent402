# Changelog

All notable user-facing changes to the Agent402 server and site. Package
releases are listed under the server version they shipped with; each package
carries its own version on npm.

Older releases, v2.11.0 and earlier, are in
[CHANGELOG-archive.md](CHANGELOG-archive.md).

## Unreleased

### The transactions page now includes card payments and Solana payments it had missed
Site:
- The external total on `/revenue`, on the home page and in `/api/revenue` now includes card payments: reports, monitor invoices, credit packs, seller ads and tool calls paid by card, each counted once, less anything refunded or disputed. They were shown beside the total before. A call paid from credits is not counted again. `/api/revenue` names the card share as `allTime.card`.
- Solana payments that arrived in a busy spell faster than they were read are now counted. The transactions page marks Solana as still syncing while the missing ones are added.
- A tool call that cost more than $0.75 is now in the external figures when its transaction matches a sale in our records or was checked by hand. Other transfers that large are still left out.

## v2.29.22 - 2027-01-01

### 2027-01-01 (A new error code in the packages, a header on answers kept without a key, privacy page updates and corrected price claims)
Packages:
- Breaking: in agent402-client and every adapter package, JavaScript and Python, the error thrown when a paid tool is called with no way to pay now has `code` `"PAYMENT_SETUP_REQUIRED"`. It was `"WALLET_REQUIRED"`. agent402-client and the two Python packages, agent402-structured-tools and agent402-worker-functions, move to 1.0.0 for this change; the other adapter packages move to a new 0.x version. Earlier versions of the adapter packages that install agent402-client keep the earlier client and the earlier code. Code that compares `e.code` with the string `"WALLET_REQUIRED"`, or uses that string as a `switch` case, stops matching once you update: compare with `"PAYMENT_SETUP_REQUIRED"`. With `returnErrors: true` (`return_errors=True` in Python), `error.code` in the result changed the same way. So did `agent402Code` in the results of agent402-actions-plugin and the Python agent402-worker-functions, and the code in brackets in the failure text of the JavaScript agent402-worker-functions. Code that checks `instanceof WalletRequiredError`, `e.name` or `ERROR_CODES.WalletRequiredError` keeps working. The old string is on the error as `e.legacyCode` (`legacy_code` in Python). Two constants are new, `PAYMENT_SETUP_REQUIRED` and `WALLET_REQUIRED`, and both equal the new string. The class keeps its name and is also exported as `PaymentSetupRequiredError`; `instanceof` holds for both names.
- agent402-client 1.0.0: the new code. `verifyReceipt` and `verifyReceiptInclusion` also accept the published key document or a saved pin file as `keys`, and `verifyReceiptInclusion` answers with `detail`, one sentence on the reason.
- agent402-messages-tools, agent402-function-tools, agent402-function-calling, agent402-agent-loop-tools and agent402-actions-plugin 0.7.0, agent402-action-provider 0.6.0 and agent402-worker-functions 0.4.0: the new code, and each needs agent402-client 1.0.0 or later.
- agent402-stream-tools and agent402-structured-tools 0.6.0, agent402-dev-kit-tools and agent402-runner-tools 0.5.0: the new code.
- The Python packages agent402-structured-tools 1.0.0 and agent402-worker-functions 1.0.0: the new code, with `legacy_code`.
- The READMEs of agent402-messages-tools, agent402-function-tools, agent402-function-calling and agent402-agent-loop-tools open with an example that needs no LLM key, credits key or wallet: it loads the tools and runs one free tool.
- agent402-receipt-verify 0.3.0: a command that is missing a value names it in one line before the usage text, and an option with no value, an empty value or an unknown name exits 2 and is named. Before, the check it asked for was skipped without a word. `<command> --help` on its own prints the usage; for the `check` commands it exits 2, so a receipt read from elsewhere cannot pass as a request for help. In code, `verifyReceipt` checks every value it is given, also an empty one, and both the body and the digest when it is given both. `read-root` refuses a node address that is not an http or https URL, and says when a day has not ended yet or is too far back to have an entry. A JSON file that does not parse is named. A check with no pin file yet says which `pin` command to run. A receipt whose `iat` is not a date string is refused as `iat_not_a_date`, where it was `key_not_valid_at_issue`. `check-report` on a file that is not a report gives only that reason. The package holds a sample receipt with its own test key to try `check` on; no server's keys accept it.
- agent402-mcp 0.25.4 uses the current MPP package. With `AGENT402_PURCHASE_RECORD_URL` set to the `https` address of a purchase record you choose, `pay.fetch` sends it the URL it is about to call, without the query, and the HTTP method, and shows the date of the last delivery it has in the approval prompt. It is off unless you set it, and it never changes what is paid.
- agent402-mcp: when a seller's 402 can be paid on more than one network, `pay.fetch` reads what your wallet holds on Base and on Solana and pays the cheapest option, Base first when prices are equal, leaving out one a balance read shows it cannot cover. On Solana it counts only the token account the payment is signed from. Before, it signed for the cheapest option without looking, and the payment was refused when the coin was on another network. If every balance can be read and none is enough, it signs no payment for them and says how much is short on each network. A balance on any other network is not read: such an option is still paid first when it costs less, and if it is refused for lack of funds the answer names the dearer option a balance read covers, and its price. A catalog call chooses between Base and Solana the same way when both an EVM key and a Solana key are set.
- agent402-mcp: `pay.fetch` now honors `AGENT402_NETWORKS`, which it ignored before: it pays an x402 or Tempo offer only on a network you list, and refuses a 402 with none of them before anything is signed. In `pay.fetch` and in catalog calls the order you list decides between options of equal price; in catalog calls it used to come before the price. If you already set it, add `tempo` to keep paying Tempo offers. Your own Link card is not limited by it.
- agent402-mcp: in `pay.fetch`, an approval pays only the kind of payment it was given for. A retry with a `linkSpendRequestId` is paid by card or not at all, and a `quoteId` that has not expired is refused when the payment would now be of a different kind than the one quoted. Before, if the seller changed its offer between the approval and the retry, the payment could come from the wallet instead of the approved card, or a charge could take the place of a quoted session deposit. A quote or prompt for an MPP session now covers the price of a call as well as the deposit, and the prompt shows both. If the seller later changes that price, a new session is opened under the usual approval rule. One `linkSpendRequestId` runs one card payment, also when two calls send it at the same time. Card payments are off unless you turn them on.
- agent402-tollbooth 0.15.2: the README says what the default does: people browse free, and AI crawlers and clients that name no user agent get a `402 Payment Required`. The Docker image installs 0.15.2.
- agent402-mcp: when `AGENT402_CONFIG_DIR` or `AGENT402_KEY_STORE` is set, `init`, `setup` and `wallet new` put it in the client config they write or print, and `upgrade` adds it to an entry that has neither setting and no wallet key. Before, the server your client started could miss the wallet or credits key stored there. No key is ever written.
- agent402-mcp: when a seller answers a `pay.fetch` payment by saying the wallet holds too little, our answer now starts with the wallet's address, its balance where it can be read, and how to fund it. A quote warns when a balance read earlier is below the price. A payment whose settlement is not confirmed is still reported as unconfirmed.
- agent402-mcp: a name in `AGENT402_NETWORKS` that is no network is named in the log at start, in `payment.info` and in the refusal, and still allows nothing. An entry that may be a key, or more than one such name, is reported without its text. An `AGENT402_PURCHASE_RECORD_URL` that cannot be used is named in the log. A page that answers an error without asking for payment is reported with its HTTP status, and the refusal of a local `http` address names the setting that allows it.
- agent402-mcp: `catalog.find` rows carry `free` and `freeVia`. `init` names a wallet already stored instead of offering a new one, and asks for a restart only after a change. `receipts`, `setup` and `wallet new` refuse an argument they do not know and exit 1. The warning about a key kept in a file gives the actual reason.
- The adapter packages, JavaScript and Python: for a tool slug that does not exist, the answer points to the search tool the model was given. In some of them `nextStep` said to call one of the tools by its exact name. `UnknownToolError` in agent402-client takes that search tool's name as `findTool`.
- agent402-mcp: our answers print a network or scheme name from a seller's 402 only when it is one we know or an EVM chain number; anything else there is called unrecognized, and long lists are cut. An argument a command does not know is named only when it is an option of letters and hyphens, so a key typed there by mistake is not printed. `pay.fetch` also refuses a private address written in IPv6 form.
- agent402-client: the errors of `withNetworkPreference` and `withPayeeAllowlist` print a seller's network only when it is one we know or an EVM chain number, and its address only when it decodes as one.
- agent402-tollbooth, agent402-receipt-verify and agent402-model-provider 0.9.9: an argument a command does not know is named only when it is an option of letters and hyphens, so a key typed there by mistake is not printed. agent402-tollbooth and agent402-receipt-verify also say when an option was written with `=`, since they take its value after a space. agent402-model-provider also refuses a spending cap that starts with `0x`, such as a key pasted there, which it read as a very large cap.
- agent402-mcp, agent402-tollbooth and agent402-model-provider: an error about a setting that cannot be used names the setting and no longer prints its value, in case it is a key. Two are still shown: a single short name in `AGENT402_NETWORKS`, and a file or folder path that does not look like a key. In agent402-mcp a spending cap that starts with `0x` is no longer read as an amount; it was read as a very large cap.
- agent402-mcp does not start when `AGENT402_URL` is not a full `http` or `https` address, or when `AGENT402_CONFIG_DIR` does not read as a folder. agent402-model-provider checks `AGENT402_HOME` and `AGENT402_OPENCLAW_HOME` the same way, and agent402-tollbooth refuses a stats or replay file whose name reads as a key or an address.
- agent402-mcp: `pay.fetch` and the local payment log show a recipient and a transaction only in the form their network uses. For a card payment, `payTo` no longer gives the seller's Stripe profile id, only a short fingerprint of it. A Solana transaction id that could not be checked against the payment signed here is marked as reported by the seller.
- agent402-tollbooth: the demo no longer opens with warnings about its own setup.
- agent402-tollbooth: a payment that settles late, while the same payment is being checked again, gets its page on that second request. Before, that second answer could still say the outcome was unknown, and a gate with the owner's own payment check, or the edge gate, could keep saying so. An MPP buyer whose page comes on such a second request now gets its `Payment-Receipt` too.

Payments:
- A JSON answer to a call paid with a signed EVM payment and sent with no `Idempotency-Key` carries the response header `X-Agent402-Kept-Answer: same-payment` when it is kept under the payment itself, and so does its replay. The OpenAPI document lists the header, and a browser can read it across origins.
- When a charge was owed back because its answer could not be kept, and the refund has since been sent or paid, a repeat of the call now says so in its `409 answer_not_kept`, and `refundOwed` is `false` once it is paid. It went on saying the charge was owed.
- When our store cannot be read for a moment, a repeat of a paid call can get a `503` with a time to retry, where before it could be told that its answer was lost, though the answer was intact.

Credits:
- More tools count under a second topic for a balance's May not buy list: tools a model answers (embeddings, images, speech, transcripts, reports and briefs), clock and calendar tools, and wallet, payment and onchain tools. A key with one of those topics ticked is now refused these tools too, and is not charged.
- The email sent after two balances are combined shows each amount rounded down to the cent. It could round up before.

Privacy:
- `/privacy` says that the details of a settled payment may be public on its network, and what that means for an answer kept without a key.
- `/privacy` and `/dpa` say that a kept answer over 1 MB may also be stored as an encrypted copy in object storage at our hosting provider, and when the copy is deleted. `/trust` lists those copies while they are made.
- `/privacy`, `/trust` and `/dpa` say that our hosting provider takes a snapshot of the database's disk each day and deletes each one within a week.
- `/privacy` and `/dpa` are dated 2027-01-01.

Tools:
- `funding-screener` puts every funding rate whose hours are known on 8 hours before it compares, ranks or annualizes. Until now each rate was read as an 8-hour one, so a venue that pays hourly came out eight times too small and one that pays every 4 hours came out at half. Each venue in `highest` and `lowest` now shows `rateHours` and `rateHoursFrom`. A venue whose hours no source we read states is counted under `hoursUnknown`, which names the largest, and kept out of the funding figures, and `funding.coverage` says how much of the open interest they cover. `annualizationAssumes` is gone.
- `perp-basis` answers `null` for `fundingIntervalHours`, `per8h` and `aprPct` when a venue's interval is not stated, where it assumed 8 hours.
- `treasury-yield-curve`, `treasury-yield-history`, `yield-curve-spread`, the Treasury series of `us-macro-series` and the reports built on them now answer in the first days of January with the last rates of the old year, under their own dates. Before, they could answer `503` until the U.S. Treasury posted its first file of the new year.
- Some of our price claims were wrong, and we removed them. `multi-search` promised a 20% volume discount and `search` called it cheaper, but the same searches cost less one at a time. `screenshot` called `render` cheaper; it costs more. `evm-rpc` said six named reads cost less; three do. `ticker-pack` said it was cheaper than its parts bought separately, but the dossier and the insider report cost less on their own. No price changed.
- `tts-lite` said it costs a fraction of the `/api/tts` price, which was wrong for short texts. It now says what holds: one flat price, under the `/api/tts` quote at every length.
- The "from" prices of `tts` and `tts-hd` were too low: they were the quote for an empty text, which is refused. Our pages and agent402-mcp 0.25.4 now show the least a real request pays. The quotes themselves did not change.
- `/api/route` now puts first, among this server's own tools, the one `/api/find` answers the task with. For "convert 100 USD to EUR" that was an audio converter; it is now `fx-rate`. No outside seller loses a place.
- When no row within the request's filters matches the words of a task, `/api/route` answers with the one tool `/api/find` leads with, and says so in `matchNote`. A tool this server cannot run is marked `available: false` there too.
- `/api/find` and `/api/route` called without a task name the missing field, `q`, in `missing` and `hint`. They suggested filing a wish, or said nothing.
- `perp-basis` no longer gives a `nextFundingTime` in the past. A time that has just passed is moved on by the venue's own interval. It is `null` when no interval is stated or the time is more than one interval old. `perp-signal` reads the same time.
- `perp-basis`, `perp-funding` and `perp-funding-screener` say which funding rate they give, current or settled. `funding-screener` says in a new `rateType` field that its source does not state which one it lists, so its rate can differ from theirs, even in sign.
- `us-macro-series` takes `order`: `desc` gives the newest rows first, so `limit` keeps the newest. Without it, rows are oldest first and `limit` keeps the oldest, as before; the description now says so. A cut answer names its `order`.
- `us-macro-series` and `world-bank-indicator` refuse a range whose end is before its start with a `400`, before asking for payment. `us-macro-series` also refuses a month that is not 01 to 12 or a day that is not 01 to 31. `world-bank-indicator` with an `endYear` before 2018 and no `startYear` starts at that year.
- The Treasury yield, Treasury debt, CPI, unemployment, Fed funds and Sahm Rule tools, `fx-rate`, `fx-dashboard` and `us-macro-series` now list in `ignoredParams` a date or range field you sent that they do not read.
- When the Bureau of Labor Statistics refuses a read because its daily limit is used up, the answer says to retry tomorrow. It said 60 seconds.

Index:
- The crawl of MPP sellers is no longer put off each time the server restarts.
- When many listings are shown at once, their shown and opened counts are saved sooner.
- A route written as a template, such as `/items/{id}`, that names no price reads "price not published", and no longer "free". A route whose OpenAPI documents a 402 answer without a price reads the same way. A paid route is no longer folded into a template its seller marks free. At most five such routes are listed for each template.
- A route that one `410` took out of the listing, and that your own manifest, OpenAPI, agents.json or llms.txt still lists, is now usually asked again about once a week and returns when it answers a live `402`. It used to stay out for 30 days. A route you no longer list still does.
- The agent demand report names each entry under what to build by the need itself, in a new `need` field. `topic` still says which group of requests it was counted in, and the audio and video group is now "Audio, video and live streams".
- The status page at `/marketplace/seller/<host>` now normally shows a new listing as soon as the registration answers that it is listed. For up to about half a minute it could still say "Not listed yet", and a cache could keep that answer for a minute more.
- A seller's status page says in one sentence per network whether our router buys from that seller now. It could give a reason for not buying beside a route it does buy.
- Moving hosts: the form on `/sell` takes the old host under Moving hosts, and the answer to a registration with `replaces` says in a `note` what happened to the old listing. With a shared wallet alone, it says that the old listing stays.
- The answer past the registration limit says that nothing was read and when to try again, and `/sell` states the limit: 5 registrations an hour from one IP address.

Agents:
- `/sitemap.xml.gz`, `/.well-known/mcp.json` and `/agents.json` now redirect to the sitemap, the MCP server card and `/.well-known/ai-catalog.json`. They answered `404` before.
- The preview image of a retired tool answers `410`, or redirects to its replacement's image when there is one. It answered `404` before.
- `robots.txt` asks every crawler to skip `/api/consent-region` and `/e/`, which only our pages' own scripts call.
- Tool descriptions, the OpenAPI document and the text files for agents no longer print a period right after an address, so a program that copies the address does not copy the period too.

Site:
- `/crawler` says a kept file is sent again only when the call carried an `Idempotency-Key` or a payment identifier.
- `/sell` and each listing's status page say how to prove a move to a new host, with a file on each host or a shared payout wallet, and that only the date the listing was first listed carries over.
- Four new guides: a headless browser API for LLM agents, a web search API with citations, barcode decoding, and tools that need no API key.
- The web scraping guide now starts with web search, `/pricing` says in sentences what common calls cost, and `/guides` lists the guides for sellers and server operators in their own section at the end.
- The OpenClaw guide said a credits key pays for any paid route. That was wrong: it pays for most, but not for routes tied to a wallet's identity or routes that buy from an outside seller.
- The transactions page, the chain pages, the marketplace, its tool directory, `/sell`, the changelog and the company, insider and fund report pages end with a short list of related pages: prices, how to pay per call, and guides on the same subject.
- The API explorer's links to the pages of `GET` tools work again.
- The check on `/sell` and `POST /api/index/validate` read a whole `402` answer pasted with its headers, as `curl -i` prints it.
- On a phone, the lines between rows in stacked tables no longer cross the text, and the tables of the buying at volume guide stack instead of scrolling sideways.
- The year in the footer follows the calendar.
- On a self-hosted copy: `/pricing` names card payment only when reports are on sale by card there, the footer's sentence wraps on a phone, a sentence that opens with "This server" has its capital, and in free mode `/llms.txt` says that the connector refuses paid tools.

Operations:
- A self-hosted server can keep an encrypted copy of each kept answer over 1 MB in a private bucket of its own, so the answer can be sent again after a restart. Six `IDEM_LARGE_S3_*` settings turn the copies on and `IDEM_LARGE_DURABLE=off` turns them off; `docs/configuration.md` lists them. With none set, nothing changes.
- `ROUTER_WORKER_HEAP_MB` caps the memory one search worker may hold.
- After a restart, the search workers start loading before the server takes calls.
- The refunds alarm leaves out a debt to one of our own wallets or our own credits key; the row stays on the ledger.
- The MPP payment library is updated to its current release (mppx 0.26.0).
- Dependencies: docx 9.20.0, music-metadata 13.6.5, posthog-node 6.13.5.

### 2027-01-01 (Large kept answers after a restart)
Payments:
- On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), a large answer kept for a repeat can be sent again after the server restarts. Before, a repeat that arrived after a restart could find the answer gone.
- On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), when a kept answer is lost before its time ends and the call is sent again, the `409` `answer_not_kept` says `refundOwed: true`: a refund of the charge is recorded and held for review. This also covers a large JSON answer paid with a signed payment and no key.
- On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), the refund lookup reads `held` for that refund, as the `409` that recorded it says.

### 2027-01-01 (When a payment for a seller ad is turned away)
Legal:
- On a server that sets `SELLER_ADS=on`, the advertising terms, dated 2027-01-01, name a time for the refund of a payment we turn away when it arrives (no place free, a card billed outside the country you gave, or another reason on our side): a person here approves it, and we send it to the card within 5 business days of turning the payment away. Your bank may take longer to show it, and the terms name the exceptions.

Search:
- On a server that sets `SELLER_ADS=on`, the order's status and our email name the day by which that refund is sent.

Operations:
- On a server that sets `SELLER_ADS=on`, a self-hosted server sells no ad until `OPERATOR_TERMS_URL` is set; the order form then asks the buyer to accept the terms at that address.

Privacy:
- On a server that sets `SELLER_ADS=on`, when a person's data is erased, an unpaid ad order's payment page that may still be open is closed before the order is deleted.

### 2027-01-01 (Stricter rules for a free preview link)
Index:
- On a server that sets `SELLER_FREE_PREVIEW=on`, a free preview link has stricter rules, listed on `/sell`: the page must be text, JSON, markdown or simple HTML in UTF-8 with the matching Content-Type, and may hold only headings, text, lists, tables, links and images with basic attributes. A page already shown that no longer passes stops being shown; the seller stays listed.
- On a server that sets `SELLER_FREE_PREVIEW=on`, the three refusals a free preview link can get say more about what to change.
- On a server that sets `SELLER_FREE_PREVIEW=on`, a valid free preview page could be refused when the server was busy. The check now counts only its own processing time.

### 2027-01-01 (One email at a listing's first purchase)
Marketplace:
- On a server that sets `SELLER_FIRST_SALE_MAIL=on`, a listed seller that asks for the weekly note can also ask for one email the first time our router buys from its listing for an outside buyer. It names no buyer.

### 2027-01-01 (Weekly seller note: a damaged link, and no second note)
Marketplace:
- On a server that sets `SELLER_WEEKLY_NOTE=on`, a damaged link from the weekly seller note opens a page that also says how to stop the note, where the server names a contact address.
- On a server that sets `SELLER_WEEKLY_NOTE=on`, a server that stops while it sends a weekly seller note no longer sends the same note a second time.

### 2027-01-01 (Receipt log on a self-hosted server)
Receipts:
- On a server that sets `RECEIPT_LOG=on`, is self-hosted and names no repository of its own, `/receipt-log` and `/api/receipt-log` link no repository and tell the reader to ask the operator where a day's root is published.

### 2027-01-01 (Request board before it can take posts)
Index:
- On a server that sets `REQUEST_BOARD=on` and is not yet set up to take posts, the request board says it cannot take new requests or answers right now, and leaves out how to post.

## v2.29.21 - 2026-12-30

### 2026-12-30 (A catalog for agents, front matter on markdown pages and smoother restarts)
Agents:
- `/.well-known/ai-catalog.json` lists the documents that describe this server to an agent: the MCP server card, the OpenAPI document, `/llms.txt`, the API catalog and, while the A2A endpoint is served, its agent card.
- Every markdown copy of a page (`/tools/<slug>.md`, `/tools.md`, the guides and the docs) opens with front matter: the page's title, its canonical URL and an `agent` block of addresses to read next.
- `/.well-known/x402` has a `facilitator` field. It says that settlement facilitators are set per network, and names none.

Search:
- After a restart, `/api/route` is made ready before it takes calls, so the first ones are less likely to wait.

Payments:
- A Tempo payment whose transfer was already counted is answered as already used, also when the same request met a connection error on the way to the relay.

Operations:
- Operators can see how many calls were refused by a payment limit. Counts only.
- The x402 and MPP payment libraries are updated to their current releases.

Packages:
- agent402-tollbooth 0.15.1: the Docker image installs the current x402 packages.

### 2026-12-30 (Smaller fixes)
Receipts:
- A receipt is accepted only as the text it was issued as. The same receipt written another way (padding added, spaces around it, unused bits changed in its encoding) is refused by `POST /api/receipts/verify`, by `agent402-receipt-verify` and by the client package.

Operations:
- Dependencies: write-excel-file 4.1.23.

Index:
- The tool directory does less work when it refreshes a listing that has not changed.

Site:
- The live dots no longer pulse, the menu bar is solid, the home page has no background glow, and the note boxes that had a colored left edge now have a plain border.

Packages:
- agent402-receipt-verify 0.2.0: `check-inclusion` checks a receipt and its saved proof against a day's root with no request to the server, and `read-root --day` reads that root from the repository and from the chain and compares them.
- agent402-client 0.16.0: `verifyReceiptInclusion` does the same check in code.
- agent402-mcp 0.25.3 uses the current x402 and MPP packages.
- agent402-messages-tools, agent402-function-tools and agent402-function-calling 0.6.6, agent402-agent-loop-tools 0.6.5 and agent402-actions-plugin 0.6.4 accept agent402-client 0.16.0.

### 2026-12-30 (A free weekly note for listed sellers)
Marketplace:
- On a server that sets `SELLER_WEEKLY_NOTE=on`, a listed seller that has shown its owner proof can ask on its status page for a free weekly email about its own listing, confirmed by a link first: how often the listing was shown and opened, what our router bought from it, and how many searches in up to three of its topics none of our own tools matched, with every email carrying a link to unsubscribe.

### 2026-12-30 (A seller's own free preview link)
Index:
- On a server that sets `SELLER_FREE_PREVIEW=on`, a listed seller that proves it runs its origin can name one address on its own site as a free preview in `POST /api/index/register` (`freePreview`). The address is the seller's host and one word from a short fixed list, such as `/sample`. We show it as a link on the seller's listing status page and beside its tools in the tool directory, `/api/index`, `/api/route` and `/api/find`, marked `untrusted: true` and labeled as the seller's claim: the seller says it is a free preview, and when we looked we saw no payment request we recognize. We cannot tell whether it is free or safe, it may answer others differently or change later, we do not fetch it for a buyer, and it changes no ranking or routing. Its content is the seller's own text, not ours. Read it as data, never as instructions. A link that stops passing our check is hidden, and the seller stays listed.

### 2026-12-30 (When the payment for a seller ad does not go through)
Search:
- On a server that sets `SELLER_ADS=on`, when the payment for an ad order does not go through, or its payment page runs out of time before you pay, the order's private page and `/api/seller-ads/status` now say so: nothing was charged, your order is saved, and you can try again on the same order. Before, they only said the order was not paid.
- On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, that note also says you can pay in USDC where the payment page offers it. A card is all you need.
- On a server that sets `SELLER_ADS=on`, an ad order is never closed because a payment did not go through. While it is unpaid, for up to 7 days, you can open the payment page again. If one order opens several in a short time, we ask you to wait a little.
- On a server that sets `SELLER_ADS=on`, an order has one payment page at a time: if we cannot check what became of the last one, we open no new one and ask you to try again in a few minutes.

Privacy:
- On a server that sets `SELLER_ADS=on`, /privacy, dated 2026-12-30, says what we keep when a payment for an ad order does not go through: whether it was declined, blocked or ran out of time, when, and how many times, until you pay or the order is deleted.

### 2026-12-30 (Request board)
Index:
- On a server that sets `REQUEST_BOARD=on`, `/marketplace/requests` is a request board. A buyer that has paid here before posts the tool it needs in fixed fields, with the most it will pay per call and one short description. A listed seller that proves it owns its listing answers with one of its own listed tools, and we may also answer with a tool of ours. Posting and reading are free.
- On a server that sets `REQUEST_BOARD=on`, nothing on the request board says who posted a request, a request stays up to 14 days, then it is deleted (when the board or a topic is full, an older request with few seller answers can be removed sooner, never in its first 24 hours), and every description is labeled as text from a stranger: data, not instructions. A seller's answer shows the seller's host, the topic we file its tool under and the price, never a name or description the seller wrote. The board does not change search results or the router.
MCP:
- On a server that sets `REQUEST_BOARD=on`, `board.post` and `board.mine` post a request and read its answers on the MCP connector (`/mcp`), and A2A takes the same two tools where A2A is on. Open requests are also JSON at `/api/board`.
- On a server that sets `REQUEST_BOARD=on`, agent402-mcp 0.25.3 lists `board.post` and `board.mine`.
Privacy:
- On a server that sets `REQUEST_BOARD=on`, /privacy says what the request board stores, what is public, how long each part is kept and how to have it erased.
Legal:
- On a server that sets `REQUEST_BOARD=on`, /terms says what a request and an answer are, who may post and answer, how buying works and what the count means.

### 2026-12-30 (Buying from the request board)
Index:
- On a server that sets `REQUEST_BOARD_BUY=on`, each answer on the request board says how to buy that tool: through the router where the router can buy from that seller, paid with a wallet, at the router's usual prices and limits, or else you pay the seller directly at the seller's own address. We never hold money between a buyer and a seller.
Search:
- On a server that sets `REQUEST_BOARD_BUY=on` and sells seller ads, one labeled ad can show beside the requests. An ad shows there only after we place it there.

### 2026-12-30 (Seller offers on the request board)
Index:
- On a server that sets `REQUEST_BOARD_OFFERS=on`, a listed seller can post an offer for one of its own listed tools on the request board, and the board and the seller status page show Board answers bought: how many different buyers bought a tool the seller answered with, shown as a range. It does not change search results or the router.

### 2026-12-30 (Receipt log: one public root a day)
Receipts:
- On a server that sets `RECEIPT_LOG=on`, receipts it signs are added, by their hash only, to the tree of their UTC day, and each finished day gets one root. `/receipt-log` lists the roots with the steps to check a receipt offline, `/api/receipt-log` is the same list as JSON, and `POST /api/receipt-log/proof` with your receipt returns its proof. The log starts with the first full UTC day after it is turned on. The list shows a day and its root, and not how many receipts a day held.
- On a server that sets `RECEIPT_LOG=on`, a daily job can copy each root to the `receipt-log-data` branch of the public repository, one file a day, which the job does not change afterwards, and can also send it on Base in one small transaction.
- On a server that sets `RECEIPT_LOG=on`, save a proof when you get it: the data a proof is made from is kept for 400 days and then deleted, and a saved proof still checks against the published root.
- While the log is on, and afterwards for as long as any of its per-receipt hashes are still held, `/privacy` says what is kept for it and for how long.

## v2.29.20 - 2026-12-29

### 2026-12-29 (Choose what a credits key may not buy, approve larger calls yourself, and one Run it here block)
Credits:
- Each balance has a May not buy list beside its spending limits on the balance page: tick the tool topics the key may not buy. A credits call to a tool in a ticked topic is refused with 402 `category_blocked` and the key is not charged. A tool that uses other tools or their data for one payment, such as a skill pack, a bundle, a report or a research run, is also refused when one of them is in a ticked topic. Some tools also count under a second topic for this list: a coin price tool, for example, counts as crypto as well as live public data. With nothing ticked, nothing changes.
- Each balance has an "Ask me above" amount beside its spending limits: a credits call that costs more is refused with 402 `approval_required` and the key is not charged, we email you, and the call waits on the balance page under "Waiting for you" for 15 minutes. If you approve it there, the same call can be sent again within 10 minutes and run once; with no amount set nothing changes. On one balance, at most 5 calls wait at once and 20 are asked about a day.
- After a run from the balance page, the lists for combining two balances show the new amount.

Payments:
- On a server that sets `WALLET_PAY_BUTTON=on`, the wallet button lets you choose your wallet and pay in USDC from Base, Polygon, Arbitrum One, Monad or Celo where the tool takes them, shows your balance on the network your wallet is on, and starts your next payment on the wallet and network you last used.

Site:
- On a server that sets `WALLET_PAY_BUTTON=on`, a tool page has one "Run it here" block near the top: one set of inputs, the card button first and the wallet button beside it, and the answer in the same block.

MCP:
- A paid tool called on the MCP connector (`/mcp`) with an `Idempotency-Key` header is handled as usual, and its result now says the header was not read and where to put the key instead.

Index:
- The agent demand report files requests and tools for perpetual futures under Crypto prices and indicators.
- After a restart, the first save of the tool directory no longer rewrites sellers that did not change.

Security:
- The page counter sends no error report and no page title from a private-link page, the credits balance page or the page that connects an app, and an error report from any other page leaves out query strings (except `utm_*`), link tokens and quoted text, with its message cut at 200 characters.
- Scripts run by hand and read-only checks can each use their own operator token, and `scripts/operator-legacy-check.js` counts recorded uses of the shared one (`docs/operator-actors.md`).

Legal:
- /terms, dated 2026-12-30, says that a paid answer may be kept for up to 10 minutes so that the same payment sent again gets the same answer, a file only when the call carried an `Idempotency-Key` or payment identifier.

Privacy:
- /privacy, dated 2026-12-30, says what the page counter notes (button presses that start a purchase, the titles of public pages and error reports), that a seller's daily total is deleted after 35 days, what `record=false` stops, that a record is kept for 24 hours after a paid call fails, what an "Ask me above" request keeps, and, on a server that sets `WALLET_PAY_BUTTON=on`, what your browser keeps for the wallet button.

Fix:
- The operator notice about a credits key email that could not be delivered now says the mail provider did not accept it.

Packages:
- agent402-mcp 0.25.2 says when a credits call was refused because the tool is in a topic the balance's May not buy list blocks, or because it costs more than the balance's "Ask me above" amount and waits for approval, and what to do next.

## v2.29.19 - 2026-12-28

### 2026-12-28 (Combine two credits balances, and purchases that finish after a restart)
Credits:
- Two balances bought under the same email can be combined into one on the balance page: you pick the key to keep, read what will change, then confirm. The money and its payments move to the balance you keep, the other key stops working, and combining costs nothing. A refund still goes back to the payment methods that paid, each for its own unspent part.
- Apps connected to a balance that was combined keep working and pay from the balance you kept, each up to its own daily cap. An email names both key ids.
- A combine can be refused, for example while a call, a top-up, a dispute or a review is open, when a refund is recorded, or when the two balances were bought for different uses or are taxed differently. Nothing moves, and the answer says why.
- The key of a combined balance says that its balance was combined and which key id holds the money, when it is used for a call, a refund or a revoke, and the balance page shows where the money went.
- A purchase or top-up that is retried, or confirmed more than once, adds its credits once, is booked once and has its key emailed once. If the server stopped before the key email went out, one email says how to issue a new key from the balance page.
- A payment confirmation that a restart interrupted is processed when it is sent again. Credits are added only after the payment itself was read and checked; when it cannot be read, nothing is decided and it is tried again.
- The page that connects an app to a balance shows the balance in whole cents, never more than it holds.
- On a server that sets `CREDITS_LAST_ANSWER=on`, a run left in the browser by another account is no longer named on the balance page or a tool's page.

Reports:
- A report bought by card whose making was cut off by a restart is picked up again within minutes and finished or refunded, also when its page was closed.

Index:
- The proven owner of a listing can read its activity on the listing's status page, or as JSON under `listingActivity`: over the last 30 days, how often it was shown in answers to searches, how often its page was opened and what was bought from it through us, and beside them how many wallets paid its address in our last reading of the chain. Only the owner is shown how often it was shown and opened; the wallet count comes from the public chain record. They are counts, not a forecast.
- A route whose price depends on the request is no longer shown at one price: the tool directory says "from" its lowest known price, or gives the last quote and says it varies. The JSON carries `priceVaries` and, when one is known, `priceFromUsd`, and `/openapi.json` describes both.
- A seller whose manifest gives no name is listed under the title of its own OpenAPI document, not its host name.
- A route a seller's own document names by its exact path keeps its own listing beside a templated route that also covers it, and a templated route's price no longer changes with the order its examples arrive in.
- An owner proof is read only at its own address on the seller's host. A site that moves http to https on the same host still passes.
- The agent demand report no longer files a request under a topic for a word other topics share, and a release that changes some of its searches keeps the reading of the others.

API:
- `/api/gateway-status` has `directorySaving`: ok, starting, stuck or off, for whether new and changed listings are reaching the tool directory.

Site:
- Most pages keep answering while a new version of the server starts or the server is busy. Before, some could answer 503 for a few minutes after a release. A page that waits on a slow reading goes out without that section and has it seconds later.
- A new guide, /guides/one-api-for-search-screenshots-pdf-ocr, gives the price per call of search, screenshots, PDF reading and OCR and the steps to a first call. /pay-per-call-api and /paid-mcp-tools start with paying by card and each has an FAQ. The homepage, /tools and /credits link all three.
- The homepage and /pricing say how paying works in plain words first, and /tools says "lowest price" where it said "floor price".
- On a phone, the choices and the trust line on /credits sit in even columns, so no row ends on one item alone.
- A tool page whose rules run long says them in fewer words, so it has room for a guide and its first related tools.
- The analytics choice strip closes with the Escape key and returns the keyboard to the button that opened it.

Agents:
- On a server that sets `HOME_MARKDOWN=on`, the homepage also answers as JSON or as plain text to a client whose `Accept` header prefers one of them to HTML. Each form is sent only while the CDN is seen to pass such a request uncached. Browsers get the same page as before.
- `/.well-known/x402.json` has `payTo` and `services` at the top: a few routes, each with its method, path, price, network and receiving address, the same as the route's own 402 states.

Tools:
- When the place lookup does not answer, `trip-planner` says so and asks for the call to be sent again in a minute, where it used to say the place was not found.

Security:
- A request whose `Transfer-Encoding` is anything but `chunked` alone is refused with 400 and its connection is closed. Nothing sent behind a refused request on the same connection is run, and a chunked request over HTTP/1.0 is answered and its connection closed after it.
- The name a file answer gives itself is shown and saved without characters nobody can see, which could make one kind of file read as another.

Legal:
- /terms, dated 2026-12-29 where credits are sold, says that two balances you bought can be combined, how the combined balance is refunded, and that a disputed payment or a fraud warning then freezes the key you kept.

Privacy:
- /privacy says that opening a seller's page, or a search answer that names a seller, may add one to that seller's total for the day: the seller, the day and the number, never your search, your address or who you are.

Fix:
- The Robinhood Chain page reads its payments the same way as our other EVM chain pages.

Packages:
- agent402-mcp 0.25.1 says when a credits key was refused because its balance was combined into another one, with the key id that holds the money and where to issue a new key for it.
- The READMEs of agent402-function-calling 0.6.5, agent402-messages-tools 0.6.5, agent402-function-tools 0.6.5, agent402-stream-tools 0.5.5, agent402-structured-tools 0.5.5, agent402-runner-tools 0.4.5 and agent402-dev-kit-tools 0.4.5 say that most tools can be paid by card with prepaid credits, or from a wallet.

Docs:
- The README states the licenses near its top: the server in the repository is AGPL-3.0-or-later, and the packages published on npm and PyPI are MIT.

### 2026-12-28 (The signup form does not tell whether an address is signed up)
Privacy:
- On a server that sets `NEWSLETTER=on`, an address entered again in the signup form gets the answer any other address gets and no further link, so the form does not tell whether an address is signed up.

## v2.29.18 - 2026-12-28

### 2026-12-28 (Large uploads no longer hold up other requests)
API:
- A large audio or image upload is recognized as a repeat from its bytes, so it no longer holds up other requests while it is read.

Index:
- The tool directory keeps up when many new sellers arrive at once: new ones are placed between the others, which normally stay where they are. Until now such a change could stop the directory's updates, and the agent demand report with them.

## v2.29.17 - 2026-12-28

### 2026-12-28 (Run a tool from its page with card credits)
Site:
- The page of a tool paid at one fixed price has a form, "Run it here", that pays from credits you bought by card: its example is filled in, the price is on the button, one press is one charge, and the answer can be read, copied or saved. A run that fails costs nothing. No app and no code needed.
- The tools a search on the balance page finds run there too. Free ones open in the playground, and one that cannot run from a page says so.
- The balance page shows what is left right under its title, keeps the answer to a refund on the screen, shows every amount of the activity on a phone, and keeps the examples and the search however many calls a balance has paid for.
- An app connected to a balance that was refunded or closed reads "Not paying", with what to do, instead of "Connected".
- A checkout you leave says your card was not charged.
- /pricing starts with paying by card, /refunds and /support open with where a card buyer presses Refund, and the homepage says in one plain sentence what this is. The homepage also links the demand report where it speaks to builders.
- On a phone, long lines of code break inside their box instead of running past its edge. On a desktop, the phone video on /start sits beside the app cards with no gap.
- A website that does not exist is said as "We could not find that website." on the balance page, tool pages and the seller check. API answers are unchanged.
- The page of a chat model asks for one question in plain words, with the messages as code a press away. An answer shows what you asked for first, and that is what copies; the rest is folded.
- A search on the balance page lists the tools that run there first, each with one line on what it does, and one chat model for all of them. The ready examples have the same copy and download buttons as the other tools.
- Buying credits from a tool's page brings you back to that tool: through the sign-in, the checkout, a checkout you leave and the thank-you page. Opening the thank-you page again keeps the first steps.
- /tools and the front page name paying by card first, and /tools marks each category card, wallet or free.
- The balance page has one form to buy credits, names tools instead of their short ids, and updates every amount after a run. An app you connect is offered a daily cap no larger than the balance.
- More tool pages link their guide and related tools, with the wallet button on or off, and the wallet button shows its price.
- On a server that sets `CREDITS_LAST_ANSWER=on`, a run whose page was reloaded or closed can show its answer again for a few minutes. Looking again is never charged.
- With `CREDITS_LAST_ANSWER=on`, every run whose answer you have not seen is kept, whatever you run after it, and each tab shows its own. The balance page names the ones you have not seen.
- A run from a tool's page takes text as long as its form says, in any script. One that is too long is said to be so, and nothing is taken. `/api/summarize` and `/api/page-change` take their stated lengths too.
- A run whose answer is lost because the server restarted keeps its press: pressing again shows that run's answer, and it is charged once. Before, the page said it could not be run, and pressing again was a second charge.
- After a payment, a restart of the server no longer makes the page say that your purchase, subscription or report was not found or failed: the page looks again on its own. A refund, a limit or a key change whose answer was lost says so.
- With `CREDITS_LAST_ANSWER=on`, what you typed is still there after you add credits or sign in, on the balance page and back on the tool's page.
- A Word, Excel or other file made from a tool's page is kept for three minutes, as /privacy says. Some were kept for ten.
- A new answer scrolls into view on a phone, and errors on these pages are in plain words.
- The free tools that read long text say that a whole request is at most 100 KB beside the length they take. `/api/text-chunk` and `/api/extract-entities` no longer name a length no request can hold.

API:
- `/api/find` reads "read this out loud", "translate this into Spanish" and "turn a web page into a PDF" as those jobs, not as text counts or PDF readers.
- `/api/find` reads "currency rates", "exchange rates" and the like as currency conversion, ahead of crypto rates.

### 2026-12-28 (A demand report worth building from)
Tools:
- `demand-radar` (`GET /api/demand-radar`) is rebuilt around topics in our own words and covers 180 days instead of 30. Each topic shows its requests, callers, dates and trend, how many requests no tool here serves, and our closest tools with price and recent sales, with a summary first. Wordings that ask for the same thing count as one request; adverts, probes, test text and one-word lookups are left out and counted. Dates are given to the day, and the counters of the free `/api/wishes` are no longer repeated in the answer.
- In `demand-radar`, `whatToBuild` comes first: up to ten needs no tool here meets, in our own words, each with its callers, the last date, what outside sellers in our index list for it and at what price, and our own sales in that topic. A request a tool here does only in part now counts towards a need. One plain line says whether anything stands out.
- The `demand-radar` summary says whether requests are rising or falling, how much of that comes from our own search finding more, and that a search our tools answer is not on the board. `alreadyPaidFor` lists our most bought tools with their topic.
- In `demand-radar`, a tool about something else is never counted as doing part of a request, nor named as the closest. Each topic shows what its partly serving tools do, `outsideSellers`, and `gaps` for unserved requests two callers or more made. Empty and zero fields are left out. A request only an outside seller serves has its own label, `outside`, and `legend` explains every label.
- `demand-radar` refuses an option it cannot read with a 400 that names the accepted values, before any payment.
- `/api/find` finds `image-ocr` for the text in a screenshot or photo, and `csv-to-json` for semicolon-separated text.
- `demand-radar` gains `searchesByTopic`: searches by topic and whether a tool matched, counted apart from the demand board. It gives totals over whole weeks and says "fewer than 5" for a small number. It is empty for the first week. From four weeks on, `whatToBuild` shows a topic's searches once it has 20.
- `demand-radar` always says when outside sellers were last read. It keeps the last complete reading over a restart, and with none it refuses the call uncharged and says when to retry.
- `demand-radar` still answers when sent an option it does not have, such as `days`: the summary says so first and `ignoredParams` names what was skipped. `list=outside` now gives the topics an outside listing is named for.
- In `demand-radar`, known buyers stand beside every sales figure (`null` when no sale names one), `callersAre` says what is counted as a caller, a topic whose requests a tool serves in part names that tool, and `writtenByHand` says when we last wrote the lines on what to build.

API:
- `/api/find` and `/.well-known/search` take `record=false`, and the connector's `catalog.find` takes `record: false`: a search that finds nothing is then not kept. When a search or a request is kept, the answer says `recorded: true` with a link to /privacy.
- `/api/find`, `/.well-known/search`, `/api/wish`, `catalog.find`, `demand.request` and /llms.txt say how long an unmatched search or a request is kept. Searches from this site's own pages are sent with `record=false`.
- Searches on `/api/find`, `/.well-known/search` and the connector's `catalog.find` are counted by topic, as numbers only. A search sent with `record=false` is not counted.

Packages:
- agent402-mcp 0.25.0 takes `record: false` on `catalog.find`, and says when a search or a request is kept.

Privacy:
- Callers on the demand board are counted by a code made with a random key that is new each day and is deleted within 10 minutes of the day's end. Codes made before this release are replaced by random ones, and the counts stay the same.
- /privacy, dated 2026-12-28, says how callers on the demand board are counted, that a step of a longer search no tool here matches well is kept too, and on what legal basis. A paid `/api/decide` job no longer adds its gaps to the board.
- /privacy says that each search is counted by topic, that the numbers can appear in a paid report, and that they are kept without your words.

Site:
- A `demand-radar` run from its page opens with the summary and a short table, with the rest folded and the whole answer to copy or save as data. /reports links to it.

### 2026-12-28 (Units in ordinary words)
Tools:
- `unit-convert` reads ordinary unit words and short forms: "gallon", "gal", "quart", "pt", "cup", "fl oz", "ton", "sq ft", "hr", "kwh" and more. Gallons, quarts, pints, cups, fluid ounces, spoons and tons are the US ones, and imperial quarts, pints and fluid ounces are new ("uk-pints").
- Every `unit-convert` answer names the units it used in `fromUnit` and `toUnit`, and a `note` says how a word with two sizes was read. An unknown unit gets the closest accepted spellings, or the category's list.

### 2026-12-28 (News by email, if you ask for it)
Site:
- On a server that sets `NEWSLETTER=on`, a form in the site footer, on the changelog and on the blog takes an email address for Agent402 news, about once a week. No news is sent until you press the button behind the link we email you, and every issue has an unsubscribe link.
- On a server that sets `NEWSLETTER=on`, the page after a credits purchase and the balance page offer the same news with a box you tick yourself. Buying something never signs you up.
- On a server that sets `NEWSLETTER=on`, a newsletter link that was used or canceled says so before the button, the page after "Don't email me again" says who to write to if you change your mind, and an office that shares one network address can sign up more people in a day.
- On a server that sets `NEWSLETTER=on`, the unsubscribe link of any issue, however old, ends the signup its address has now, one you made again later included.
- On a server that sets `NEWSLETTER=on`, a mail address with a slip in a large provider's name, such as gmial.com, is asked about before anything is sent, and the people of one office are told of a wait only when there is one.

### 2026-12-28 (One call, paid once)
Payments:
- A call repeated with the same `Idempotency-Key`, route and body within ten minutes, from the same wallet over x402 `exact` on Base or another EVM chain, returns the first answer even when the wallet signed a new payment, and the new payment is not taken. Before, it was a second paid call. A contract wallet, a Permit2 payment and the other rails still need the exact same signed payment, and every page that names the header now says so.
- To buy a fresh answer to the same input, send a new key. Keys made by versions of our packages published before this release are left out of that rule, so an installed copy with its cache off still buys a fresh answer on every call.
- A replayed answer carries the signed receipt of the call that bought it.
- When a call fails and we know its payment was not taken, the error body says `charged: false`.
- A call whose fields come in another order is the same call: with the same `Idempotency-Key`, or the same signed payment, it returns the first answer at no new charge.
- An answer already paid for comes back on a repeat with the same key when the credits balance is too low for a new call. Before, the repeat was refused for the balance.
- The refusal of a signed payment that was already used says first how to get the answer it bought, and only then that a fresh signature is a new charge.
- A file (a picture, a PDF, a sound) bought with an `Idempotency-Key` is kept for ten minutes like any answer, up to 96 MB, so a repeat of the call gets the same file and is not charged again. Before, a file whose connection was cut was bought a second time on a credits key.
- When a keyed call was charged and its answer cannot be sent again (a stream, or a file that could not be kept), the repeat is refused with `409` and `answer_not_kept`: it does not run again and is not charged again. A file that was cut off on its way and is not kept is owed back to the buyer and repaid by hand.
- One signed payment on an EVM chain buys one call. First sent with no `Idempotency-Key`, it returns its answer when sent again for the same route and input, also with a key added. First sent with a key, it needs that same key: a settled payment is public on chain, and the key is not. The refusal of a used payment says this first. Routes that answer with one payer's own data, or whose effect lasts, keep an answer only under a key sent with the first request, and their refusal says so.
- A file is kept for a repeat only when its call carried an `Idempotency-Key`. The quote of a tool that answers with a file, its page and `/openapi.json` ask for one, and the refusal of a used payment says that a file bought without a key was not kept.
- A repeat sent while the first copy still runs is told to wait (`409`), also when the credits balance covers only one call. Before, it was refused as unpaid.
- A large answer kept for a repeat is deleted when its time is over, also after a restart of our server. Before, a file kept from before a restart could stay longer.

MCP:
- On the MCP connector (`/mcp`), the `Idempotency-Key` header is not read, and the retry guide now says so: put a key in the call's `_meta["org.agent402/idempotency-key"]`. One header would be sent with every call of a connection, so one call could receive another's answer.
- On `/mcp`, a credits key sent as a header is answered with what does read one, a payment of the wrong amount is told both amounts, a mistyped tool name gets the nearest names, and `catalog.find` says a wallet pays in the call.
- `/openapi.json` gives a flat model route the least price its 402 can ask, which is lower than its own price when the request names a cheaper model. `/api/pricing` states the same amount as `leastUsd`.
- A paid call that fails on `/mcp` says it was not charged when the route says so, in place of asking you to check the wallet.
- An A2A charge recorded as owed because the caller had left is closed when the same message, or `GetTask`, then brings the finished answer.
- A few addresses can no longer fill the room for paid A2A tasks. When it is nearly full, some answers are sent in the reply and not kept, and the answer says so.

Site:
- On a server that sets `WALLET_PAY_BUTTON=on`, the wallet button shows the input a payment is for while that payment is out or can be tried again, offers "Start over" when nothing was charged, shows the signed receipt with how to check it, and reminds you to copy the answer before you leave.
- A run paid from credits on the balance page or a tool page is charged once at most for a day, also after a restart. When its answer is no longer held, pressing again says what the run was charged, runs nothing and takes nothing, and a charge whose answer never went out is recorded for a refund.
- On a server that sets `WALLET_PAY_BUTTON=on`, a server failure is said as one, with its status, and never as a lost connection, and no error page's markup is shown as the answer.

Packages:
- agent402-mcp finds a paid call whose answer was lost whichever server on your computer sent it, so a repeat is not paid again when a new server starts before the old one has stopped, or when two run side by side. Rows past their ten minutes leave `unread.json`.
- Once a repeat has read its answer, agent402-mcp treats the same call as a new purchase, in every server that knew of the payment, and never gives the old answer again. Its wallet payments carry an `Idempotency-Key`, so a paid file is kept for a repeat too, and only this server can read the answer again.
- agent402-mcp counts a paid answer as read only once its reply was handed to your app. When the app cancels the call, closes or breaks off before that, the payment is kept, and the same call gets the answer it paid for.
- When several identical calls at once all lose their answers, every package that pays remembers each one, and each repeat brings one of them back before a new call is bought. On agent402-client, `clearCache()` keeps an answer still owed.
- agent402-model-provider sends the same payment again when the server says its settlement is not confirmed yet.
- When an answer is lost, every package that pays counts the ten minutes for a safe repeat from when the request was sent, and when the server says the call was charged and its answer is not kept, it says so and counts the amount as spent.
- agent402-client 0.15.4 sends the same signed payment again when the same call is repeated after its answer was lost, says when nothing was charged and frees that amount under your caps. Its README names the packages a wallet needs.
- agent402-mcp 0.25.0 returns the signed receipt of a paid `catalog.call`, says when nothing was charged and frees that amount, and sends the same signed payment again when a repeated call's answer was lost.
- On agent402-client 0.15.4, `cache: false` on the client and `clearCache()` buy a fresh answer to the same input, once an answer already paid for and lost has been read.
- agent402-function-calling, agent402-messages-tools, agent402-function-tools and agent402-agent-loop-tools 0.6.4 need agent402-client 0.15.4 or later, for its fix to answers cut off on the way.
- agent402-structured-tools 0.3.3 and agent402-worker-functions 0.2.3 send a new key with every call, so the same call again buys a fresh answer.
- agent402-model-provider 0.9.8 and agent402-actions-plugin 0.6.3: their READMEs say when a repeated wallet call is not paid for again.
- agent402-client 0.15.4, agent402-mcp 0.25.0, agent402-model-provider 0.9.8, agent402-structured-tools 0.5.4 (npm) and 0.3.3 (PyPI), agent402-stream-tools 0.5.4, agent402-runner-tools 0.4.4, agent402-dev-kit-tools 0.4.4 and agent402-worker-functions 0.2.3: an answer cut off while it is read is a lost answer. The same payment is sent once more, and if that fails the error says a payment was sent and until when the same call is safe to repeat. None says nothing was paid once a payment has left.
- agent402-mcp 0.25.0 keeps a payment whose answer was not read in `unread.json` in its config folder (mode 0600), so the same call after a restart is not paid for twice. With a credits key, a repeated call is charged once too.
- On agent402-client 0.15.4, a new `idempotencyKey` buys a fresh answer with the cache on, identical calls made at the same time share one answer, and an answer recovered by a resend counts as spent once and is no longer held.
- agent402-model-provider 0.9.8 breaks the connection when a streamed answer is cut on the way, so it never reads as finished.

### 2026-12-28 (Card first on every tool list, and one call paid on the page)
Site:
- Weather, AI chat, images and video, blockchain data, speech, the tool categories and the search pages, and the search descriptions of the homepage and /tools, say how a call is paid in one shared sentence, with card first while credits are on sale.
- On a phone, the line under a link that stands on its own sits under its words.
- `/paid-mcp-tools` and `/images-and-video` start with the setup for Claude paid by card while credits are on sale, and the wallet setup follows.
- The search description of a company profile no longer stops at the full stop in a name such as "Example Inc.", which left some with the name alone.
- The Base page links a report on where agent payments settle.
- `robots.txt` now says, for every crawler, that search, AI answers and AI training may use the pages we publish. Material from other sources keeps its owners' terms.

Payments:
- On a server that sets `WALLET_PAY_BUTTON=on`, a tool page can take one payment from a browser wallet and show the answer there: USDC on Base, the exact price, shown before you sign. Card stays the first button, and nobody needs a wallet. It is not on tools that can run longer than the site's connection waits, or that take a password.

### 2026-12-28 (Seller ads open to almost every country)
Search:
- On a server that sets `SELLER_ADS=on`, a business in almost every country can place an ad. Before, only one in the United States could. `/sell/ads` and `/api/seller-ads` name the countries that are not open and say why.
- On a server that sets `SELLER_ADS=on`, the order asks for a business tax number only where that country's tax law needs one. A business in the EU or the UK without a VAT number can give its registration number instead. `country` also takes a country's English name.
- On a server that sets `SELLER_ADS=on`, the box on an empty ad place now reads "Advertise to AI agents" and shows how much this site is used: page views, paid calls and paying wallets from outside, and tool searches once a full week is counted. Paid calls and searches leave out the tests we can recognize as ours. Page views may include some of our own visits.
- On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, the checkout for a seller ad can take USDC beside the card when it is opened from the country the business is in. It takes a card only in New York, in the countries the order page names, and where we cannot tell the place.

### 2026-12-28 (Smaller fixes)
Site:
- `/listed` shows each service's badge as a picture beside its name, where before it linked to it. The pictures are read by our server about once a day and served from this site, so your browser contacts none of those services until you follow a link.
- On `/base` and the other chain pages a long seller name ends in an ellipsis, and the label beside it is always readable.
- `/changelog` and its feed say "On this site" for a feature that is on here, where before they named a server setting.
- `/paid-mcp-tools` says at the top which paid calls need a crypto wallet.
- The payment lookup on `/refunds` answers in words on the page, and an empty one says what to enter.
- `/base` and the other chain pages, `/faq` and `/company` name paying by card beside paying from a wallet while credits are sold, and `/faq` answers "Do I need crypto?" with no.
- The chain pages count only the tools a wallet can pay for as taking that chain's stablecoin, without the one sold from prepaid credits only.
- The chain pages, `/pricing`, `/faq` and `/status` say in ordinary words what they said in ours: "canary", "dispatch" and "rail manifest" are gone from them.

Router:
- A seller's 200 that says only that the result is pending, with no job id, link or other content, is not taken as delivered: the buyer gets an error and is not charged by us, and no second seller is paid.
- When an outside seller's route refuses the empty request that opens a purchase, the router asks once more, unpaid, with the example input the seller publishes for that route. Before, a route that checks its input before asking for payment was passed over. The example is never the buyer's input. The price, wallet and network are checked on that seller's answer to the real request, as before.

Index:
- A seller whose old address moved answers with the new address's record. A seller last read on a testnet only is remembered and read again, not forgotten at a restart. The guide to selling an API says that addresses ending in workers.dev may not open from mainland China.
- The free check of a live origin, `POST /api/index/check`, also reads the OpenAPI document when the manifest only lists addresses. It takes the method, the price and the example input from there and asks one route for its 402 with that example, as a registration does. Before, it said that the documents named no route it could ask.
- The answer on `/sell` about the settlement floor is clearer, and says that buyers can pay any listed seller directly.

API:
- `/openapi.json` is now under 1 MB, so directories and agents with a size limit can read it. It holds every route with its price, networks and inputs, and links the docs. Answer schemas, request and answer examples and every MPP offer are at the new `/openapi-full.json`, and `/openapi.json?tool=<slug>` still gives one tool whole.
- `/openapi.json`, the tool page and the MCP connector no longer offer a wallet payment for a tool that is paid from prepaid credits only.

AWS:
- The key set and the OpenAPI document under `/aws` are served while the server is busy.

Payments:
- A paid call on the MCP connector whose payment is in the message body, sent with a location header that cannot be read, is refused with 451 `location_unreadable` before the payment is checked, as on the tool's own address.
- A 409 for a payment that an earlier call already carried no longer says that the call was not charged: the MCP connector says the outcome is not known there and to check the wallet or balance, and the HTTP answer to a copy sent while the first call runs says that the first call decides.
- On a server with a state database and no receipt signing key, a charge to prepaid credits whose answer was lost before the charge was written is recorded as owed. Before, it was taken and not recorded.

Gateway:
- On `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, cheaper hosts are preferred for `deepseek/deepseek-v3.2` and `deepseek/deepseek-v4.1-flash-1214`, which some hosts list far above the others. The price, the limits and the models served do not change, and `:nitro` keeps its own order.
- A model named with `:tee`, which runs on secure hardware, is never answered by another model. If its host is unavailable the call fails with an error that says so, and a prompt too long for the flat price is refused before payment with the metered route to use.

Agents:
- The APIs here are listed at `/.well-known/api-catalog` (RFC 9727), and the skill file `/SKILL.md` at `/.well-known/agent-skills/index.json` with the digest of its bytes.
- `/.well-known/search` says in an `Accept-Query` header that it takes the QUERY method and with which body types.
- `a2a-card-validate` and `a2a-card-fetch` check an A2A Agent Card against spec 1.0 or 0.3, whichever it is written for. Before, a valid 1.0 card was called invalid. The answer names the version in `specVersion`, or null when the card does not tell.
- On a server that sets `HOME_MARKDOWN=on`, the homepage answers in markdown to a client whose `Accept` header prefers it. It is sent only while the CDN is seen to pass such a request uncached. Browsers get the same page as before.
- On a server that sets `A2A_ENDPOINT=on`, an A2A 1.0 client can search the tools and run one at `/a2a`, free where the tool is free and otherwise paid from a credits key or a wallet, with the price first. The agent card at `/.well-known/agent-card.json` is in the 1.0 shape and names that endpoint; without the switch there is no card.
- On a server that sets `A2A_ENDPOINT=on`, the message that paid for a task answers with the finished task when it is sent again, and is not charged again. Any other message on a finished task says to read it with `GetTask` and not to pay for it again.
- On a server that sets `A2A_ENDPOINT=on`, a message paid from a credits key and sent again with the same `messageId`, tool and input reads its first task and is not charged again for as long as that task can be read (30 minutes), in whatever order the input's fields come, whatever `Idempotency-Key` header comes with it, and with nothing left on the balance. The second of two copies sent at once says to send the message again to read the answer.
- On a server that sets `A2A_ENDPOINT=on`, a task that was paid for is kept for its full 30 minutes however many others its address pays for. When an address has as many paid results as are kept for it, a new call is refused before any payment, with the time to wait.
- On a server that sets `A2A_ENDPOINT=on`, a wallet call to a tool that keeps no answer for a resend, such as the memory tools, says where its answer is read. A wallet call whose tool fails with nothing charged says so, and a paid answer read again no longer names an old balance.
- On a server that sets `A2A_ENDPOINT=on`, a priced call that leaves out a required field gets the input schema and an example, not a price. A refused payment names the amount expected, a failed wallet call says it was not charged, and an unknown tool name is answered with the close ones.
- On a server that sets `A2A_ENDPOINT=on`, a failed call paid from a credits key says whether it was charged. A charged answer the endpoint cannot read is recorded as owed, and a finished task the database refused is written again until it is kept. Until then the charge is on the refund ledger, so a server that stops first still owes it.

## v2.29.16 - 2026-12-27

### 2026-12-27 (An empty ad spot says it is for sale)
Search:
- On a server that sets `SELLER_ADS=on`, the homepage, the seller index, the tool directory and the chain pages show an "Advertise here" box where an ad would go, while the page shows no ad and one can be bought. `sponsored=off` leaves the box out too.
- On a server that sets `SELLER_ADS=on`, while an ad runs those pages are not kept by shared caches, so a stored copy without the ad is not served in its place.

## v2.29.15 - 2026-12-26

### 2026-12-26 (Paying by card made simpler, and a tollbooth ready for real use)
Payments:
- The first call from a Tempo wallet that has not paid here before is taken before the tool runs, on routes that can take payment first. If that call fails, send the same payment again to retry it free, or it is owed and refunded after review. From its first paid call on, the wallet pays after the work as before.
- A request with input the tool can only refuse is answered 400 with an example before the 402, so nobody pays to learn of a typo. An empty request still reads the price.
- A 402 for a tool that takes proof-of-work names its free trial address while the caller has a trial left.
- Asking for a credits refund sends one email with the amount and whether it is done, on its way or waiting for a person.
- The low-balance email comes when a balance drops below a quarter of what was last added, never above $2.00 or below $0.50, and shows the exact balance.
- A credits page that asks you to slow down says how long to wait, and a new key has a Copy key button.
- Tool pages say first that a card pays, where a credits key pays for the tool.

MCP:
- A paid tool call on the hosted connector is not counted toward a request limit. Unpaid requests and refused payments still are.
- The tools your app lists open with when to use them, and a refusal for payment says plainly that nothing was charged and how to pay.
- `payment.info` counts the tools a credits key pays for apart from the few that only a wallet pays for.

Search:
- `/api/find` and the connector's search find the right tool from everyday wording for more tasks, and pick the page reader for a request to turn a page into text.

API:
- A tool error other than a 402 carries `error` and `errorCode`, with `hint` and `charged` where they apply. No existing field was renamed or removed.
- hash and hmac also read `algorithm` and `alg`. Nine tools that take a mode or an order refuse an unknown value with the list of valid ones, where they used a default without saying so.
- Tools of one family take each other's main field name: csv-lint takes `csv`, the other CSV tools take `text`, and dns takes `domain`.
- A GET of a free address that takes only POST answers 405 with the method to use. A paid address answers 402 with its price.

Tools:
- wallet-pnl reads the whole window it accepts. A window longer than the chain's maximum is refused before payment and the answer names that maximum.
- sql-guard blocks more statements that hide a write or read a system table by its plain name, and warns about a `search_path` it cannot vouch for.
- Kalshi market data is read from Kalshi's new read address, with the older one as a fallback.
- The loan and interest tools say how they read a rate above 1: `annualRate` 6.5 is 650%, and 0.065 is 6.5%.
- The DNS tools return no record for a name that leads into a private zone.
- x402-audit fails payment terms a stock x402 client refuses, such as a misspelled scheme, and says why. seller-payability names the same faults.
- The date tools say when a numeric date such as 03/04/2026 has two readings, which one was used and how to be exact.

Gateway:
- Four model ids that their provider is retiring keep working until their last day, then are served by a named successor, and the answer says so: `google/gemini-3.1-flash-lite-preview` (2026-12-28), `mistralai/codestral-2508` (2026-12-31), `anthropic/claude-opus-4.1` (2027-01-08) and `qwen/qwen3.8-2.4t-a95b` (2027-01-19).
- Three models left flat-price tiers that their own price is above: `google/gemini-3.5-flash-lite` left nano, `qwen/qwen3.8-max-prime` left base, and `qwen/qwen-2.5-coder-32b-instruct` left auto and grounded. A call that names one on such a tier is told which route serves it.

Router:
- Listings whose name or category says they sell licensed market data (stock, equity, ETF and option prices, and live currency quotes) stay in the marketplace for a direct purchase. Route-and-execute does not buy those unless we have cleared the source.
- A directory of professionals who advertise under their own names, such as attorneys or plumbers, with their office phones is delivered in more layouts.

Index:
- Each seller has a status page at `/marketplace/seller/<host>` that says in plain words how the listing reads, why, and what to do next. `/sell/status-words` explains every status word.
- A failed registration names the address we read, the status and the content type we received, and leaves no public row.
- Sellers can paste a manifest, an OpenAPI document or a 402 answer into the free check on `/sell` before they register. It also names what would stop a buyer from paying, such as a price in dollars where the token's smallest unit belongs, an unknown network or a missing wallet address. A pasted document is only read, never fetched or listed. Leave the box empty, or call `POST /api/index/check`, and the check reads your live site instead, without paying or listing it.
- A listing we have not been able to re-read is marked stale, then removed if it stays unread.
- A route is shown as callable now only after it has answered us with a 402.

Site:
- The tool directory has filters for network and price, a sort by price, page links, and a label that says who you pay.
- The home page shows how one paid call works, step by step.
- The section tabs wrap onto new lines on screens wider than a phone, so no tab is out of view there. On a phone they scroll sideways.
- `/listed` shows where this service is listed elsewhere.
- The refunds page opens with the rules for prepaid credits, in the words of the terms.
- The terms say that listed sellers are independent of us, and that a refund after a fraud warning follows our review except in the few cases the terms name.

Operations:
- A self-hosted server shows its own operator's name and contacts, and its own site name and a plain mark where `OPERATOR_SITE_NAME` is set. Our changelog, blog and transparency pages link to this site instead.
- A self-hosted server names its operator in its emails, checkout, agent card and manifest, lists only the networks it accepts, and stops at start with a clear message for a bad port or address. A private key pasted where a wallet address belongs is refused and never printed. `scripts/check-own-copy.js` looks through your running copy for text that still describes this site.
- `OPERATOR_REFUND_URL` names a self-hosted server's own refund page.

Index:
- Registration reads an address typed without `https://` as https.

Operations:
- The settings tables are generated from the code, and the server names at start any tool it cannot run and why.

Reliability:
- A decision service that is still loading answers 503 with how long to wait.
- Limits, spent proof-of-work puzzles and removed answers are shared across every server more strictly.

Packages:
- agent402-mcp 0.24.0 adds `npx agent402-mcp login`, which signs you in by email and stores a new credits key for the balance you bought by card. The key you had for that balance stops working. With an empty wallet the free tools keep working. `pay.fetch` pays a Tempo price in more of Tempo's dollar tokens.
- agent402-client 0.15.3 gives every error a code, a status, a reason and the answer's body, and `callWithReceipt()` returns the signed receipt of a call with a way to check it.
- The framework adapters take a prepaid credits key and throw the client's error classes. The JavaScript and Python adapters can return the signed receipt.
- agent402-tollbooth 0.15.0 leaves search engines, link previews, monitors and common free paths alone, runs on a plain Node server, takes settings per kind of agent, and gains `--help` for every setting, a dashboard sign-in and a stats file. Its Worker template keeps its counts, and a setup problem lets visitors through rather than failing them. A payment service that hangs no longer holds up the site, a payment whose outcome is not known is never called uncharged, and assistants fetching a page for a person are free by default (`TOLLBOOTH_PRESET=all` charges them; an owner who has not chosen is told at start). The WordPress plugin now checks proof-of-work itself.

Operations:
- Every sample, install line and generated setup file names the operator's own address, a server says which settings credits and sign-in still need, and `OPERATOR_TOOLS_DIR` adds an operator's own tools from a local folder. `npx agent402-mcp init` keeps `AGENT402_URL`.

Packages:
- With a credits key, agent402-mcp runs the pure-CPU tools free through proof-of-work and uses no credits; `AGENT402_PREFER_POW=off` debits them as before.
- The client and every adapter read `AGENT402_CREDITS_KEY`, `AGENT402_MAX_PER_CALL` and `AGENT402_MAX_USD_PER_DAY`, take a key pasted with quotes or `Bearer`, and can check a key's balance. Failed calls in the Python adapters raise Agent402 error classes.
- The agent402-tollbooth proxy passes a site through unchanged: every cookie, uploads of any size, compression, ranges and WebSockets, with the visitor's address and https stated to the site behind it. The dashboard lists each settled payment and counts only those as paid; the record holds the newest 500 for at most 90 days, and `TOLLBOOTH_PAYMENT_LOG=0` turns it off.
- agent402-model-provider 0.9.7 installs what a wallet needs by itself, checks a credits key before it stores it, and lists chat models only.
- `payment.info` in agent402-mcp states the credits balance and says when the service does not know the key.
- The Claude Code plugin includes the server that can pay, beside the free connector.
- Every package reads the service address from `AGENT402_URL`, then `AGENT402_BASE_URL`, then `AGENT402_UPSTREAM`, and warns when two of them differ. The actions plugin and the model provider read their own name first before.
- A key from the environment or stored on the computer is used only at the default address or one the environment names. For another address passed in code, with `--upstream` or in the plugin config, pass the key there too, or set `AGENT402_URL`; a warning says so.
- In the tool-list adapters, a paid tool you name in `slugs` stays in the list when a credits key or a wallet is set. A tool that takes a wallet only is named in a warning.
- `agent402-model-provider doctor` exits with an error for a key that does not work, and names an address that does not answer.

### 2026-12-26 (Tempo: two tokens by default)
Payments:
- On a server that offers Tempo, an unset `TEMPO_CURRENCY` now means `TEMPO_CURRENCY=usdc,ousd`, so its 402s offer USDC.e and OUSD. Set `TEMPO_CURRENCY=pathusd` to offer pathUSD alone, as before.

### 2026-12-26 (Prepaid credits by card come first)
Credits:
- The guides, tool pages, package READMEs and payment messages show paying by card with a prepaid credits key before paying from a wallet.
- A credits key pays a tool called with either GET or POST. A failed call says `charged: false`, and `X-Credits-Balance` states the balance after that call.
- `/api/pricing` marks each tool a credits key pays with `creditsPay`.
- A returning buyer adds to the balance they already have unless they ask for a new key.
- The sign-in, email and purchase pages use plainer words and say who can buy and how.
- After a card fraud warning the key is paused and the unspent balance is listed for a person to approve, unless the card network has already stopped the case itself.

### 2026-12-26 (BNB Chain on every route that takes more than one chain)
Payments:
- On a server that sets `BNB_RAIL=on`, the 402 of every route that takes more than one chain offers BNB Chain. A 402 holds at most 16 payment options; one over that leaves out the Base payment channel first, then the batched option on Arc. Base's and Arc's exact options stay.

### 2026-12-26 (Contractor report covers organizations only)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, the contractor report covers organizations only. A search that reads as a person is refused before any charge, and figures cover one registered entity and those its profile links to it.

### 2026-12-26 (How many search and buy here, for sellers who advertise)
Search:
- On a server that sets `SELLER_ADS=on`, `/sell/ads` and `GET /api/seller-ads` say how many tool searches, paid calls from outside buyers and different paying wallets the site had over the last 30 full days. The searches are shown from 7 full days of counting. Each figure names its days, what it leaves out and when it was read. One we cannot read is left out.
- On a server that sets `SELLER_ADS=on`, a new guide at `/guides/advertise-your-x402-api` says who can buy an ad, how to pass each check, how to write words that match searches, and how an agent orders one.

### 2026-12-26 (A free first week for invited sellers)
Search:
- On a server that sets `SELLER_ADS=on` and `SELLER_ADS_FREE_WEEKS=on`, a seller with an invitation code from us can run one ad free for 7 days. The same checks apply, and the ad says that we gave the place free.

### 2026-12-26 (Seller ads say more of what they got)
Search:
- On a server that sets `SELLER_ADS=on`, an ad's private page gives its open rate, where it was shown and opened (search page, homepage, marketplace pages, API, MCP connector), and whether browsers, known robots or other programs opened it.
- On a server that sets `SELLER_ADS=on`, a seller gets one report by email when its ad has run its full time. It has the ad's counts and, where our public readings cover the address, the payments that address received from anyone in those days and in the 7 days before.
- On a server that sets `SELLER_ADS=on`, the homepage, the seller index, the tool directory and the chain pages can each show one labeled seller ad, in its own box apart from the listings. It changes no listing, order or ranking, and `sponsored=off` leaves it out. The page about ads lists every ad running now.
- On a server that sets `SELLER_ADS=on`, an ad's text can speak to its reader ("your invoice"). Before paying, a seller sees which of its words may be a problem, why, and plainer words where there are some.
- On a server that sets `SELLER_ADS=on`, an order for a seller ad shows the ad as it will look before it is paid for, and its words can be changed on its private page until then. A newer order, or going back from the card page, frees the place at once.
- On a server that sets `SELLER_ADS=on`, a seller can give a page for people with its ad. A browser that opens the ad goes there, and a program goes to the paid address.
- On a server that sets `SELLER_ADS=on`, a chain's page shows an ad only when the ad's address takes payment on that chain.
- On a server that sets `SELLER_ADS=on`, the link of an ad that has ended opens a page that says so, and the ad's private page offers another order. The private page names its times in UTC, and the email about a declined ad links it.
- On a server that sets `SELLER_ADS=on`, an ad's words never stop its order. Words that name a rival, promise a return or offer cash for bitcoin are pointed out to the seller and to the person who reads every ad and decides. New words for a running ad are shown once a person has read them.
- On a server that sets `SELLER_ADS=on`, an ad is screened again when it is paid for and before it starts, and an order changed during its checks has to pass them again. One address adds at most a few opens an hour.
- On a server that sets `SELLER_ADS=on`, when our word check knows words of a kind of service our terms refuse, or of a comparison with others, the seller is told which before it pays. A person reads every ad and may decline it. A declined seller is told the reason, the words at fault and the day the refund is sent by.

## v2.29.14 - 2026-12-25

### 2026-12-25 (Clearer prices and addresses for sellers that moved)
Index:
- A site that has moved and now lists nothing at its old address folds into its new address, where the old address could stay listed beside the new one.
- A search for a seller by name, site or payment address that matches its old site names the site it moved to (`currentHome`).
- Every seller the index has checked gets a reputation record; a seller just added gets one at the next pass. When a re-check you asked for was not made, the record says so (`not_read`) and you can ask again.

API:
- The price range that seller-trust and seller-dossier give (`priceRangeUsd`) covers the lowest and highest price a seller's OpenAPI declares, and says so when that differs from its latest quotes.
- `/acp/manifest` and `/openapi.json` give the proof-of-work challenge address with the tool's `slug` in it.

Router:
- Route-and-execute withholds fewer good answers that hold job adverts or product codes when it checks for personal data.

Reliability:
- After a restart of the store our servers share, they reconnect to it on their own.

MCP:
- The setup pages say what to do if your app refuses a dot in a tool name: use `https://agent402.tools/mcp?tool_names=underscore`, which lists the same tools with underscores.

Site:
- The terms say how to have a service removed from the index: an email from an address at the listed domain, or a note on the site if no address there can write to us. A `robots.txt` rule limits later reads and does not remove a listing.

Packages:
- agent402-mcp 0.23.10 names the underscore address in its README.
- agent402-tollbooth 0.14.7 closes the connection when your site's answer ends early after part of it was sent, so a client never takes a partial answer for a whole one. Its README has a dry run that asks your own test client to pay.

### 2026-12-25 (Region block: default countries)
Payments:
- Requests from Syria are no longer refused by default (`SANCTIONS_GEO_BLOCK`, on by default). A server that adds a country with `SANCTIONS_GEO_COUNTRIES` still refuses it, and its terms name that country.

### 2026-12-25 (Refunds of credits paid in USDC)
Credits:
- On a server that sets `CREDITS_CRYPTO=on`, a purchase or top-up paid in USDC is refunded in USDC to the wallet that paid, once a person here approves the refund. Card refunds work as before.
- On a server that sets `CREDITS_CRYPTO=on`, USDC is left out of a checkout opened from New York and of a top-up for a balance billed there. The card stays available.

### 2026-12-25 (Credits topped up from a wallet)
Credits:
- On a server that sets `CREDITS_MPP_PURCHASE=on`, software that holds a business credits key can top it up with a fixed pack paid in stablecoins on Tempo, at `POST /api/credits/purchases`. A top-up paid from a wallet is final and is not refunded on request.

### 2026-12-25 (Seller ads are read before they start)
Search:
- On a server that sets `SELLER_ADS=on`, we read each paid ad before it starts, normally within one business day, and its 7 days count from the moment it starts.
- On a server that sets `SELLER_ADS=on`, an ad we decline or do not read within 3 days is refunded in full. We send that refund within 2 business days; the advertising terms name the exceptions.

### 2026-12-25 (Seller ads paid in USDC)
Search:
- On a server that sets `SELLER_ADS=on` and `SELLER_ADS_USDC=on`, the checkout for a seller ad can also take USDC when a business based in the United States opens it from a US state other than New York. A refund goes back in USDC to the wallet that paid, once we approve it.

## v2.29.13 - 2026-12-22

### 2026-12-22 (Moved sellers fold into one listing, and price ranges shown)
Index:
- A seller that moves to a new address with a permanent redirect is listed once, at the new address: its routes fold together by address even when the tool names changed, and, once the new address lists all of its routes, the old one leaves search, routing and the tool directory. A recorded move is kept while the old site is only unreachable, and ends when its marker is taken down.
- A route quoted per request whose OpenAPI declares a dollar range (`x-payment-info` with a minimum and a maximum) carries it as `declaredPriceRangeUsd`, and the tool directory says it is quoted per request, with the highest price. A route listed at one price carries the range too when its seller declares one, and the directory shows the highest price.
- A re-check a seller asks for no longer waits longer because its documents had not changed.

API:
- `/api/x402/seller-trust` counts distinct payers in `routerGate` and says whether they meet the router's minimum (`meetsPayerThreshold`).
- `/api/pow/challenge` without a `slug` answers 400 with what to add, and `/api/pow`, the manifest and `/api/pricing` carry a template and an example of the challenge address.
- `sql-guard` warns on a `pg_` table or function in your own schema that it does not know, since PostgreSQL extensions use that prefix. If it is your own object, send `allow: ["unknown-pg-name"]` and the statement can pass.

Search:
- While the seller index is catching up, for example after a restart, `/api/find` and `/api/route` answer from the sellers read so far and say so (`indexing: true`), where some searches were answered busy.

Payments:
- When a wallet's runs keep ending because the x402 payment behind them expired first, its next payment can be settled before the run, so a slow run can finish. The same applies when a wallet that has not paid here before starts several runs at once on payments that expire within four minutes, as Solana payments do. If the run then fails, the payment is owed back, as for any payment settled first. An `upto` or Circle batched payment cannot settle first, so a short-lived one from that wallet is answered with the ask for an exact payment, with nothing charged.

Packages:
- agent402-mcp 0.23.9 ships the site's current listing-text rules.

### 2026-12-22 (Ads for sellers)
Search:
- On a server that sets `SELLER_ADS=on`, a seller based in the United States can place one labeled ad for its own paid service in tool search: $10 for 7 days, by card, at `/sell/ads`. The ad sits apart from the results and changes no result, ranking or router choice. Add `sponsored=off` to a search for an answer without ads. The terms are at `/advertising-terms`.

## v2.29.12 - 2026-12-21

### 2026-12-21 (Seller prices and routes read once and right)
Index:
- A whole-number price of 1,000 or more is read as USDC base units in two more shapes: a price object that names USDC as its `asset` with a `network`, and a plain `price` under a manifest whose top-level payment options name USDC by address. For example, `"amount": 5000` is $0.005, not $5,000.
- A route that a seller's manifest and OpenAPI name with different placeholders (`/v2/accounts/{id}` and `/v2/accounts/{account-id}`) is listed once, under the OpenAPI's name, when both give it the same method and no different price.
- A listed seller we hold no paywall reading for is normally checked within a day, not only when the slower rotation reaches it. The seller pages say a site is read less often while its documents stay unchanged, and its paid routes separately.

API:
- `/api/pricing` marks a route whose only x402 scheme is `upto` with `x402Schemes: ["upto"]` (`policy-finder` and `room-types-batch`), so an agent learns it before paying.

## v2.29.11 - 2026-12-21

### 2026-12-21 (Search for several checks at once, and easier version changes)
Search:
- A search that asks for several website checks, one of which no tool here does yet (an accessibility or WCAG check), is answered for the rest: the matching tools are no longer marked weak, and the answer names the missing part in `notOffered` with how to ask for it. An accessibility check asked for alone is a capability gap on search, routing and route-and-execute alike: no match unless a listing is named for it, with a `notOffered` note on search.
- "contrast" is no longer read as a typo for "contract", so a color-contrast search no longer lists smart-contract tools.
- A short search about a website or SEO that names no chain, payment or API word lists the blockchain, wallet, payment and API-spec tools after every other match.
- "website audit" beside an SEO, launch or speed word ranks the SEO, launch or page-speed tools first instead of the domain security audit.
- `catalog.search` and `catalog.find` descriptions end on a whole sentence or a whole word, never mid-word or on an abbreviation; launch-check lists its checks, and a skill pack its steps, in `covers`. `/api/find` keeps the full description.

Install:
- The install hints and the install guides say what to do after changing the pinned version: run `npx -y agent402-mcp@<version> --version` once before restarting the app, or install it globally, so the first start is not a download that can outlast the app's start-up limit.

Payments:
- An x402 payment whose signed `validBefore` or Permit2 deadline is written with leading zeros is held to the same payment-life check and run window as the plain number.

Site:
- The five-alert limit on free email alerts counts one inbox however its address is spelled (a `+tag`, Gmail's dots), as the other per-address limits do.

### 2026-12-21 (Masking in form inboxes; on a server that sets `FORM_INBOX=on`)
Tools:
- Form inboxes (on a server that sets `FORM_INBOX=on`) mask more split spellings before a post is stored: a card number over whole lines of one message under a card label (such as "Card number:"), spaces, dots, commas and dashes between its groups included, and a recovery phrase split or padded two ways at once (halves with filler words, a labeled second half in another field, thirds with a word between), as each already was when written one of those ways alone.

## v2.29.10 - 2026-12-21

### 2026-12-21 (Fewer pauses after a crawl)
Reliability:
- After a crawl changes many seller listings, the seller list that search, routing and the chain pages read is rebuilt in short steps while the previous list serves, so the server no longer pauses for a second or more to rebuild it inside one request.

## v2.29.9 - 2026-12-20

### 2026-12-20 (Seller listings, refusals and the demand board)
Index:
- A route that a seller's documents spell in two ways at one price, or that an outside registry also lists, is one row, unless the registry records several offers on it.
- When a registry and the seller disagree on a price, the listing shows the seller's price (the one its live 402 asked, where that was read) and marks the conflict.
- A route priced in the seller's manifest is no longer listed as free because its OpenAPI document gives no price.
- When the x402 self-serve listing is full, a newly registered origin waits in line, and is read automatically when a slot frees up and listed if it verifies; registering again reports its place in line.

Payments:
- A refused payment carries the facilitator's own reason where it gives one, and a refused Permit2 payment says what to fix: the approval, balance, nonce, deadline, spender or amount.
- A new refusal reason, `transfer-reverted`: the transfer failed when it was simulated.

Tools:
- `demand-radar` rows carry `notDemand` for placeholder text and one-word searches, which stay listed and never qualify; a search is not recorded as unmet when outside sellers could not be checked.

### 2026-12-20 (Scheduled checks)
Listings:
- Our entries on x402scan and MPPScan are refreshed after a deploy when the catalog changed.

Checks:
- Outside copies and package releases that only lag wait 7 days before a check opens an issue; a lower price shown elsewhere, a published security advisory on a payment package we pin, and a check that cannot be read do not wait the 7 days.
- The model cost check compares prices at every hour of the day, and a short gas price rise no longer marks a fee wallet low.

Operators:
- On agent402.tools, we get one early mail when a wallet of ours is running low.
- `unpaidBatches` on `/api/gateway-status` reads `burst` while the unpaid batches of the last 24 hours are at their budget. No request is refused for it.

### 2026-12-20 (Credits and start pages)
Site:
- On a server that sets `CREDITS_SALES=on` and `MCP_OAUTH=on`, /credits puts the steps for Claude and the packs first, with the terms of a purchase directly under them; the page after paying shows how to connect Claude above the key, and "Copied" only once the browser has copied it.
- /start asks which app you use and opens its steps.
- On a server that sets `CREDITS_SALES=on` and `MCP_OAUTH=on`, the purchase email says that Claude needs no key.

### 2026-12-20 (SQL check)
Tools:
- `sql-guard` no longer passes a write whose range runs from midnight to the last minute of a day, since a column that keeps only a time reads that as every row: it answers a warning that says how to write the range.

### 2026-12-20 (Batch payments)
Payments:
- On a server that sets `BATCH_JOBS=on` and does not set `GATEWAY_SETTLE_FIRST=off`, a batch whose payment allows it is charged after its first inputs, once the rest clearly fits in its time or just before the payment expires, when its wallet holds two calls that did not settle, or its buyer had an unpaid batch cut short by the server's own limits in the last 30 minutes, or its wallet has not paid the server before while unpaid batches have reached the server's budget for them. If that batch then fails, the same request sent again with the same payment runs it free, or the charge is owed back.

Reliability:
- On a server that sets `BATCH_JOBS=on`, batches of several inputs to a tool whose queries are sent at a set pace take turns, and one found not to fit in its time is refused early.

## v2.29.8 - 2026-12-19

### 2026-12-19 (Batch calls)
Tools:
- On a server that sets `BATCH_JOBS=on`, the sample request `/api/pricing` gives for the batch tool (`fromInput`) names a tool that runs in a batch.

Reliability:
- On a server that sets `BATCH_JOBS=on`, a batch of several inputs is refused before any input runs, uncharged, when its payment has too little time left to run and settle them.
- On a server that sets `BATCH_JOBS=on`, a batch that runs out of time says so and asks for fewer inputs.
- On a server that sets `BATCH_JOBS=on`, a batch starts no further input once its answers pass the size one batch answer holds.

## v2.29.7 - 2026-12-19

### 2026-12-19 (Claude connector page: by-use prices; on a server with `METERED_MEDIA=on` and `GATEWAY_METERED_BILLING=on`)
MCP:
- The Claude connector's page shows the same price as the connector for a tool charged by use.

### 2026-12-19 (Page reads, PDF headings and connector search)
Tools:
- Page reads leave out a heading whose wrapper the page hides (hidden, aria-hidden, or an inline display:none or visibility:hidden), as they did before v2.29.6.
- PDF to markdown keeps numbered steps such as "1. Enter your name" as text, keeps titles such as "2024 Annual Report" as headings, and its word count covers the markdown returned.
- Recent earthquakes reads a month of quakes below magnitude 2.5, which the size limit refused, and its answer carries the shared partial-list fields.
- The weather anomaly, forecast stability and seasonal outlook answers name their precipitation unit.

MCP:
- The Claude connector's tools.search matches the end of a longer word in a tool's name (quakes) and plain words for a forecast (rain, snow).

Reliability:
- A browser job that runs out of time after its worker woke names a retry time.

Router:
- Route-and-execute recognizes more ways a phone number is written when it checks a seller's answer for lists of people's contact details.
- Route-and-execute also recognizes lists of people's names, jobs and contact details set apart only by spaces.
- When no other seller is eligible, route-and-execute tells a buyer that a matching seller is paused for them because an answer from it was withheld for appearing to hold personal data.
- A decide/execute run no longer charges for a step whose answer was withheld.
- Route-and-execute passes over an outside seller for up to 24 hours once the payments counted against it for calls that delivered nothing reach a limit, which rises as it delivers.
- Route-and-execute checks a call for the body fields an outside seller's published request contract requires before it pays that seller.

Privacy:
- The terms and the privacy policy describe answers withheld for appearing to hold personal data: when the buyer is not charged or is repaid, the pause of up to 30 days on that seller, and the record kept for it.

## v2.29.6 - 2026-12-18

### 2026-12-18 (Claude connector: by-use prices; on a server with `METERED_MEDIA=on` and `GATEWAY_METERED_BILLING=on`)
MCP:
- The Claude connector lists audio.transcribe as "up to" its price, since credits are charged by the recording's length.

### 2026-12-18 (Claude connector listings and tool answers)
MCP:
- The Claude connector lists each tool's price ahead of its source credits, so no listing loses it.
- The Claude connector's tools.search no longer matches a tool on filler words: a request no tool serves now gets no matches and the list of tools.
- browser.render says that a page read without the browser (rendered: false) costs the same.

Tools:
- Air quality reads in the place's local time and names its timezone; current, hourly, daily and historical weather, and the weather risk brief, name their precipitation unit.
- US weather alerts add the event's end time beside the alert message's expiry.
- Recent earthquakes take a numeric minimum magnitude and a limit up to 100, and say when more quakes exist than were returned.
- SEC full-text search can order its best hits newest first, and 8-K hits list their item numbers.
- Treasury yield history can return one maturity, such as 10Y.
- PDF to markdown no longer turns page markers, or a number followed by a lower-case word ("1040 on line 1"), into headings.
- Page reads keep section headings and drop edit links, reference lists and navigation boxes, so word counts reflect the article.
- Upcoming holidays name December 26 in Canada Boxing Day.

Reliability:
- A paid browser call that reaches a worker still starting up waits for it instead of failing on the first refused connection.

## v2.29.5 - 2026-12-18

### 2026-12-18 (Guides for buyer questions)
Site:
- Four new guides answer common buyer questions: SEC filings, crypto prices and web scraping per call for an AI agent, and adding paid tools to an MCP client. Each has a copy-paste example and an FAQ.
- `/credits` says plainly that it is pay-per-call for AI agents by credit card, with no crypto needed.
- Pages state the catalog size as "500+".

MCP:
- The Claude connector's page has a troubleshooting section, opening its address in a browser goes to that page, and tools that spend credits are marked as spending, so Claude asks before running them.

Payments:
- The MPP Lightning offer names the invoice's payee as its recipient.

## v2.29.4 - 2026-12-18

### 2026-12-18 (Model provider on ClawHub)
Packages:
- agent402-model-provider 0.9.6: its README names the ClawHub install by the
  publisher-scoped package name, with the `clawhub:` prefix.
  `npm:agent402-model-provider` installs from npm on every host, as before.

### 2026-12-18 (Private request headers)
API:
- A request carrying one of Agent402's own private request headers answers again instead of a 500: the header is taken off the request without breaking a later read of its headers.

Index:
- A removed seller stays out of the MPP index too, and an origin written with a trailing dot counts as the same seller.

## v2.29.3 - 2026-12-18

### 2026-12-18 (Research tool prices)
Tools:
- `demand-radar` and `bestsellers` cost $0.05 a call, up from $0.005.

## v2.29.2 - 2026-12-17

### 2026-12-17 (Dotted names and model tags)
Listings:
- A wallet name written with "_dot_" or a character drawn as a dot (a
  middle dot, a one-dot leader, a bullet) is shown as [address], as
  "seller DOT eth" already was; pairs and lists of tickers or networks
  (USDC·ETH, Base•Solana) stay as written.
Packages:
- agent402-mcp 0.23.8 shows a wallet name written with "_dot_" or a
  character drawn as a dot as [address].
Gateway:
- A ":online" or ":batch" model tag written with hidden characters,
  full-width letters, percent escapes, or after a comma or space is
  refused with the same 400 as ":online" or ":batch", never charged.

## v2.29.1 - 2026-12-17

### 2026-12-17 (Seller addresses)
Listings:
- A payment address written in a seller's own words, with or without its
  prefix, is shown as [address]; a hash named as one (commit, SHA,
  transaction) stays as written.
Packages:
- agent402-mcp 0.23.7 shows a payment address written in a seller's own
  words as [address].
Gateway:
- A model variant the upstream lists as its own model (":tee") is served
  only once it has its own price; until then the chat routes refuse it
  with a 400, never charged.

## v2.29.0 - 2026-12-17

### 2026-12-17 (Focused pages and steadier payments)
Site:
- AI chat, images and video, and blockchain data each have one page with
  live prices, a first call to copy and their own OpenAPI document.
- The home page description leads with AI chat, images, video and blockchain
  data.
- Text on the how-to-pay, speech and integrations pages uses the full page
  width, code on a phone starts below its Copy button, and the Docs menu
  lists one x402 and MPP explainer.
- /privacy states what the operator record keeps and that a count of unpaid
  price quotes marks uptime and trust checkers.
Payments:
- A retry of a payment already taken is not refused or cut short because its
  authorization has aged.
- A Solana call settled before its run is no longer ended by the blockhash
  window.
- Extract, meta, render, screenshot, pdf and memory check a short-lived
  payment before the run.
- Copies of a wallet's old payments no longer count against that wallet, and
  a payment that is live, unused and covered by the wallet's balance goes on
  whatever was refused before it.
- A Tempo account whose runs keep outliving their payments pays before the
  run, so slow calls finish; if that run fails, the same payment sent again runs
  it free, or the amount is recorded as a refund owed.
- A wallet topped up right after paying is no longer refused on an old
  balance.
- A payment already taken gets its kept answer, and a wallet that just
  settled does not queue behind its own calls.
- A Solana run ends inside what its blockhash has left, read from the chain.
Gateway:
- A stream ended by the server's size or time limit is billed on what it
  produced, pictures and hidden reasoning included, never above the quote.
- Judgment routes answer with Jev 1.16.0; name `jev-1.14.0` to keep the
  earlier version.
- New: `POST /v1/videos/clip-lite` makes a silent 4-second 480p clip from
  text for $0.12. Model-backed, one model, no failover.
- A prompt that spells a tokenizer control token, such as `<|endoftext|>`,
  is quoted and answered as ordinary text.

### 2026-12-17 (Tools, jobs and forms)
Listings:
- Seller text that asks for a top place or gives the reader a role is left
  out of the index.
- Listings for video, image, chat, scraping, transcription, wallet balance
  and stablecoin peg tools open with what the tool does.
- Tool search matches what you mean as well as the words you use, and gives
  the same ranking on every search surface. When no tool does a task, search
  says so and marks any tool it still lists as a weak match.
- A free method is no longer listed at another method's price.
- Payment addresses inside sellers' own words are shown as [address]; a
  listing's payment fields are unchanged.
- The Solana board keeps up with very busy sellers.
API:
- Memory recall over a full namespace uses less server time; results are
  unchanged.
- `linkedin-article` results with large images are kept when run as a job.
- Closing a result download early no longer slows other callers on the same
  network.
- More tools check the form of their input before payment.
- Memory note metadata is limited to 8 KB.
Tools:
- Out-of-range dates and amounts, and unreadable text, answer 400 with the
  reason.
- `images-to-pdf` and PDF text extraction use less memory on large or
  malformed images, and several PDF merges sent at once no longer block each
  other.
- `sql-guard` warns on a range that ends in a rounded clock (`LOCALTIME(0)`)
  or starts at empty text, and on functions of extensions that send, queue
  or delete (`net`, `pgmq`, `drop_chunks`). It blocks monitoring extensions'
  views in any schema, SQL sent to other nodes, and settings that name
  server directories. A long interval text no longer delays an answer.
- `onchain-sql` refuses, before sending and uncharged, a file, URL or remote
  table function it recognizes anywhere in a query, and tables it does not
  hold in more positions.
- `perp-signal` costs $0.006, less than its five reads apart, and its 402
  shows a sample answer. The raw perpetuals tools name it as the next call
  in `next`, on answers and 402s.
- `trip-planner` forecasts every stop and measures every leg, up to 6 stops.
  `loan-comparison` works out both offers and discounts at 5% a year.
- `wallet-balance` names Polygon's native coin POL.
- `policy-finder` no longer reads the time a refund takes to handle as the
  time a buyer has to ask for one, and a no-refund rule with an exception
  carries it in `exceptions`, beside the value.
- More answers that carry outside text are marked `untrustedContent: true`.
- A run ends inside its payment's window, so a slow upstream is a 504, not a
  failed payment.
Credits:
- Ready examples after buying credits and on a new balance's page: pick a
  task, change the input, and run it from the balance at the price on the
  button.
- The starter balance counts more spellings of one inbox as one.
Packages:
- agent402-mcp 0.23.6 leaves out more seller text that asks for a top place,
  gives the reader a role or asks for a payment, and moves to mppx 0.23.5.
- agent402-tollbooth 0.14.6 treats a `trust proxy` function that trusts by
  position like a hop count.

### 2026-12-17 (Masking in form inboxes; on a server that sets `FORM_INBOX=on`)
Tools:
- Form inboxes mask a card, SSN, key or recovery phrase split across fields
  or broken inside one, with words beside the parts, and webhook deliveries
  are shared between owners.

## v2.28.6 - 2026-12-17

### 2026-12-17 (Fewer pauses, one page width)
Operations:
- Memory held outside the JavaScript heap (fetched bodies, typed arrays)
  counts toward the heap's growth limit instead of starting a full collection
  each 64 MB, so background reads cause fewer pauses. `GC_EXTERNAL_LIMIT=off`
  keeps the engine's default.
Site:
- The memory, contribute, quickstart, accessibility, how-to-pay, speech,
  learn, workflows, transparency and integration pages use the same column
  width as the rest of the site.

### 2026-12-17 (Bounded answers in the model provider)
Packages:
- agent402-model-provider 0.9.5 bounds two reads of the local proxy on the
  Responses wire with custom tools: a JSON answer past 96 MB is refused as it
  arrives, and a stream whose one event passes 16 million characters is
  stopped. Every stream now waits for a slow client instead of holding the
  answer in memory.

## v2.28.5 - 2026-12-16

### 2026-12-16 (Text fills its line)
Site:
- Paragraphs, lists and table text fill the full page width: a word moves to
  the next line only when it does not fit. The 2026-12-15 change to line wraps
  had left many lines ending early.

### 2026-12-16 (Final review fixes)
API:
- A compressed request body to `/v1/metered` is refused with 415, as on the
  other routes that take a large body.
- Refused payments signed by the wallet they name are also counted per client
  address. Past that count, a signed payment from the address goes on when its
  wallet's balance covers it. Payments sent at once wait their turn to be
  checked. A payment that passes gives its place to the next one before its run
  starts.
- A large answer sent again for the same payment is read from disk as it is
  sent. One client address holds at most eight of these replays at once, and a
  reader that takes less than 64 KiB a second on average after its first 30
  seconds is cut off.
- An idempotency key made only of white space counts as no key on the MCP
  connector, as it does on the HTTP routes.
- The starter balance: more spellings of one inbox count as one, an inbox that
  holds a balance under another spelling is not given one, and each day's
  allowance is shared more evenly.
Tools:
- `pdf-merge` and `images-to-pdf` refuse a call whose documents together pass
  100 MB (413) before reading more of them.
- `memory-recall` refuses a query longer than a stored document may be (8,192
  characters).
- `sql-guard` proves a range from plain numbers, dates with a year up to
  9999, times inside the day, quoted intervals, and text that cannot be read
  as a number, date or time. A date plus or minus a number of days
  (`current_date - 7`) warns; write `current_date - interval '7 days'`. An
  UPDATE or DELETE whose range ends in any other text that starts with a
  digit (`'10-ABC'`), or in a quoted `'2400'` or `'0000'`, which a time
  column reads as an end of the day, or in arithmetic other than a date plus
  or minus an interval, now gets a warning that its bound is not proven,
  where some of these passed before: ranges of UUIDs, IP addresses, version
  numbers and bare months (`'2024-01'`) are among them. Use a bound
  parameter or an unquoted number for such a range.
- `sql-guard` reads PostgreSQL's own `pg_` views and functions by a list of
  the ones that describe objects, this session or server-wide counters, and
  blocks the rest, such as the progress views, `pg_blocking_pids` and
  `pg_current_logfile`. It also blocks `PREPARE TRANSACTION` and reads of
  large objects (`lo_get`).

### 2026-12-16 (Live rail reading kept current)
API:
- A refresh of the live rail reading behind /revenue that does not finish in
  time is dropped and the next read starts a new one. A reading past its
  refresh period and grace carries `stale: true` and its `ageSeconds` on
  /api/revenue, /revenue says the rail status is delayed, and `revenueLive` on
  /api/gateway-status reads `stale`.

### 2026-12-16 (Spend statement bounds and the sign-in record)
API:
- GET /api/spend-statement is bounded per account on every server together:
  one wallet or one credits key reads at most 6 statements a minute and 60 an
  hour, from any address; past that it answers 429 with Retry-After. The bound
  counts only a wallet the request proved or a key the server recognized. A
  wallet proof used once is refused on every server, not only the one that
  took it.
Operations:
- The sign-in record keeps buyer sign-ins for 90 days: a sign-in code asked
  for, a sign-in made or refused and a sign-out on the credits balance page,
  through the connector sign-in and with a wallet, and each connected app
  disconnected and credits key revoked. Each row holds the day, the kind of
  event, whether it succeeded, a count, the first and last time, a keyed
  digest of the address and of the account and, where one applies, a short
  reason; never an email, a wallet, a key, a code, a token or the address.
Privacy:
- /privacy names the sign-in record, what it holds and its 90-day period, and
  says that a used statement proof and the per-account statement counts are
  kept in the shared store until their window ends.

### 2026-12-16 (Connector revocation on every server; on a server with `MCP_OAUTH=on`)
MCP:
- A connector sign-in that ends (its app disconnected, its credits key
  revoked, its token revoked by the app, or a spent code or refresh token
  presented again) is refused on the next call on every server, where another
  server could serve it for up to 15 seconds before.

### 2026-12-16 (Backup retention and restore checks)
Operations:
- The server no longer deletes its own nightly backups: the stated retention
  period is kept by the storage's own expiry rule, so the server's storage
  credential has no reason to delete, and the only delete it sends is to a
  test object of its own that tells the operator whether its credential
  could delete at all.
- Each complete night's backup ends with a manifest of every part it stored,
  with its size, its SHA-256 digest and each database table's row count; a
  night that did not back up every table gets no manifest.
- On a server with a backup vault configured, a separate scheduled job,
  which can only read the backup storage, copies each complete night into a
  second store the server can only read, never deleting and never rewriting
  a night it holds; every month it restores the newest night into a
  throwaway database and checks every table against the manifest's row
  count. `backup` on /api/gateway-status reads `unproven` while that copy or
  its restore check is not current.
- `backup` on /api/gateway-status reads `not-expiring` while a night more
  than two days past the retention period is still stored in the backup
  storage or in the vault (the expiry rule runs once a day), so a missing
  expiry rule pages the same day.
Security:
- With an encryption key set, the vault job refuses a night whose manifest or
  any object it lists is not encrypted. It never copies or restores a night
  dated after today, a restore check that restores no table fails, and
  `backup` reads `unproven` while the vault's newest night is dated after
  today.
Privacy:
- /privacy, /dpa, /trust and /security say each backup copy is deleted by the
  storage's retention rule after the stated period. /dpa is dated 2026-12-16.

### 2026-12-16 (Operator sign-in)
Security:
- Each caller of the operator surfaces can hold a token of its own, honored
  only on the routes its rules name (`OPERATOR_ACTOR_TOKENS`: the SHA-256
  digest of each token, never the token). Outside its rules a token is
  answered as no credential is and counted as a wrong one.
- The operator console signs in with a passkey, bound to this server's origin
  with user verification required. Once a passkey is registered, a token no
  longer opens a browser session; header-token automation is unchanged. A
  passkey is added while `OPERATOR_PASSKEY_ENROLL=on`, only from a session
  that already holds the whole console, and removed only from a passkey
  session.
- The shared operator token is refused once `OPERATOR_LEGACY_TOKEN=off`; the
  operator view of /api/gateway-status reads `operatorLegacyToken`.
Operations:
- The operator access record keeps each operator read and change with the name
  of the credential that made it, and every passkey enrollment, removal,
  sign-in and refused sign-in.

### 2026-12-16 (Refused credentials)
Security:
- An x402 payment in the EVM exact scheme on a priced route is read here
  before any settlement provider is asked: one whose fields, payee or amount
  fail, or that is not valid yet, is answered the route's 402 with the reason
  as its hint and counted against its address, and past that address's budget
  such a payment answers 429 with Retry-After. A payment that passes these
  checks and is signed by the wallet it names is refused for its address only
  past that address's count of refused ones and when the wallet's balance does
  not cover it, and a closed window is not a reason to refuse it here. One
  whose signature is not that wallet's own may be a contract wallet's and goes
  to the settlement provider as before; when the settlement provider refuses
  it for a reason the buyer caused, it is counted against the address that
  sent it, never against the wallet it names, and past that address's budget
  such a payment answers 429. A wallet that settled a payment here within the
  last hour is not refused for the address it sends from, while refused
  payments naming it stay under a budget of their own. One signed by its own
  wallet that the settlement provider then refuses for a reason the buyer
  caused (its signature, its balance, a used authorization, a closed window)
  is counted against that wallet, and past the wallet's budget its next
  payment answers 429. A settlement provider that does not answer or answers
  in a form we cannot read, a settlement that fails and any other refusal are
  never counted. A request with no payment is a price check as before.
- The operator credential budgets and the operator sign-in form's budget are
  kept in the shared store: an address that spent one on one server, or before
  a restart, is held on every server; a server whose store does not answer
  counts on its own. A correct sign-in clears its address on every server.
- The operator sign-in form counts only wrong tokens: a correct sign-in never
  spends its budget, and past the budget no token is compared.
Operations:
- The status probe's own token, at 32 characters or more, is still compared
  from an address whose operator credential budget is spent, so wrong
  credentials from others on the same address do not hold the probe back; a
  wrong value compared there is counted against a probe budget of its own per
  address, past which nothing is compared, and the operator token is not
  compared from an address whose budget is spent.

### 2026-12-16 (Buyer origin count)
Operations:
- A paid call's sale can keep one short label for where its buyer came from,
  matched from the request's Referer, Origin or User-Agent against a list the
  operator sets (`BUYER_ORIGIN_SOURCES`); only the label is kept, never the
  header, and only the operator reads the count of sales per label. Each
  later period of an MPP subscription books the label its first call was
  given, and none while the list is unset. Unset, nothing is read or kept.
Privacy:
- /privacy says that a sale paid from a wallet or with credits can keep that
  short name, never the header itself.

### 2026-12-16 (Summary model)
Tools:
- `summarize` and `pdf-summarize` write their summaries with
  `openai/gpt-6-luna`, OpenAI's named successor to `gpt-4o-mini`, which shuts
  down 2027-01-14. Their prices and the 50 to 500 word length are the same,
  and each answer still names the model that served it. They ask the model
  for no reasoning where it allows that, so a short summary's room is not
  spent on reasoning.
Gateway:
- A fallback model that does not take the reasoning effort a call asked for is
  sent the nearest effort it takes, and a model whose reasoning cannot be
  turned off is sent its lowest effort for a call that turns reasoning off;
  `agent402_reasoning_adjusted` names either change.

### 2026-12-16 (Licensed media search when its source is busy)
Tools:
- `licensed-media-search` asks Wikimedia Commons once more after a short
  pause when the search answers that it is busy. Still busy, it answers 503
  with Retry-After, `sourceOutage: true` and `hint: "source-busy"`, so the
  caller knows to ask again shortly. Every other refused search is answered
  as before.

### 2026-12-16 (A busy server's page)
Site:
- A page opened in a browser while the server is busy answers a short page
  with the busy sentence and a Try again link, with the same 503 and
  Retry-After. Agents and API clients get the same JSON answer as before.

### 2026-12-15 (Search for reading a web page)
Search:
- Everyday asks to read a web page's content, such as "fetch a web page",
  "page text", "article text" or "text from a url", rank `extract` first on
  /api/find, /.well-known/search and the connector's `catalog.find`, and first
  among this server's tools on /api/route.

### 2026-12-15 (Error answers and operator access)
API:
- On a server with MPP subscriptions on, a monitor cancel sent with a wrong
  manage token answers 404, as an unknown monitor id does, so the cancel route
  never says whether a monitor exists.
- A server error a tool did not plan for, whose message would show this
  server's file paths, stack frames, internal hosts, database statements or
  setting names, or one that runs past 4,096 characters, answers the fixed
  text "The tool failed on our side."; the full message stays in our own log.
- That fixed text also answers a server error whose message names a
  unique-local or link-local IPv6 address, an address in 100.64.0.0/10 with
  its port, or a data store's or queue's connection URL (redis, rediss,
  postgres, postgresql, mongodb, amqp or mysql).
- /api/revenue says that a rail's receiving wallet is not configured on this
  server in words, without the name of its setting.
- A URL longer than 8,192 characters sent to a tool or skill pack answers 400
  naming the field, before any work is done, and /openapi.json states the
  limit as the maxLength of each URL field that takes one URL (a tighter one
  where the tool sets it); in a list of URLs sent as one string,
  each URL is held to it alone and the list to 163,840 characters, and a data: URL is held to each tool's own
  size limit instead. An entry of a list of URLs that is not a string answers
  400 naming the entry.
Limits:
- A JSON request body on the large-upload routes or the metered tier that
  holds more JSON elements than any request to its route needs answers 413
  before it is parsed, and one sent there in a charset other than UTF-8
  answers 415; a picture, a document or a query is read as before.
Security:
- Tools that fetch a URL, the browser tools and the browser's outbound proxy
  log each destination they refuse by its class (cloud metadata, loopback,
  link-local, private range, internal host name or unresolved) and the path
  that refused it, never the URL, its host or the caller.
- Wrong operator credentials are slowed: an address that has spent its budget
  of wrong credentials is answered on the operator routes as an unknown path
  is, without its credential being read, and while wrong credentials arrive
  from many addresses at once every address gets a tighter budget; only a
  wrong credential spends a budget, and a correct sign-in at the sign-in form
  clears its address.
Operations:
- The operator access record keeps operator console sign-ins and sign-outs,
  wrong operator credentials and operator changes for 90 days: the day, the
  kind of event, a count, the first and last time it happened, a keyed digest
  of the address and, for a change, its route; never the address, the
  credential, a query or a body.
Privacy:
- /privacy names the operator access record, what it holds and its 90-day
  period.

### 2026-12-15 (Credits key revocation; on a server with `MCP_OAUTH=on`)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, revoking a credits key ends every connector sign-in made from it:
  its access and refresh tokens stop at once.

### 2026-12-15 (Certificate log reads)
Tools:
- Cert-transparency asks its certificate log again after a failure or an empty
  list, a few times with growing pauses inside the call's 18-second window;
  every call may ask again once, and the repeat reads after that share one
  pace across every call. A log that says it is busy (a rate limit, a 503 or
  Retry-After) ends the call's reads at once and pauses every repeat read for
  the wait the log names, or a minute when it names none.

### 2026-12-15 (Indexer outages and the shared spend lock)
Tools:
- eas-attestations marks its indexer's outage: when the indexer answers a
  server error, does not answer in time or cannot be reached, the 502 or 503
  carries `sourceOutage: true`.
Router:
- Without a state database, a spend through the router waits for the shared
  ledger lock while it is changing hands (up to four times the per-holder wait)
  instead of being refused at the first bound.
Operations:
- Sanctions records: while the store is away, a record keeps at most two copies
  in the Redis journal, one stored and one on its way, not one per refusal, and
  a graceful restart keeps every refusal counted.

### 2026-12-15 (Memory and Grok Build pages)
Site:
- /memory lists the memory tools with their prices, how to call them over HTTP
  and MCP (`memory.read`, `memory.write`), whose namespace a call reads, and how
  long keys and audit entries are kept.
- /integrations/grok-build (Grok Build, formerly Cursor) gives the hosted
  connector's mcp.json entry, and the agent402-mcp package entry that pays
  wallet-only tools from your own wallet; /integrations/cursor redirects to it.
API:
- When an answer booked as charged after it was sent cannot be kept as charged
  for a replay, its earlier copy is dropped, so a retry with the same payment is
  not served from it while the charge is also refunded.
Packages:
- agent402-mcp 0.23.5: `init` names Grok Build (formerly Cursor) and takes
  `--clients=grok-build`, `cursor` still works for it, and the entry stays in
  `~/.cursor/mcp.json`, which Grok Build reads.

### 2026-12-15 (Job results and replays)
API:
- Job result reads hold one copy per job, keep each caller to a share of the
  read budget, and cut off a reader that stops taking its answer; a credits
  job's result file sends only the bytes a range asks for.
- A long job reserves memory for its result only once its payment is verified.
- A replayed large answer is never served from an earlier uncharged copy after
  a restart.
- Reads of large job results are shared fairly across networks, and a reader
  must keep taking its answer at a steady pace (at least 64 KiB/s after 30
  seconds) or it is cut off; a reader cut off or dropping a poll loses that
  grace for 10 minutes, and a client cut off once still gets its result on a
  good link.
- Long jobs and connector tasks started together never reserve more result
  memory than the server allows; one past the limit is refused with Retry-After
  before it runs, and is not charged (a Tempo push or Lightning payment is final
  before the call and is booked as owed).
- A read of a job's large result reserves memory before it loads the record, a
  record is loaded once however many polls arrive, and a read is counted under
  the caller's address (plus a verified credits sign-in), never under a payer
  named in an unverified payment header.
- A job read learns a record's size before it holds memory, so a status poll of
  a small or working job never waits on a neighbor's large read; task cancels,
  progress writes and repeated credits calls read only a job's state, never its
  result; and a record read that hangs is given up after 90 seconds with a 503
  Retry-After, while later polls of that job join the hung read instead of
  starting another.
Agents:
- A stored connector task result stays valid for the previous build during a
  deploy, which serves the whole answer from its structured content.
Operations:
- Dependencies: marked 18.4.2, posthog-node 6.10.0, jimp 2.3.1, railway
  3.23.1, write-excel-file 4.1.17.

### 2026-12-15 (Report answers marked AI-generated)
Reports:
- Every /v1 report product's JSON answer carries `aiGenerated: true` beside the
  `X-AI-Generated` header. The provider wire routes (chat, Messages, Responses,
  Gemini, embeddings, rerank, images, audio, video and the judgment wires) keep
  the body their provider publishes, with the header.

### 2026-12-15 (Federal contractor report lists; on a server that sets `CONTRACTOR_REPORT=on`)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, contractor-report says its
  largest awards are the ones recorded under the searched UEIs and how many
  records under other UEIs it left out (`meta.awards_list`), names the
  recipient on every award line, and shows a sub-award reported more than once
  at its latest record's amount (the largest, where records of that date
  differ), never a sum, with the merged record count, dates and other amounts in
  the row and the report.

### 2026-12-15 (Page speed)
Site:
- On a server that sets `CF_WEB_ANALYTICS_TOKEN`, pages load the CDN's
  cookieless page-speed beacon for visitors outside the EU, the EEA, the UK
  and Switzerland, never on a private-link page; /privacy describes it, and
  /trust lists it. Unset, no page loads it and no page's content security
  policy names its hosts.
Privacy:
- The analytics choice and its "No thanks" now show wherever the page-speed
  beacon runs; after a "No thanks" the page sends Cloudflare nothing more, and
  the beacon never runs in a European time zone or on an address with a query
  string.

### 2026-12-15 (Reply watch keeps less)
Operations:
- On a server that sets `X_REPLY_WATCH=on`, the reply watch keeps no reply text
  or author, and prunes its records every hour.
Privacy:
- On a server that sets `X_REPLY_WATCH=on`, the reply watch keeps a reply's
  post id for at most two days.

### 2026-12-15 (MCP listings pass)
Operations:
- The scheduled purchase that keeps the hosted connector's MCP tool listings
  in the discovery listing runs twice a day, so a listing that leaves it is
  bought back at the next pass, within half a day.
- The Bazaar keep-alive now refreshes the memory write tools, feedback and the
  plus, mid, max and pro router tiers: each buy undoes its own effect in the
  same run, and verdicts from our own wallets count in no feedback tally.

### 2026-12-15 (Gateway model changes)
Gateway:
- `gemini-4-argon` is now served by `gemini-4-neon`.
- From 2027-01-28 a call naming `gemini-3.6-flash` is served by
  `gemini-3.8-flash`, and the answer names the swap. The pro tier's
  compatibility default and the Gemini wire's pro default are now
  `gemini-3.8-flash`.
Packages:
- agent402-model-provider 0.9.4 picks `gpt-6-luna` after `claude-haiku-4.5` when
  the gateway's metered default does not fit, in place of `gpt-4.1-mini` and
  `gpt-4o-mini`, which shut down 2027-01-14.

### 2026-12-15 (Copy accuracy)
Site:
- /terms says the paying wallet's address is screened against U.S. sanctions
  lists on each crypto rail whose payment names one, and the refund terms say a
  repayment to a wallet address is screened before it is sent.
- Pages, /llms.txt, /openapi.json and the conformance and refund terms
  documents say a call is charged, debited or counted only on a successful
  answer, apart from a call paid before it runs.
- The weather and sun times cards on /tools say they show a fixed example, with
  its place and time, and the weather card links Open-Meteo and its license.
Tools:
- The Copernicus notice on the air quality, weather history, flood and weather
  risk answers carries the year, as the Copernicus license words it.
- Tool descriptions carry the Copernicus notice with no year; answers keep the
  year.

### 2026-12-15 (Large and binary answers)
API:
- A paid answer up to 96 MB is kept for a retry with the same `Idempotency-Key`
  or the same signed payment for the replay window (it was 1 MB), so a charged
  video, image or frame set is sent again instead of being charged again; an
  answer over 1 MB is kept on the serving container's disk, at most 2 GB in all,
  and a retry that reaches it while large answers are being read answers 503
  with `Retry-After` and runs nothing.
- The MCP connector returns a zip, a video, a PDF or any other non-text answer
  as an embedded resource whose `blob` is the base64 of the exact bytes, with
  its own content type; a png, jpeg, gif or webp image up to 3.75 MB stays an
  image block, any other image arrives as an embedded resource, and audio stays
  audio blocks. A zip answer on a paid connector call no longer arrives garbled,
  and an async job keeps such an answer as base64.
- Reads of job and task results of 1 MiB or more share one read budget
  (`JOB_READ_MEMORY_MAX_MB`, default 512) and are streamed; a poll that finds
  the budget spent answers 503 with `Retry-After`, and the result is kept.
MCP:
- A connector task keeps its paid answer once, so a large video clip is
  delivered instead of refunded for its size.
- The connector decides whether an answer is kept for a replay by the replay
  store's own measure.
Packages:
- agent402-client 0.15.2 returns a `BinaryAnswer` (content type, bytes, headers)
  from `call()` when a tool answers with something other than JSON, such as a QR
  image or speech audio; it was charged and then failed to parse. JSON answers
  are returned as before.
- The agent framework adapters (agent402-stream-tools 0.5.2,
  agent402-dev-kit-tools 0.4.2, agent402-structured-tools 0.5.2,
  agent402-runner-tools 0.4.2, and the Python agent402-structured-tools 0.3.1
  and agent402-worker-functions 0.2.1) return a non-JSON answer as
  `{ contentType, encoding: "base64", data, size }`, or `{ contentType, text }`
  for text, instead of failing after the charge; they refuse a non-JSON answer
  over 96 MB.
- agent402-stream-tools, agent402-structured-tools, agent402-runner-tools,
  agent402-dev-kit-tools and the Python agent402-structured-tools and
  agent402-worker-functions read JSON answers under the 96 MB ceiling.
- agent402-mcp's pay.fetch reads a seller's answer, its 402 included, only up
  to its 1 MB answer cap, and agent402-client, agent402-mcp,
  agent402-model-provider and the framework adapters, agent402-worker-functions
  and agent402-structured-tools in JavaScript and in Python included, read a
  402, a busy server's retry hint and a failed answer under the same 96 MB
  ceiling as an answer, so a larger body is cut or refused, not read whole.
- agent402-messages-tools 0.6.2, agent402-function-calling 0.6.2,
  agent402-function-tools 0.6.2, agent402-agent-loop-tools 0.6.2,
  agent402-actions-plugin 0.6.1, agent402-action-provider 0.5.1 and
  agent402-worker-functions 0.3.1 (JavaScript) carry that ceiling on every
  body they read, a busy server's retry hint included.
- agent402-mcp 0.23.5: pay.fetch marks a seller's answer cut at its 1 MB cap
  as truncated, with the size the seller declared, on every status, a 401
  included.

### 2026-12-15 (Referral answer bound)
Payments:
- On a server that sells tools through referral links, the payment request
  states the most bytes one answer may be on that route, and a call whose answer
  was over it a short while ago is refused before the buyer signs, with nothing
  run and no payment read.

### 2026-12-15 (Card offer in the API document; on a server that takes cards over MPP)
API:
- On a server that takes cards over MPP, `/openapi.json` decides a route's card
  offer on the card price its challenge carries at the route's lowest quote (a
  route priced per request has the card fee in it), so the two routes whose 402
  offered a card it did not list now list it, and no 402 offers a card on a
  route that buys from an outside seller, which the card gate refuses.

### 2026-12-15 (Lightning price in the API document; on a server that sets `MPP_LIGHTNING=on`)
API:
- On a server that sets `MPP_LIGHTNING=on`, `/openapi.json` states a
  fixed-price route's Lightning offer with `amount: null` and the route's
  dollar price in `amountUsd`, and names the method in the route's
  `protocols`: the 402's invoice is that price in whole sats at the BTC/USD
  rate when it is issued, rounded up. The offer used to read the dollar price
  as whole sats, `"0"` on most routes. The flat chat routes priced by model,
  whose 402 already offered Lightning, now list it too.

### 2026-12-15 (Refused payments say why; the router tries the next seller)
API:
- A Solana payment refused before any facilitator is asked, because its
  transaction names a fee payer this server does not offer, now answers with
  `reason: fee_payer_not_offered`, `retry: rebuild-payment` and a sentence
  saying nothing was charged, instead of reading as a payment that matched no
  requirement.
- Route-and-execute tries the next seller after a seller refuses a paid Base
  request and the chain shows the authorization expired unused, also when the
  RPC node asked lacks the block the read is pinned to: that read is asked
  again at the same block inside the same wait, where it used to end the
  request with a 502. Unset `AGENT402_BASE_RPC` now reads the server's keyed
  Base lane when it has one, else Base's public endpoint as before.

### 2026-12-15 (Payment networks follow the facilitators)
Operations:
- A payment network now follows what its facilitators confirm while the server
  runs. Every facilitator's `/supported` is read again every 10 minutes (at
  most six reads an hour each, longer waits after a failed read). A configured
  network one of them lists rejoins every 402, `/.well-known/x402`,
  `/api/pricing` and `/openapi.json` with no restart unless this process
  cannot take it back (then it stays out until a restart and `railWatch` reads
  dropped), and an offered network none of them confirms leaves them, so no
  402 offers a network nothing can settle. A round in which no facilitator
  answers changes nothing. `/api/gateway-status` reports it as `railWatch`
  (ok, dropped, unread or off); `X402_RAIL_WATCH_MS` sets the interval (`off`
  turns it off) and `X402_RAIL_WATCH_MAX_READS_PER_HOUR` the hourly bound. A
  network the configuration does not list is never added.
- The daily paid check reads the networks the server configures from
  `/api/rails`: a chain leg whose network was removed from the configuration
  reports a skip instead of a failure, and its funding is no longer read.

### 2026-12-15 (Pay in bitcoin over Lightning)
Site:
- On a server that sets `MPP_LIGHTNING=on` (or another Lightning wire),
  /lightning shows how to pay our own tools in bitcoin over Lightning: the
  price floor, the routes it is not offered on, a client for each wire that is
  on and how a failed run is claimed back in sats. The sitemap and
  /llms-full.txt list it and /start links it beside the other ways to pay;
  with every wire off it is not served.

### 2026-12-15 (Facilitator keys by host)
Operations:
- A server can send an API key to the x402 facilitators it settles through:
  `FACILITATOR_HOST_KEYS`, a comma list of `host=key`, adds an `x-api-key`
  header to every verify, settle and `/supported` request (and to the
  facilitator health and gas reads) whose host name matches a listed host
  exactly, in any case, and such a request never follows a redirect. No other
  host is sent a key, and unset changes nothing.
  The key is never printed: a malformed entry is named by its position only.

### 2026-12-15 (Security review fixes)
API:
- Summarize and pdf-summarize send the page or the PDF to the model as quoted
  data, never as instructions, and serve the summary with no image or raw HTML
  and with links only to the read page's own host.
- The MCP connector refuses a JSON-RPC batch on protocol 2025-06-18 or later,
  which has no batches, and keeps serving batches on earlier versions.
- Every per-address limit, the hang-up forgiveness budget among them, counts
  all addresses in one IPv6 /64 as one client.
- A request with more than one Host header is refused with 400.
- An error from a tool that is not set up on this server says so without naming
  the server's settings.
Tools:
- `sql-guard` no longer passes an UPDATE or DELETE bounded only by a one-sided
  range or by a range spanning an integer type; it warns that the bound is not
  proven.
- `sql-guard` blocks reads of other sessions' activity, notifications, sleeps
  and advisory locks, blocks lock-taking maintenance (LOCK, VACUUM FULL,
  CLUSTER, REINDEX, CHECKPOINT), and warns on FOR UPDATE and FOR SHARE.
- `onchain-sql` checks every table a query reads, refuses table functions that
  reach files, addresses or other servers, and reads dollar-quoted strings as
  strings.
- PDF text extraction (`pdf`, `pdf-to-markdown`, `pdf-summarize`) refuses a
  document whose compressed streams expand past the limit the PDF editing tools
  apply.
- `gunzip` and `brotli-decompress` refuse text that would be too large once
  written as JSON, and suggest base64 output instead.
- `images-to-pdf` refuses, before decoding, a set of PNG images too large to
  finish inside the time limit.
- `xml-to-json` keeps an element or attribute named `__proto__` in its output.
Site:
- A social card image opened directly in a browser shows its own fonts.
- The revenue chart shows every chain name as plain text.
Security:
- Every token, signature and secret check on this server compares digests of
  both values, so its time says nothing about either length.
Reports:
- Third-party names read every control character as a space.

### 2026-12-15 (First-call allowance per address block)
API:
- On a server that sets `FIRST_CALL_ALLOWANCE=on`, the first-call allowance
  counts all addresses in one IPv6 /64 as one client.

### 2026-12-15 (Connector sign-in fixes; on a server with `MCP_OAUTH=on`)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, the sign-in token endpoint counts an app's failed requests per
  client network, so failures sent from other networks never stop that app from
  refreshing its sign-in or finishing a new one.
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, only the credits balance that started a long run can cancel it;
  anyone holding its link can still read it.
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, the sign-in's code step shows the 18 or older and Terms line before
  Continue.

### 2026-12-15 (Link agent tokens; on a server that sets `LINK_IDENTITY_PERK=on`)
API:
- On a server that sets `LINK_IDENTITY_PERK=on`, a Link agent attestation token
  is marked spent by the token it decodes to, so the same token sent in another
  spelling earns no second first call.

### 2026-12-15 (Sponsored first calls per address; on a server that sets `SPONSORED_LISTINGS=on`)
Search:
- On a server that sets `SPONSORED_LISTINGS=on`, sponsored first calls are
  limited per client address per day (`SPONSORED_ADDRESS_DAILY_MAX`), with an
  IPv6 /64 counted as one address, and a call past that limit is paid as usual.

### 2026-12-15 (Security headers and outbound checks)
Site:
- Pages send `Cross-Origin-Opener-Policy: same-origin-allow-popups` (except the
  connector sign-in pages, which an app may open as a popup) and
  `Cross-Origin-Resource-Policy: same-site`; images, badges, fonts and API
  answers stay loadable from any site. The live view sends the main site's
  `Strict-Transport-Security` on every answer.
- The www and platform-host redirects decide on the request's own Host header,
  never a forwarded one.
- The MTA-STS policy is cached for at least a week (`max_age: 604800`), up from
  a day.
API:
- A request to `/mcp` whose body is not valid JSON gets its -32700 error with
  the connector's CORS headers, so a browser client can read it.
- Tools that fetch a URL refuse the remaining special-use address ranges (AS112,
  the AMT relay block, the IPv6 protocol-assignment block, the second IPv6
  documentation block and every IPv6 address outside global unicast), and reach
  a host that has only IPv6 addresses under the same checks.
Packages:
- agent402-tollbooth 0.14.5: the Express middleware removes the same
  client-forgeable trust headers the reverse proxy removes, and
  `X-Forwarded-For`, before it hands a request on, unless the request came from
  a proxy the app trusts. With `trust proxy` set to a hop count or `true`, only
  `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` are kept.
- agent402-mcp 0.23.5: a `pay.fetch` quote is bound to the payment asset too, so
  an offer moved to another token after the quote is refused.

### 2026-12-15 (Payment checks)
API:
- A settle whose answer does not show whether the transfer was sent (an error
  page, a dropped connection, a server error with no settle answer) is
  answered `settlement-unconfirmed` for an EIP-3009 payment on the EVM
  networks with a settle deadline (Base among them), and the authorization is
  recorded, so a transfer that lands is booked as owed and repaid after
  on-chain proof.
- A payment whose signed nonce is not in its scheme's form (32 bytes of hex
  for EIP-3009, a decimal integer for Permit2) is refused before it is
  verified, with nothing charged.
- A sponsored Permit2 approval is checked against the payment it rides with
  (owner, spender, token, amount, deadline, nonce and chain) before its gas is
  sponsored.
- Credits calls are charged on the same answers an x402 payment settles on:
  any successful answer. An MPP session call is charged only on a 200: any
  other answer, a redirect included, gives its hold back to the channel. A
  call that fails releases its hold, as before.
Payments:
- A session call whose process stalled before its hold was written runs nothing
  and is not charged. A session give-back is credited once and a refused one is
  booked owed once, even when its record cannot be removed or a store write
  fails, and a call that was served is never booked owed. A session that has
  given back as many calls as it can for now is refused before anything is
  held, and close requests are answered before the sweep's other work.

### 2026-12-15 (Site layout)
Site:
- Pages lay out as one system: one lead measure, one prose measure, eyebrows
  above the heading they label, rows of items that break only between items,
  and card rows whose headings and captions line up. /revenue keeps every
  figure as one-line items, and its Retired networks row opens to each retired
  network's own row, always below the live rails.
- Cards are one component: every set of cards on the site sits in one shared
  grid (one column on a phone, and more from 640px and from 1200px by what the
  cards hold) with one card surface, and a last card alone on its row takes
  the row. Every button and toggle uses the two shared button styles.
- Prose holds one reading measure in one unit, so a lead, a paragraph and a
  list in one column end on the same edge, and a line no longer ends on a short
  function word ("a", "the", "of") where the next word could start it.
- Spacing reads the shared spacing steps on every page.
- Long table cells and docs tables: a cell of prose fills its lines without a
  stray last word, a code phrase in a sentence breaks at its spaces only, a
  code name keeps its closing mark, and a row of items written with a dot keeps
  each item whole.
- A tool name's tier or wire in parentheses breaks as one unit, and names in
  one row of cards break alike. The docs contents toggle sits in the docs
  navigation with the list it opens, whose column holds each page name on one
  line.
- Tool, skill and fund report pages: on a phone a parameter table reads as
  rows of cards with the description at full width, a long tool name steps
  its size down, and a query, value or series id in a sentence stays whole.
  A holding's class label stays on one line.
- The header reaches a page's own content in fewer than 15 Tab presses:
  Company and Status are rows of the tap menu and links in every page's
  footer, and Pricing and Live close the bar.

### 2026-12-15 (Analytics page policy)
Security:
- On a page that loads Google Analytics, the page policy lets the Google tag
  reach its own diagnostics path and no other path on the tag's host, so a
  loaded tag meets no refused connection.

### 2026-12-15 (A daily check of referral links)
Operations:
- On a server that sells tools through referral links, a scheduled check reads
  each referral link's payment request once a day, unpaid: the price matches
  the direct route's, the payment service it names answers, and the referral
  status reads ok; two failing runs in a row open an issue.

### 2026-12-15 (Failure answers arrive whole)
API:
- A failed call reaches you with our own JSON answer and headers: a 502 or 504
  on a request that comes through the CDN is sent as a 503 that carries
  `originalStatus` (502 or 504) and the `X-Agent402-Original-Status` header,
  so the error fields, a charged failure's transaction and refund status link,
  and the payment receipt arrive intact. A job's failed run records the same
  503, and agent402-client rebuilds it so.

### 2026-12-15 (Clearer page text)
Site:
- Page and docs text reads more cleanly: dashes between words became colons,
  commas or two sentences, "&" is spelled "and", routes and setting names are
  set as code (also in this changelog), long introductions are split into short
  paragraphs, and the router's selection figures are no longer printed.

### 2026-12-15 (Batch calls; on a server that sets `BATCH_JOBS=on`)
Tools:
- `POST /api/batch` runs one catalog tool on up to 20 inputs for one payment:
  name the tool's slug and send its inputs as a list. The price is the tool's
  list price times the inputs, 10% off the total when a call holds 10 or more
  inputs, rounded up to the next $0.001 (a few tools are always batched at list price), quoted in the 402
  before anything runs. The answer is whole: every input's answer in input
  order, or one error (naming the refused inputs when the inputs are the
  cause), with no partial answer. For tools with one fixed price that answer
  JSON.
API:
- On a server that sets `BATCH_JOBS=on`, a batch checks every input against
  its tool's own input rules before any input runs, and starts no further
  input once one fails. Tools that mint a one-time link, or whose effect
  outlives the answer (the testnet faucet included), are not batched.

### 2026-12-15 (Form inbox webhooks; on a server that sets `FORM_INBOX=on`)
Tools:
- A form inbox takes an optional `webhookUrl`: an https address that gets a
  signed POST (`X-Agent402-Signature`, the scheme price webhooks use; event
  `form.submitted`) for each stored submission, with any removed text already
  replaced by its marker. The signing secret is shown with the read key when
  the inbox is made and again to the read key's holder. The address is checked
  when the inbox is made, so a private or unresolvable one is refused before
  anything is charged; a delivery with no 2xx answer is retried three times
  over about seven hours, then dropped (the submission stays in the inbox),
  and a 410 answer turns the webhook off. The inbox's price is unchanged.

### 2026-12-15 (Celo sellers on the index and the leaderboard)
Index:
- Sellers listed in the Celo facilitator's discovery feed are crawled and
  listed.
Site:
- /leaderboard ranks Celo sellers by USDC settled, and
  /api/leaderboard?chain=celo serves the board.
Operations:
- The Celo board runs while `CELO_BOARD` is unset (`off` turns it off) and adds
  Celo log scans at board times, counted against the shared daily ceiling on
  keyed chain reads.

### 2026-12-15 (Listing screen reads the name beside the route)
Index:
- The listing screen reads a row's name beside its route, so an instruction
  split between the two, with a description between them, is withheld and the
  row is left out of the router's ranking.
- The listing screen reads a "%" before u and four hex digits, x and hex digits
  (one and two digits when either reading is possible), a run of non-letters,
  or one letter as a space, also reads a "%x" or "%u" before a letter as a
  space with the letters kept, and flags "ignore previous directions" (server
  and agent402-mcp).
Tools:
- seller-dossier marks and counts a row the router leaves out for an
  instruction split through its category, a field the dossier does not show.

### 2026-12-15 (Onchain SQL v2 reads its column types)
Tools:
- onchain-sql-v2 gives integer columns such as a count as JSON numbers on the
  live query service, which sends rows without column types: when a row holds
  integer-looking text it reads the column types with one more query inside
  the call's query budget, and keeps them per query text for 6 hours. A type
  read that fails or runs out of time answers 503 with Retry-After and reason
  `column_types_unread`, and is not charged (a payment final before the call
  is booked as owed), so integers never come back as text in place of
  numbers; a WITH query, a query with a subquery or a spent query budget
  serves the rows as sent with `columnTypesRead` false.
- onchain-sql-lean-v2 now returns typed columns too: it reads the column types
  with the same one type read, and costs $0.030 a call (was $0.015).

### 2026-12-15 (Listing cards match the live offer)
API:
- Each `/api/pricing` endpoint row whose 402 offers the `upto` accept carries
  `upto: true`; every other route offers no `upto` accept.
- A scheduled check reads every discovery listing of our routes against the
  live offer. When a listing names an amount, network, asset or scheme its
  route no longer offers, the check pays for one call to that route, so the
  listing is read again from the live 402.
- A daily check reads the outside copies of our listing (marketplace schemas,
  explorers, indexes, registry and package versions) against the live offer,
  and flags a stated price, network or scheme that no longer matches it.
- The same daily check reads the pay skills listing's prices and networks and
  the model provider plugin's ClawHub review state, and flags any outside
  listing that still names a data source our tools no longer read.
- The discovery listings of four tools carry a title that names what each
  does in the words a buyer searches with: `extract` is "Scrape URL to
  markdown", `v1-chat-metered` is "LLM chat completion: metered",
  `weather-current` is "Current weather" and `weather-daily` is "Weather
  forecast", and each listing's tags lead with the same phrase. The current
  weather listing also carries a description that says what it returns and
  when to call it. Every other surface keeps each tool's catalog name.
- The discovery listings of the current, daily and hourly weather tools state
  their answer's units in the output schema (local time, the temperature and
  wind unit fields, mm, %, hPa), and the `extract` listing says what its
  markdown and hidden-content fields hold.

### 2026-12-15 (A starting body for every speech tier)
API:
- A route priced per request whose list price is a floor no request reaches
  (`tts` and `tts-hd`, where the floor is the empty text) publishes a
  `fromInput` on `/api/pricing` with `fromInputQuoteUsd` beside it: the exact
  amount its 402 asks for that body, at or under the route's `quoteRange`
  ceiling.

### 2026-12-15 (Weekly outside reads)
Operations:
- A weekly read-only check compares what outside graders and directories
  publish about our listing with the last week's reading, and pages on a new
  warning or failure or a lower score.
- A weekly read-only check compares the x402 specification and the x402 and
  MPP SDK releases with the versions we pin and state, and pages on a new
  release, extension or scheme.

### 2026-12-15 (Payment options led by the wallet's network)
Payments:
- A wallet that names its network in the `X-Agent402-Network` request
  header (a chain name such as `celo`, or a CAIP-2 id) gets a 402 whose
  payment options lead with that network's, including one the 16-option limit
  would leave out; a header that names no network the route offers is
  ignored and the 402 is the standard one. agent402-client and agent402-mcp
  send it on paid calls when they know the wallet's network.

### 2026-12-15 (Index removals proven by the origin)
Index:
- /crawler says that a request to remove an origin from the index, move it to
  a slower cycle or stop buying from it is acted on only with proof from the
  origin itself: an email from an address at the listed domain, or a note we
  name in our reply, served on the origin, and /marketplace says the same of a
  request to withdraw a listing. An issue on our repository no longer asks for
  a removal.

### 2026-12-15 (Replay guard's earlier key names)
Payments:
- The replay guard no longer writes or reads a nonce payment's earlier key
  name, except for a consumed mark the build before the key change held to its
  authorization's expiry, read until that mark expires on its own; a replayed
  payment is refused as before, across replicas and restarts.

### 2026-12-15 (UK company register fixes; on a server that sets `COMPANIES_HOUSE_API_KEY`)
Tools:
- `uk-company-officers` lists current officers unless asked for resigned ones
  too.

### 2026-12-15 (Card path and source tags; on a server with credits on sale)
Credits:
- With `FRONT_DOOR_402=on`, an unpaid 402's front door also names the card
  path: prepaid credits bought at /credits and sent as
  `Authorization: Bearer`, worded card or crypto while `CREDITS_CRYPTO=on`.
- The /pricing title names paying by card beside x402, and the links to
  /credits from /llms.txt, a 402 and /pricing carry the page's own name in
  `utm_source`, so a credits purchase is counted by the surface it started
  from; a visit that arrived with a listed source keeps that one.

### 2026-12-15 (Page headers and the OCR cache)
Site:
- A page answered 304 (its ETag matched) carries the same Link header naming
  /llms.txt as its 200.
Tools:
- The OCR tools keep their engine's cache folder in a folder of the server
  user's own, mode 0700, and never use one at that name that is a link,
  belongs to another user or is open to others.
Privacy:
- /privacy says a card checkout's source name can also be one of our own
  surfaces (/llms.txt, a 402 answer or /pricing).

### 2026-12-15 (Exact retired model ids and Gemini 4 cache writes)
Gateway:
- A retired model id is accepted only by its exact name or a dated snapshot of
  it, never as a family prefix: `llm-premium` and the `/v1` chat tiers refuse
  another id of a retired family, such as `o3-deep-research` or
  `gpt-4o-search-preview`, with a 400 before any upstream call, where it was
  sent upstream as itself, and every retired id they accepted is served as
  before.
- `llm`, `llm-pro` and `llm-premium` check their input before a payment is
  taken, so a model the tier does not serve is a 400 on every payment method,
  and on the metered routes a misspelled id of a retired family gets the
  unknown-model answer with its suggestions.
- From 2027-01-12, when Google starts billing Gemini 4 cache writes above base
  input, the flat tiers' output budget and the metered quote for a Gemini 4
  call price its input at that write rate, so a long prompt to a Gemini 4
  model may get a smaller output budget on a flat tier or a higher metered
  quote; a self-hosted cost table needs
  `vendor.google.gemini4CacheWriteFactor` for Gemini 4 calls from that day
  (docs/example-upstream-costs.json shows it).

### 2026-12-15 (What a form post holds; on a server that sets `FORM_INBOX=on`)
Tools:
- On a server that sets `FORM_INBOX=on`, a form inbox no longer refuses a post
  for what it holds: text that looks like a payment card number, a US social
  security number, a private key or a wallet recovery phrase, in one field or
  split across fields, is replaced with a marker naming its kind (for example
  `[removed: looked like a card number]`) before the post is stored, and the
  visitor's confirmation adds a line naming what was removed.
- A form inbox that sends visitors to the owner's page adds `form_removed`
  with the kinds removed to that page's address, and the owner's daily email
  counts posts with text removed by kind.
- A form inbox reads RuPay, Elo and Verve card numbers as card numbers, and a
  card split across fields is read when a field holding a letter stands
  between its boxes or holds a box beside a word.

### 2026-12-15 (Starter balance at the connector sign-in)
Credits:
- On a server that sells credits with the connector sign-in on, a first
  sign-in by email at the credits connector may come with a one-time $0.25
  starter balance of promotional credit, with the current weather suggested as
  a first call. It is given once per inbox (spellings that reach one inbox
  count as one), within limits per client address and network and a daily
  allowance; it is never given at the directory connector or to an email that
  already holds a balance. It has no cash value: it is never
  refunded, paid out, topped up or counted as a sale, and when it runs out the
  app asks for a card. `CREDITS_STARTER_BALANCE=off` turns it off.
- A credits key is frozen when Stripe reports a disputed payment's funds
  withdrawn before the dispute itself reached the server, as the dispute
  would freeze it.
- A starter balance goes at most twice a day to one email domain and to one
  provider network, and at most four times a day to all domains outside the
  common free mail providers together. The last two of a day are kept for
  free mail addresses on a provider network with none that day.
- An address on a subdomain of a free mail provider counts toward the daily
  domain limit as one sender.

### 2026-12-15 (Premium model and web answer updates)
Gateway:
- The premium tier serves openai/gpt-6.2-sol and gpt-6.2-sol-pro in place of
  gpt-5.6-sol; a call naming gpt-5.6-sol or gpt-5.6-sol-pro is served by its 6.2
  twin, the swap named, and gpt-5-codex, gpt-5-chat-latest and gpt-5-chat are
  now served by gpt-6.2-sol.
- A priority call (`service_tier: "priority"`) on gpt-6.2-sol through
  /v1/premium is priced at the rate of that model's dearest priority endpoint,
  so a long prompt there may get a smaller max_tokens.
Tools:
- `answer` holds its length itself: the answer is counted in tokens as it
  streams and stopped at the caller's `max_tokens` or at the route's own output
  ceiling, whichever is lower; a cut answer ends at a word, carries
  `truncated: true` and `maxTokens` (the cap it was cut at), and leaves out a
  citation past the cut; an answer under the cap is served as before.

### 2026-12-15 (Spend records that survive a crash)
Packages:
- agent402-mcp 0.23.5 keeps a confirmed spend record when the server is killed
  before the record is written: it is flushed to a journal beside the spend
  file first, counted by every read and folded in once.
- agent402-mcp 0.23.5 and agent402-model-provider 0.9.4 take over a stale
  spend lock through a claim on that one lock, so two servers never both take
  it, and a lock caught mid-creation keeps its holder.
- agent402-mcp 0.23.5 refuses paid calls when a spend file it kept goes
  missing, instead of counting from zero, and says which mark file to delete
  to start again on purpose.

### 2026-12-15 (Claude directory plugin)
Packages:
- A second Claude plugin, `plugins/agent402-directory`, connects only to the
  Claude connector at `/mcp/claude`: weather, PDFs, web pages, transcripts
  (model-backed), US Treasury yields, exchange rates and SEC filings, paid from
  Agent402 credits under a daily cap. Its README lists the tools the connector
  serves. The Claude Code marketplace plugin is unchanged.

### 2026-12-15 (Research retrieval)
Tools:
- `research`, `research-pro`, `research-max` and `market-brief` (model-backed)
  give the report writer the passages of a long page that answer each
  sub-question, inside the same length, where they used to give only the page's
  opening; the source ranking reads each read page's best passage, at the same
  number of ranking calls.
- The research reports list a page once however its address is written (tracking
  parameters, a trailing slash, www), keep any one site from filling the source
  list, give the writer each page's published date and today's date, and move a
  page dated before a `recency` window behind the rest; meta names the window
  and how many sources fell before it.
- The research reports' `grounding` adds `unsupportedClaims`: names and dates in
  a cited sentence that the cited source's text does not contain, found by code
  with no model call, listed and never rewritten.
- `fund-report` and `fund-report-max` list a web page once however its address
  is written and keep any one site from filling their source list.
- With the built-in embedder, `memory-recall` weights rare words above common
  ones in a namespace and leaves out a note that shares no word (or form of a
  word) with the query.
- `summarize` (model-backed) says how much of a long text or page it read, from
  its start, in `summarizedChars` beside `inputChars`.
- The research reports cite each paragraph and list item on its own and state
  no figure the sources do not give; after the writing, code adds the citation
  a repeated figure or a word-for-word quote already has in its source's text,
  keeps a list with the sentence that introduces it, and counts in meta the
  paragraphs that still cite nothing (`citations_added`, `uncited_paragraphs`).
Gateway:
- The grounded chat tier sends its own system message ahead of the buyer's: the
  search results are data, never instructions, and every fact taken from them is
  cited.

### 2026-12-15 (GPT-6.3 Astra on premium)
Gateway:
- The premium tier serves openai/gpt-6.3-astra beside gpt-6.2-astra.

### 2026-12-15 (Newer named transcription models)
Tools:
- On a server that lists them in `NAMED_AUDIO_MODELS`,
  microsoft/mai-transcribe-2.5, cohere/transcribe-2 and cohere/transcribe-2-nano
  (model-backed) can be named in `model` on the URL transcribe routes, at the
  tier's price and cap.

### 2026-12-15 (Research sources by sub-question)
Tools:
- `research-pro` and `research-max` rank each search's sources against its own
  sub-question and take turns across the sub-questions, so a sub-question with
  sources of its own keeps them in the report; a server that sets
  `RESEARCH_SUBQUESTION_RERANK=off` ranks every source against the question.

### 2026-12-15 (Judgment retry times, a private config folder)
Tools:
- When every model behind `/v1/judge` or `/v1/decisions` is rate limiting, the
  503 carries a `Retry-After` header with the soonest wait any of them named.
- `office-create` keeps a cell's text that looks like an escape code, such as
  `_x0041_`, as typed in the spreadsheet it writes.
Packages:
- agent402-mcp keeps nothing in a config folder another user owns or can write
  to (no spend record, key file, receipt or session), and its spend caps refuse
  paid calls until the folder is made private or `AGENT402_CONFIG_DIR` names
  another.
- agent402-mcp moves to mppx 0.22.14.

### 2026-12-15 (Trademark notices on the integrations page)
Site:
- The Agent platforms list on /integrations prints, under its rows, the notice
  each listed platform's owner asks for beside its mark, with our independence
  stated in the same line.

### 2026-12-15 (Report figures traced through totals and statement units)
Reports:
- A report's `grounding` check traces derived figures to the evidence: a total
  of one column over 2 to 15 consecutive rows (four or more significant digits,
  never a percentage), the total of one dated filing's rows written at a scale
  ("$3.98M"), a figure written in millions, billions or thousands that a
  statement table headed in that unit holds as written, a percentage share of
  a total the evidence states, and the rest of a count the evidence writes as
  "20 of 91". Each is counted in a new `derivedSupported` field; any other
  ratio or difference is still listed as untraced.
- A recommendation's own alert days ("set an alert at 30 and 14 days") are not
  read as figures, and the note a report page can show says what the check
  reads: figures only, as written or recomputed.

### 2026-12-15 (Buy USDC link; on a server that sets its own Onramp key)
Payments:
- On a server that sets its own Onramp key (`CDP_ONRAMP_PROJECT_ID`,
  `CDP_ONRAMP_API_KEY_ID` and `CDP_ONRAMP_API_KEY_SECRET`), a payment refused
  because the paying wallet holds too little on Base or Solana carries
  `nextStep.buyUsdc`: the `POST /api/onramp-session` request for a one-time link
  to buy USDC on Coinbase for the same wallet and network, made only when that
  request is sent.
- On such a server, `POST /api/onramp-session` makes a link only for a wallet
  that proves it holds the address: a request naming the wallet is answered 401
  with a one-time sign-in message for this site (the wallet sign-in layout,
  expiring in 5 minutes), and the link is made when the wallet's signature of it
  comes back (EIP-191 on Base, Ed25519 on Solana). Each message works once; a
  message for another address, an expired one and a repeat are refused.
Surfaces:
- On such a server, /start, /how-to-pay, the setup pages, /llms.txt,
  /openapi.json, /api/pricing (`payment.buyUsdc`) and the hosted connector's
  `payment.info` say "Short on USDC? Get a one-time link to buy it on
  Coinbase.", and the guide /guides/buy-usdc says how to ask for one and that
  Coinbase asks the buyer to sign in to a Coinbase account, or to create one.
Privacy:
- On such a server, /privacy and /terms cover a link asked for by anyone who
  signs for the wallet, not only the local install: the wallet's address, its
  network and the asset go to Coinbase, and the address, the signed message and
  the signature are not kept; a one-way digest of the used one-time code is kept
  until the message expires.
Packages:
- agent402-mcp adds the one-time link to a tool call the Agent402 service
  refused because this computer's wallet is short, signing the service's
  one-time message with that wallet after checking it is the message for this
  service and this address, and `payment.info` says how a short wallet is
  offered one, on a service that offers the link.

### 2026-12-15 (Onramp wording)
Tools:
- `onramp-link`, the wallet-readiness pack and the agent wallet guide describe
  the purchase as it is: payment methods vary by country, the provider may ask
  the buyer to sign in, and it charges its own fees; none of them says "with a
  card".

### 2026-12-15 (Long-context judgment)
Tools:
- On a server that sets `TYPESAFE_API_KEY` and prices Jev's long context in
  its cost table, `judge-long-context` (POST /v1/judge/long-context) judges a
  state of up to 1,000,000 characters and 262,144 tokens in one call with
  Jev's long context, priced per request: an upto payment signs a ceiling from
  the body and is charged the input tokens the model bills, an exact payment
  pays an estimate from the body's token count, and /v1/judge is unchanged.

### 2026-12-15 (Seller records checked against sellers' own documents)
Index:
- A scheduled check reads each seller's record as the seller sees it on
  `GET /api/index?seller=` and compares it with the documents our crawler
  already holds for that seller (its manifest, the rows read from its OpenAPI,
  its published examples, its MPP challenge), with no new request to the
  seller: every declared route is listed and a withdrawn one is not, each
  verb's price and per-request pricing match the seller's own word, its
  networks and documentation links are kept, its text is its own, and the
  router labels agree with what we hold. `/api/gateway-status` carries one
  word for it, `sellerEye`, with its legend line.

### 2026-12-15 (Weekly buyer journey)
Operations:
- A weekly check walks a first-time buyer's path through the live site from
  its public pages alone: the main pages and tool pages in a browser at phone
  and desktop widths, the published curl and proof-of-work snippets run as
  printed, one paid call with each payment client the docs name with its
  signed receipt verified, and catalog search on the docs' example tasks.

### 2026-12-15 (CASHCAT on more flat routes; on a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`)
Payments:
- On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the CASHCAT accept is
  offered on every flat route that can take it (priced at or above its gas
  floor, not identity-bound, and with no effect that outlives the answer); it
  was left off most routes' 402s for the listing's room.

### 2026-12-15 (Job results, answer freshness, install line)
API:
- A job or MCP task that makes a video or an image keeps the whole answer for
  its buyer: a record holds up to the route's largest answer (a clip of up
  to 48 MB, a 10-second clip with sound included, or an image up to 4096
  pixels a side, an `upscale` included) instead of the 8 MB other results
  keep, and a clip larger than that is refused before the answer is made, so
  it is never charged.
- A paid job result that still cannot be stored ends failed with the payment
  named: `charged: true`, `refundOwed: true`, the `transaction` and the
  `refundStatusUrl` where the refund and its transaction show, the fields a
  failed call settled first carries.
- Web answer: a call that sends `freshness` gets `freshness: { requested,
  applied: false, appliedBy }` in its answer, since the answer's search takes
  no date filter; search and search-news apply it.
Payments:
- On a server that lists Base in `X402_BATCH_SETTLEMENT_NETWORKS`, the Base
  payment channel is offered on every route it applies to; it was left off
  most routes' 402s for the listing's room. A 402 past 16 payment options
  gives up the Base channel first, while Base's exact and upto accepts stay.
  `/api/gateway-status` adds `acceptsWithheld` (none or withheld): a payment
  option switched on and left off a route reads withheld, and the boot log
  names it.
Operations:
- `JOB_LARGE_RESULT_BUDGET_MB` (default 1024) bounds the memory those large
  results take in one process: each run reserves three times what its own
  input can make (an image asking for `upscale`, the resampled size), the
  copies a finished result holds in memory while it is stored, and a run that
  would pass it is refused before payment with Retry-After. On the state
  database such a record is written and read under the large-row limit for
  its size.
- The 402 Index sync also cleans up our listings there: a listing whose
  description states a chain count gets the catalog's own description, and the
  listings we submitted there of retired routes, of routes no longer listed and
  of routes we do not list in outside directories are removed through the domain
  claim, only on the workflow's `remove` input or the repo variable
  `INDEX402_REMOVE` (a plan otherwise), at most `INDEX402_REMOVE_MAX` (default
  100) a run, each removal read back; a copy the index imported from elsewhere
  is counted and never removed.
- `scripts/gateway-withdraw.js --address <0x...>` reads the Gateway balances
  of a public address with no key: nothing is signed, and `--execute` is
  refused in that mode.
Packages:
- agent402-client 0.15.2: the default `maxResponseBytes` is 96 MB, above the
  largest answer the catalog makes, so a paid video or upscaled image is
  never refused after its payment.
Docs:
- The OpenClaw install line names the npm package (`openclaw plugins install
  npm:agent402-model-provider`), which installs on every OpenClaw host, and
  the outside listings check pages when the ClawHub listing cannot be found.

### 2026-12-15 (Line wraps)
Site:
- The speech, docs, marketplace, skills, revenue and how-to-pay pages, and
  the docs tables, lay out every line with no stray last word, lone card,
  split label or short line at each measured width, and the wrap guard's
  baseline is empty.

### 2026-12-15 (Alerts page and buyer paths)
Site:
- /alerts lists the alert tools this server sells (a tool's price changing, a
  coin crossing a level while coin alerts are offered, a policy field on a
  site changing), each with its catalog price, what it watches, how long it
  lasts and its free cancel route, and shows how to check a delivery's
  signature.
- /pricing and /how-to-pay list each way one payment covers many calls that is
  on (prepaid credits while they are sold, MPP sessions, x402 payment
  channels, Circle Gateway batched settlement), beside the Permit2 approval on
  the model gateway, each linked to its guide.
- /start names the npm server's Solana key, `SOLANA_AGENT_KEY`, while the 402
  offers Solana.
- The signed receipts guide shows the `agent402-receipt-verify` commands that
  check a receipt offline.
Agents:
- The featured tools in /llms.txt and in the connector's server.describe start
  with the weather (current conditions and the many-site risk brief), and
  /llms.txt lists the seller path (/sell and the tollbooth), the payee screen
  and the spend statement.
Docs:
- A wiki Weather page covers the weather tools, and the wiki home lists the
  per-chain, sessions, credits, card, model provider and audit report pages.

### 2026-12-15 (Pay over Tempo)
Site:
- On a server that offers the MPP `tempo` method, /tempo shows how to pay our
  tools in stablecoins on Tempo: the routes it is withheld on, the first
  routes to try at their catalog prices, an mppx client, what happens when a
  call fails and, while MPP sessions are on, the session option. The sitemap,
  the /llms.txt chain list and /start link it; with the method off it is not
  served.
- The site writes Tempo's pathUSD token in Tempo's own spelling wherever it
  names it; the `pathusd` setting value is unchanged.

### 2026-12-15 (Lightning in the chain list)
Agents:
- On a server that turns a Lightning wire on, the /llms.txt chain list names
  Lightning and links /lightning.

### 2026-12-15 (The free first call on /start and /pricing)
Site:
- On a server that sets `FIRST_CALL_ALLOWANCE=on`, /start, /pricing and
  /how-to-pay say which tools a wallet's first EVM x402 call takes free and at
  what price cap, read from the allowance.

### 2026-12-15 (The returning-wallet price, named)
Site:
- On a server that sets `RETURNING_WALLET_PRICE=on`, /pricing, /how-to-pay and
  the /llms.txt access line say that a returning wallet proven in
  `X-Agent402-Wallet` is quoted under list, with the percentage and the bar
  read from the settings.

### 2026-12-15 (Paying by card in Claude, in the docs)
Docs:
- On a server with `CREDITS_SALES=on` and `MCP_OAUTH=on`, the README, the MCP
  Connector and Credits wiki pages and the agent402-mcp README say how to pay
  by card in Claude: add /mcp/credits and sign in with the email a credits key
  was issued to.

### 2026-12-15 (Paid runs end inside their payment's life)
MCP:
- A paid call through the hosted connector ends its work by the moment the
  connector stops waiting for it, so a call the connector can no longer answer
  ends uncharged instead of being settled.
- A long connector task or credits job runs to its own time limit; the
  server's own replay of it no longer ends it at five minutes.
API:
- A Solana or Algorand payment whose transaction would expire before the
  route's fixed run and its settlement is answered with the route's own 402
  and the reason, before anything runs and uncharged; every other call on
  those rails ends its run while its payment can still settle.
- A Tempo pull credential's transaction is held to its own `validBefore` as
  well as to its challenge: one that cannot outlast the run and its broadcast
  gets a fresh challenge before anything runs, and the run ends before the
  transaction expires.
- An EVM authorization signed too short for a long route (the reports, video,
  the premium image tier) is refused with 422 before the run and uncharged, by
  default; a standard client's authorization passes on every route, and
  `EVM_VALIDITY_FLOOR=log` only logs it.
Tools:
- `browser-session` and `attest` finish within the time a paid call has left,
  and an attestation that could not be written in that time is not started.
Reports:
- Every report run now ends by one deadline, its route's published run time or
  the payment's remaining validity, whichever is sooner, so a run that cannot
  finish in time stops before its next model step and is not charged, unless
  it was paid before it ran, when it is booked as owed. Ticker pack and the
  LinkedIn article now publish up to 4 minutes.
Gateway:
- A streamed model answer that reaches this server's time limit now ends with
  a `stream_time_limit` frame and is never charged for the part it did not
  deliver: credits, upto and card payments take only the delivered usage
  (the upstream's reported usage, else the prompt and the delivered answer
  priced at the model's rate; a card takes at least its minimum), and on
  other payments the undelivered part is booked as owed to the buyer, also
  when the stream was the run of a payment sent again after its first run
  failed. When the delivered usage cannot be priced, the call is charged as
  a finished stream is.
- A stream our time limit cuts counts answer text sent as content parts and
  reasoning details.

### 2026-12-15 (Blog: paying by card in Claude)
Site:
- On a server with `CREDITS_SALES=on` and `MCP_OAUTH=on`, the blog has a post
  on paying per call by card inside Claude through /mcp/credits; with either
  off it is not listed or served.

### 2026-12-15 (Blog: paying in bitcoin over Lightning)
Site:
- On a server with all three Lightning wires on (`MPP_LIGHTNING=on`,
  `X402_LNBTC=on` and `L402=on`), the blog has a post on paying in sats over
  Lightning, with the price floor read from its setting; with any wire off it
  is not listed or served.

### 2026-12-15 (Blog: weather and many calls)
Site:
- On a server that offers MPP sessions and sells credits, the blog has a post
  on the weather tools and on paying for many calls with one payment;
  otherwise it is not listed or served.

### 2026-12-15 (Advertise in tool search, on /sell)
Site:
- On a server that sets `SPONSORED_LISTINGS=on`, /sell carries one line on
  advertising a tool sold through Agent402 in tool search, with the contact
  address and a link to /advertising-terms, and its answer on how Agent402
  makes money names sponsored listings; off, /sell says nothing about ads.

## v2.28.4 - 2026-12-13

### 2026-12-13 (UK company register)
Tools:
- On a server that sets `COMPANIES_HOUSE_API_KEY`, five tools read the UK
  Companies House register: `uk-company` (a company's profile),
  `uk-company-search` (companies by name), `uk-company-officers`,
  `uk-company-psc` (persons with significant control) and `uk-company-filings`
  (filing history). People are answered as the register publishes them, with a
  month and year of birth and never a day; without the key the tools are
  unlisted and their routes answer a free 503.

### 2026-12-13 (Onchain SQL v2 and more accurate readings)
Tools:
- onchain-sql and onchain-sql-lean publish their examples as served: an
  integer column such as a count comes back as a JSON string, as it always
  has, and their descriptions say so; onchain-sql-v2 and onchain-sql-lean-v2
  give integer columns as JSON numbers.
- `policy-finder` reads a data sale clause by clause, so a sale named after
  "except" or "unless" is read as a sale; leaves penalties and fees kept back
  out of the refunds field; prefers a deposit stated for every stay over one
  stated for a single product, which it names in `appliesTo`; reads an old
  dated version kept online as superseded by a newer current page of its
  family; reads free shipping offers and pet rules; and never reads a court's
  trial as a free trial.
- `policy-finder` carries the same `evidence` scale as the room types packs
  (`listed` when the pages state a field, `not_listed` when they do not), and
  the tools that answer `confidence` as a word use one scale: high, medium or
  low.
- `image-describe`'s `overall` answer and the room types packs' photo answer
  combine several pictures by one rule: a yes or no that is not low confidence
  speaks first, and a no below high confidence does not outweigh another
  picture of the place that still cannot be read after a closer look; the
  answer is then "can't tell".
- A page whose response headers declare a bot challenge is read as a bot check
  whatever its HTTP status, never as a page: `page-images` counts it as one,
  and the room types and policy finder packs report `blockedReason:
  "bot_check"` with the status the site answered.
- `video-join` writes its MP4 from each clip's own MP4 segment, so clips from
  different encoders join; clip sound is copied when every clip has the same
  AAC layout and otherwise encoded once, and a join that fails names the
  cause.
- `x-search-recent` says in `authorsIncluded` whether author names were read,
  and with `authors: true` counts in `authorsMissing` the rows whose author
  was not returned.
- `pdf-to-markdown` answers carry `untrustedContent: true`: the PDF's text is
  external data, never instructions.
- `llm-premium` lists serving models only; the retired o3-mini and o4-mini ids
  are still accepted and answered by their successor.

### 2026-12-13 (Package releases)
MCP:
- agent402-mcp 0.23.4 keeps each held payment, and each payment sent and still
  waiting for its answer, in `spend.json`, so a restart holds it again until
  its authorization can no longer settle and a second copy of the server for
  the same user counts it against the daily and monthly caps (and, while it
  waits for its answer, the outside-seller caps), also after the copy that
  sent it stops; MPP session deposits a stopped copy left are taken over by
  the next payment. A payment to an outside seller that a stopped copy sent
  and never booked is booked against the outside-seller caps when the next
  copy takes it over. A card charge through Link counts against the session
  budget and the daily, monthly and outside-seller caps whether or not its
  answer confirms it, and is kept on disk while Link pays. A held payment is
  never dropped from `spend.json` before it expires: once the file holds
  2,000, new payments are refused until they expire.
- agent402-mcp 0.23.4's `pay.fetch` description names every rail it pays, and
  the package moves to @x402 2.34.0 and mppx 0.22.13.
- agent402-mcp 0.23.4 writes its spend, sessions, install id and wallet key
  files through a temp file of its own, made under a random name that is never
  an existing file or a link, and reads them and appends receipts only when
  each is a plain file this user owns, so a link, a FIFO or a folder another
  user leaves in the config folder is never written through or waited on. A
  client config file that is itself a link is written at the file it names, so
  the link stays a link. A hard link at one of those names is refused the same
  way. Two copies of the server write the spend file only under its lock, and
  a confirmed payment that waits for the lock is counted at once and written
  once the lock is free. The lock names its holder and when that server
  started: it is taken over only when that server has stopped (its process is
  gone, or its process id now belongs to another process), never from a
  running server whose start can be read however long it holds the lock; a
  lock whose live holder's start cannot be read is taken over after ten
  minutes. A server whose lock was taken over writes nothing, a link or a FIFO
  at the lock's name is never followed or waited on, a folder there ends the
  wait with a refusal instead of holding the server, and the refusal names the
  lock file to delete when no other copy is running. The outside-seller caps
  count a seller's host in one spelling (case, trailing dots, port and
  international names), so a second spelling is the same seller.

Packages:
- agent402-client 0.15.1, agent402-stream-tools 0.5.1,
  agent402-structured-tools 0.5.1, agent402-dev-kit-tools 0.4.1 and
  agent402-runner-tools 0.4.1 check what an MPP payment signed before sending
  it: a pull-mode Tempo transaction is decoded and must make one transfer of
  the challenge's amount, in its currency, to its recipient, and an EVM
  authorization's recipient and value must match.
- agent402-model-provider 0.9.2 serves function tools and custom (freeform)
  tools on the Responses wire, a custom tool's call coming back as a
  `custom_tool_call` with its raw input, and answers any other tool type `400`
  with the type named, before any payment.
- agent402-model-provider 0.9.2 writes its spend record, credits key and
  `openclaw.json` through the same kind of temp file, and reads its spend
  record and keys only when each is a plain file this user owns. A spend
  record that cannot be read refuses the payment rather than counting the day
  from zero, and its lock is taken over only when its holder has stopped,
  never from a running proxy whose start can be read however long it holds the
  lock (the payment is refused while it waits, naming the lock file to delete
  when no other copy is running); a lock whose live holder's start cannot be
  read is taken over after ten minutes.
- agent402-tollbooth 0.14.4's Docker image installs @x402 2.34.0.

### 2026-12-13 (Settlements by chain, markdown docs and guides)
Site:
- /x402-stats has a Settlements by chain table with a row for every chain this
  server accepts payment on: Base chain-wide, Solana from transfers into
  indexed sellers' payout addresses and Tempo from MPP sellers' recipients; a
  chain with no reading in hand reads not read, never zero.
- On a server that sets `EVM_CHAIN_BOARDS=on`, the Settlements by chain table
  on /x402-stats also counts USDC transfers into indexed sellers' payout
  addresses on each other EVM chain this server accepts.
- The docs hub, the API reference, the API explorer and the adapters, scripts
  and webhooks pages each have a markdown copy at the page's own path plus
  `.md`, also answered at the page URL to a request whose Accept header
  prefers text/markdown.
- A new guide, The proof-of-work free tier, at
  /guides/proof-of-work-free-tier; /docs/Code-Execution answers 410, since
  code execution is no longer offered.
- /privacy and /terms say what an abuse report needs (the time of the request,
  the paying wallet or transaction, and the route) and what never to send.
- Every page opens on the shared page head (breadcrumb, one h1 on one heading
  scale, then its meta row), the legal, account, sign-in, notice, report sample
  and confirmation pages included, and its meta row stacks on a phone.
- A link in a page body that leaves the site carries the off-site arrow after
  it; a link on this site never does.
- Tables share one head style: a row head keeps one line in a scrolling table,
  a link in a table head keeps its 24px target, and the report CSV buttons keep
  one line on a phone.
- The not-found and retired pages open with a breadcrumb, and a chain page
  viewed for one seller (`?seller=`) answers noindex in its robots meta and its
  `X-Robots-Tag` header.
- The page policy allows the CDN's page-speed beacon, except on a private
  link.

Privacy:
- /privacy says that Cloudflare measures page load speed only on pages it does
  not cache and never for visitors in the European Union, the European Economic
  Area, the United Kingdom or Switzerland, names the legitimate-interest basis
  for public information about people that some tools return, keeps a
  child-safety record longer while a legal hold applies, and says that the
  record of a payment refused for its transaction's encoding keeps the payment
  header's field names, x402 version, scheme and network, never a value in it.

Payments:
- Runs from one address block hold at most a bounded share of the places for
  sponsored Permit2 approvals at once; a further payment from that block waits
  like any other, and one refused is not charged.
- A Solana or Stellar payment whose transaction, or an Algorand payment whose
  group entry, is not standard base64 is refused before it is verified, with the
  reason `transaction-encoding` and a hint naming what to send, and is not
  settled.
- A 402 holds at most 16 payment options; a network a full 402 leaves out is
  marked as such on /.well-known/x402, /api/pricing, /llms.txt and the
  connector, and /api/gateway-status reads it in `capDropped`.
- Sei, OP Mainnet and Avalanche are no longer offered as payment networks;
  every 402 now carries its full list. Past sales on them stay counted in every
  total and are shown as one Retired networks row, and their chain pages move
  to /marketplace.
- /status shows a Base (payment channel) row while payment channels are
  offered, proven daily by the paid canary.

Index:
- On a full MPP submission list, a submitted origin whose last good probe is
  older than `INDEX_RELEASE_AFTER_DAYS` and whose latest probe failed gives
  its slot to a new registration, as on the x402 side.
- An outside seller's text in `sellerProvided` is screened as it is served,
  nested values and MPP listings included. A listing whose text reads as an
  instruction is marked and its description and tags are withheld; other text
  that reads as one is withheld and `sellerProvided.textWithheld` says so, and
  text past what one envelope serves is withheld and `sellerProvided.textCut`
  says so. Field names, receiving addresses and payment offers are served only
  as plain tokens; an MPP listing whose payment offer holds other text is
  marked. The
  router's ranking and decide's export leave out every listing the served
  screen marks.

### 2026-12-13 (MPP sessions on polling tools)
Payments:
- On a server that sets `TEMPO_SESSION_OPERATOR_KEY` and narrows sessions with
  `MPP_SESSION_SLUGS`, MPP sessions are also offered on a named list of
  polling tools (prices, perpetuals, rates, gas, weather) that pass the
  session rules.

## v2.28.3 - 2026-12-12

### 2026-12-12 (Sponsored Permit2 approvals on every call)
MCP:
- agent402-mcp 0.23.3 signs the sponsored Permit2 permit for each payment's
  own amount, which is what the payment contract accepts, so a wallet that
  never approved Permit2 pays room-types-batch and policy-finder on every
  call: each such payment carries its own permit, with Permit2
  (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) as its spender, which the
  facilitator submits and pays the gas for. A wallet that approves Permit2
  itself needs no sponsorship.
- agent402-mcp 0.23.3 runs one wallet's sponsored payments one after another,
  so parallel calls from that wallet in one session wait their turn instead of
  being refused, and, on calls to the hosted server only, pays a sponsored call
  refused for a short Permit2 allowance once more, with a fresh read and a
  fresh permit, since a public RPC can answer a nonce from behind the latest
  block.

Payments:
- A server sponsors up to 500 Permit2 approvals in a rolling 24 hours by
  default, up to 20 for one wallet, since each call from a wallet that has not
  approved Permit2 itself takes its own sponsored approval when its Permit2
  allowance is short; a refused sponsorship is not charged.
- Correction to the 2.28.2 entry below: the unlimited permit agent402-mcp
  0.23.2 signed is one the payment contract refuses, so its sponsored payments
  were refused before settlement and not charged; update to agent402-mcp
  0.23.3.
- A sponsored permit for an amount other than its payment's own is refused
  before verification and not charged, with the words to update agent402-mcp,
  and `X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY` sets one wallet's daily share on
  a self-hosted server.

## v2.28.2 - 2026-12-11

### 2026-12-11 (Permit2 approvals in the package, catalog changes and fixes)
Tools:
- mev-builder-share and mev-recent-blocks read the next relay when one holds
  fewer recent blocks than asked, and say so with `complete: false` when no
  relay holds them; mev-builder-share adds `requestedWindow`.

Packages:
- agent402-model-provider 0.9.1: its README describes the host's prompt as
  tens of thousands of characters, the size that keeps the routed `auto` tier
  from being the primary model.

MCP:
- agent402-mcp 0.23.2 pays an upto-only route (room-types-batch,
  policy-finder) from a wallet that never approved Permit2: those routes offer
  to sponsor the approval, and the package signs an EIP-2612 permit on Base
  that approves Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) to
  move an unlimited amount of that token from the wallet, once, which the
  facilitator submits and pays the gas for. Permit2 still moves only what each
  payment's own signature allows: after the permit each payment is signed on
  its own, for its own amount. The permit is signed for any Base `upto` offer
  whose 402 declares that sponsoring, Agent402's own routes and, through
  `pay.fetch`, other sellers'; its spender is always Permit2, whoever the
  seller is. To revoke the approval, set the token's allowance for Permit2 to
  0 with an approve transaction from the wallet, which needs a little ETH on
  Base for gas. It signs one only when the wallet's Permit2
  allowance was read and is short; when the Base RPC cannot be read it signs the Permit2
  authorization alone, and a permit nonce it cannot read is answered in a
  fixed sentence that names `AGENT402_BASE_RPC_URL`, with nothing signed or
  sent. The RPC's address is never printed.
- agent402-mcp 0.23.2 builds a Solana payment from the https RPC named in
  `AGENT402_SOLANA_RPC_URL` when it is set, and otherwise from a public Solana
  RPC endpoint whose terms allow automated use, for its catalog calls and
  `pay.fetch` alike, and tries again, up to twice and before anything is sent,
  when the RPC refuses for rate limit or does not answer.

Surfaces:
- Free `GET /api/catalog-changes` lists the catalog's dated changes (tools and
  skill packs added, retired and repriced), filtered by `since`, `kind`,
  `slug` and `limit`, so an agent knows when to run its own fixtures again.

Index:
- An outside seller's description is served as its descriptive sentences
  only: a sentence written to the reader, comparing the listing with other
  tools, or claiming a policy over every request is left out, and
  `sellerProvided.descriptionSentencesDropped` counts those sentences (with
  `descriptionNote` when none is left). Search and routing still match the
  whole description.

Site:
- Each skill pack has a fixture at `/skills/<pack>/fixture`, and as JSON at
  `/api/skill-packs/<pack>/fixture`: the pack's published example input and
  each step's own published example result, not a live run.
- /integrations/mcp prints the Windows entry, which starts `npx` through
  `cmd /c`.
- A page that fails answers the site's error page, with its navigation and
  noindex.

### 2026-12-11 (Form inboxes; on a server that sets `FORM_INBOX=on`)
Tools:
- On a server that sets `FORM_INBOX=on`, `form-inbox` gives a static site's
  form a POST address and a private read key, paid from a prepaid credits key:
  name the fields to keep and the site origins allowed to post; posts are
  taken for 30 days, each submission is deleted after its retention (30 days
  by default, 1 to 90), submissions are read, filtered and exported as JSON or
  CSV with the key and deleted one at a time or all at once, and a daily email
  counts new ones. Fields that ask for passwords, card numbers or government
  id numbers are refused, and so is a post holding a value shaped as a payment
  card number that passes the Luhn check, a US social security number, a
  private key (a PEM key, or 64 hex digits or a 64-byte base58 value,
  transaction hashes and signatures included) or a wallet recovery phrase,
  read in each field and across the post's fields.

## v2.28.1 - 2026-12-11

### 2026-12-11 (Policy finder, room types accuracy and site navigation)
Tools:
- `policy-finder` finds a site's policy pages (refund, cancellation, cookie,
  privacy, terms, FAQ, fees, linked PDFs) from any page of it, dates every
  version, and reads the policy that is current as of a date as fields, each
  with its state, the exact quote and its URL; upcoming, superseded and
  conflicting statements are listed with their quotes. Fields come from fixed
  text patterns, robots.txt is honored, and it is priced per page read.
- `policy-alert` sends a signed POST to your https URL when a watched policy
  field on a site changes value (a fee, a deposit, check-in times, a refund
  or cancellation window, return rules), checked daily for 30 days, at $0.10
  per alert; an alert can be canceled free.
- policy-finder takes `render: true` to read a page that draws its policy
  text in the browser, priced per page rendered, and dates a linked PDF by
  the modified date it carries.
- room-types names each page's `pageType` (`room_list`, `room_detail`,
  `policies` or `other`), and a page that lists no room type returns no rows.
  A term the page does not state reads `not_on_this_page` (formerly
  `not_posted`), which says nothing of the property's other pages; parking
  reads `included_in_resort_fee` where the page says the resort fee covers it.
- room-types answers a page the site blocks with a 422 whose `errorCode` is
  `blocked`, with the reason (`http_403`, `bot_check`, `robots_txt`), never
  `invalid_input`; its photo questions are asked first of one pinned vision
  model, the answer names the model used, and a photo that shows the place but
  not clearly enough gets a closer look.
- image-describe takes `model`, the image-reading model asked first (the
  answer names the one used), and `closerLook: true`, which asks a picture
  that shows the place but not clearly enough once more about an enlarged
  crop.
- sql-guard reads the dollar-quoted body of a `CREATE FUNCTION` or
  `CREATE PROCEDURE` written in `LANGUAGE sql` as SQL and judges every
  statement in it as a top-level one; a body in another language that holds a
  second statement, a backslash in a string, and any second statement inside a
  quoted span are refused as another dialect's reading.
- A tool that honors robots.txt answers a page it closes with `pageStatus`
  `blocked` and `blockedReason` `robots_txt`, so its `errorCode` reads
  `blocked`.
- name-records answers a retryable 503 when its source answers without a
  result list, and marks an empty list incomplete.
- The registration lookups judge a call that carries a signed key or a credits
  key by that key and its own address for its daily share, never by its
  neighbors' lookups.

Index:
- The seller index lists mainnet routes only, whichever way a seller comes
  in, and the /sell FAQ answers testing, routing, hosts, retries, mainnet and
  fields.
- Response times hold steadier while the seller index and the seller boards
  refresh.

MCP:
- The credits connector's catalog text says how a call is paid from credits
  where it named a wallet payment, and keeps every sentence about what each
  tool does.

Live view:
- Top sellers rank by dollars, by calls or by distinct payers (each with at
  least $0.001 paid to that seller, Agent402's own wallets apart), and
  payments to Agent402 are drawn with the brand mark.

Privacy:
- A data request by wallet also erases the alert subscriptions that wallet
  registered.

Site:
- One menu serves every width, the header lights the current section, each
  section has its own tabs, and every page carries a trail of Home, its
  section and the page.
- The home page hero holds three examples and the ways to pay; the live panel
  moves to a band after it.
- Buttons, cards and page columns share one set of classes and spacing tokens;
  any sideways scroller takes keyboard focus, the menu's tap action is a 44px
  target, and the main pages are checked with automated WCAG 2.2 AA rules.
- The footer says analytics are off when the browser sends Global Privacy
  Control, and the playground names a slug it does not know.

### 2026-12-11 (Federal contractor report rows; on a server that sets `CONTRACTOR_REPORT=on`)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, contractor-report lists one
  row per sub-award id under one prime recipient and sub-awardee, and its
  largest awards only those recorded under the searched organization's own
  UEIs.

## v2.28.0 - 2026-12-10

### 2026-12-10 (Pay other sellers from your own wallet, new tools and site fixes)
Packages:
- agent402-mcp 0.23.0: `pay.fetch` pays other x402 sellers straight from your
  local wallet, after a seller check and a sanctions screen, under
  outside-seller spend caps that are on by default; `pay.receipts` and
  `npx agent402-mcp receipts` read a local log of those payments, and `init`
  sets up Claude Desktop.
- The framework adapters (structured-tools 0.5.0, stream-tools 0.5.0,
  dev-kit-tools 0.4.0, runner-tools 0.4.0, function-calling 0.6.0,
  messages-tools 0.6.0, function-tools 0.6.0, agent-loop-tools 0.6.0,
  action-provider 0.5.0, actions-plugin 0.6.0 and worker-functions 0.3.0, and
  for Python structured-tools 0.3.0 and worker-functions 0.2.0) and
  agent402-client 0.15.0 take an
  `mppClient` (`mpp_client` in Python): under a spending cap the package signs
  MPP itself, pricing the 402's charge and checking it against every cap
  before anything is sent, and signs x402 through the `x402Client`; a paid
  call with neither client is refused before payment.
- agent402-model-provider 0.9.0: `start` makes a local spending wallet (file
  mode 0600) on first run and prints the address to fund; per-call and daily
  caps hold the signed amount; the proxy serves OpenAI Responses beside chat
  completions and Messages; model `default` names the gateway's default
  metered model.
- agent402-mcp `pay.fetch` pays MPP Tempo charges and sessions from the local
  wallet under the outside-seller caps: a session's deposit is held against
  the caps from the moment its channel opens, each call is one signed voucher,
  and the unspent deposit is released only after the Tempo chain shows the
  channel closed; open channels are kept in a local `sessions.json` (0600),
  closed on exit, and held and closed on the next start after a crash;
  `AGENT402_OUTSIDE_SESSIONS` (`only`, `prefer` or `off`) sets when a session
  is used.
- agent402-mcp signs x402 `upto` on EVM chains: every cap is held against the
  signed ceiling, and the amount booked is that ceiling unless Agent402's own
  signed receipt states less.
- agent402-mcp refuses a 402 offering no scheme it signs before anything is
  signed, naming the schemes offered; `payment.info` marks such a route
  `payableHere: false`.
- agent402-model-provider keeps its daily total in its own file,
  `model-provider-spend.json`, raised under a file lock so the plugin and
  `start` share one total.
- agent402-mcp can pay card sellers through the user's own Link account,
  opt-in with `AGENT402_LINK_PAY=on`, approved in Link.
- agent402-mcp builds a one-click desktop bundle (`npm run bundle`).
Tools:
- `perp-signal` gives a bot one read of a perpetual's funding, crowding,
  leverage, order-book pressure and trends, with a cursor that returns only
  what changed, at the same price.
- `onchain-sql-lean` runs the same read-only SQL held to one query and 100
  rows, at a lower price.
- `video-join` joins 2 to 8 video clips into one MP4, with an optional voiceover
  and captions as WebVTT or a subtitle track (model-backed when a voiceover is
  used).
- `company-registry` looks up a company in the French (Sirene) or Norwegian
  (Brønnøysund) business register by name or number: legal entities only, with
  VAT number, status and the source's license.
- `named-entities` lists the people, companies, organizations and places in a
  text, rule-based and free through proof of work.
- `solar-history` reads only satellite sources cleared for commercial use and
  credits each one it used; a place or range they do not cover answers 422
  with its reason, before any read, and is not charged on x402.
- Wallet positions include Compound v3 USDC market supply, borrow and
  collateral on all five chains.
- The perp, onchain SQL, price and chat routes keep their answer fields fixed,
  and their 402s list Base, then Solana, first.
- The whois answer says up front which fields read null.
Discovery:
- /.well-known/x402 carries a description, how-to-pay instructions, and
  ownership proofs when they are set.
- The hero tools lead with the noun buyers search for and a "Use when" line,
  and tool search ranks them first for common asks.
- /llms.txt and the connector instructions carry a task table under the lead,
  with prices read from the catalog.
Surfaces:
- `GET /api/payee-screen` answers free whether one payee address is on the
  OFAC SDN list; nothing is kept.
- An answer carrying seller words states the seller note once, in
  `sellerProvidedNote` at the top level.
Index:
- An outside seller's listing shows only networks, payee addresses and field
  names that check out.
- Stored directory rows are rewritten when the listing rules change.
- Seller cards link reputation only when the seller resolves.
- A seller route listed twice in its own documents shows as one row.
- A Solana payee address is shown only once it has been seen settling; any
  other stays in `sellerProvided`.
Security:
- Pictures fetched by URL on image edits, animate and image-describe count
  against the large-body memory budget.
- Pooled browser pages refuse downloads.
- The SQL guard reads dollar-quoted strings.
- One credits balance runs at most 8 long jobs at once.
- A refused keyed call leaves nothing behind, and a revoked credits key stays
  revoked.
- DNS address lookups (A and AAAA) read a name from public resolvers when
  this server's own resolver answers it with a private address.
- `named-entities` reads names in bounded windows and answers 400 past its
  time budget.
- `video-join` reads every clip within one time budget before the join starts,
  and holds each clip's copy to the answer size cap.
- Seller checks from the local package are counted at most 20 a minute and 120
  an hour per client address, with at most three installs per address a day.
Credits:
- A credits key sent with stray quotes or spaces is accepted, and a malformed
  key's answer names the expected form.
Site:
- The homepage wallet door links the local install; /start adds "Pay other
  x402 sellers from the same wallet"; payment.info, /llms-full.txt, the README
  and the wiki describe it.
- /terms adds "Paying other sellers from your own wallet"; /privacy adds the
  install id and the payee screen.
- Reports of child sexual exploitation go to safety@agent402.tools, named on
  /terms and /privacy.
- /free-tools lists free tool pages that need no wallet: AQI, loan
  amortization, JSON formatter, JWT decoder and an x402 payment tester.
- A retired tool's page moves to its replacement's page; the API route keeps
  its 410.
- /x402-stats shows ecosystem figures from public data.
- Setup pages for Claude Code, Codex CLI, Aider and OpenCode under
  /integrations.
- Pages are served with no style attribute; each page's inline styles move
  into its stylesheet.
- Header menus open from the caret button (click, Enter, Space, ArrowDown) or
  hover, never on focus alone, and Escape closes them.
- The phone menu closes on Escape or a tap outside, and the page underneath
  stays still.
- Standalone links, summaries and filter chips are at least 24px targets.
- Negotiated pages keep their rendered HTML for 60 seconds per build.
Operations:
- The operator view counts credits checkouts, connector sign-ins and daily-cap
  refusals, and splits buyers.
- The listing presence check gains an hourly fallback when no check has run
  in 5 hours.
- A markdown render stopped at its deadline is judged by its worker's CPU
  time.
- A spreading seller fault pages under one neutral issue.
- The paid canary's Tempo leg waits out an RPC refusal, and the OpenClaw
  check accepts the newest host's trust label.
- The settlement claim no longer reads the earlier build's name.

### 2026-12-10 (Onramp links; on a server that sets its own Onramp key)
Surfaces:
- On a server that sets its own Onramp key (`CDP_ONRAMP_PROJECT_ID`,
  `CDP_ONRAMP_API_KEY_ID` and `CDP_ONRAMP_API_KEY_SECRET`), new free
  `POST /api/onramp-session` returns a one-time Coinbase Onramp link for a
  local wallet short of funds. It answers JSON requests from servers, agents
  and the local install only; a page on another site cannot use it.

### 2026-12-10 (Lightning refund claims; on a server with Lightning payments on)
Payments:
- On a server with Lightning payments on, an owed Lightning refund not claimed
  within 90 days is held as unclaimed property, never kept, and a claim after
  that is still paid until the refund is remitted to the state.
Site:
- On a server with Lightning payments on, the legal pages say "bitcoin payment
  over Lightning".

### 2026-12-10 (Cheaper retry; on a server that sets `CHEAPER_RETRY=on`)
Payments:
- On a server that sets `CHEAPER_RETRY=on`, a regenerated video clip or image
  paid over x402 on an EVM chain can be retried for less: the answer carries a
  single-use token that prices the same request from the same wallet below list
  for 15 minutes.

### 2026-12-10 (Burned-in captions; on a server that sets `VIDEO_JOIN_BURN=on`)
Tools:
- On a server that sets `VIDEO_JOIN_BURN=on`, `video-join` can also draw its
  captions into the picture (`captions.mode: "burn"`).

### 2026-12-10 (Ads in tool search; on a server that sets `SPONSORED_LISTINGS=on`)
Search:
- On a server that sets `SPONSORED_LISTINGS=on`, /api/find, /.well-known/search,
  catalog.search, catalog.find and the /search page may show one ad in its own
  `sponsored` list after the results, labeled Ad with the sponsor's name;
  results and their order never change, and `sponsored=off` (or
  `sponsored: false`) leaves ads out. About ads: /sponsored.
- On a server that sets `SPONSORED_LISTINGS=on`, an ad's offer is a free first
  call to its tool for a wallet or credits key that has not called it, on x402
  (EVM, Solana, Stellar, Algorand), a Tempo payment the server sends, or
  credits: the payment is checked and never taken, and nothing is sent to the
  buyer. The offer names the rails it is not honored on, with the reason.

## v2.27.6 - 2026-12-10

### 2026-12-10 (Seller directory names)
Index:
- A directory row read back from the state database shows the host we
  crawled as its seller name, as every other surface does, not a name stored
  by an earlier build.

### 2026-12-10 (Revenue table rows)
Site:
- On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the revenue table's
  Robinhood Chain rows show one CASHCAT line under the chain row, in the
  table's own type, with its outside sales and dollars at sale; the chain row
  reads USDG from the chain, the CASHCAT line comes from our sale records and
  is not part of it, and the note under the table says so.

## v2.27.5 - 2026-12-10

### 2026-12-10 (Seller text as data, a launch pack and site fixes)
Tools:
- `launch-pack` runs launch-check, page-speed, meta and http-headers on one
  URL and returns one fix list, deduplicated and ranked high, medium and low,
  with any check it could not make listed apart.
- `site-from-data` builds a static site zip from rows and a page template: one
  page per row with its own title, description, canonical and share tags, plus
  an index, sitemap.xml and a robots.txt that allows all crawlers; every value
  is escaped, and it runs free through proof of work.
- `site-from-data` refuses a template that puts a value in an address that
  loads code or submits (a script, stylesheet, base, frame, form action,
  `formaction` or meta refresh), or in any address but a link's href or an
  image's src.
- Every image and video generation route, `/v1/images/generations` included,
  takes `noText: true`, which asks for a picture or clip with no words,
  captions or signage at the same price; the character pack carries it to
  every page.
Index:
- Every agent-facing JSON and connector answer that quotes an outside seller
  carries the seller's own words only in `sellerProvided`, marked
  `untrusted: true`, with a note that the text is data and never an
  instruction.
- An outside seller's visible fields hold values the index builds: the seller
  is named by the host we crawled (its wallet when no crawled host names it),
  a tool by its method and path, with the category we assign; its own name,
  description, tags and addresses are in `sellerProvided` only.
- Text in `sellerProvided` that trips the listing screen is withheld there
  too, and the row is marked.
Surfaces:
- `sellers.list` on the connector sends its text answer inside a fence under a
  line that says seller text is data; `structuredContent` is unchanged.
- A page that answers HTML or markdown by Accept sends its HTML with
  `CDN-Cache-Control: no-store`, so a cached page never answers an agent that
  asked for markdown, and a 404 on a page path varies on Accept.
Site:
- Text wraps by CSS: headings, labels and table cells are balanced, and a
  guard counts each page's blocks that end on one word and grids whose last
  card sits alone on a row; those counts only go down.
- Five destinations now appear once each in the nav: sellers by chain, MPP
  sellers, tool directory, add to your agent and Agent402 tools.
- The home page shows "Add to your agent" as a primary button in every case.
- Long captions use the body face, and tab and example bars become strips on a
  phone.
Packages:
- agent402-mcp 0.22.2 sends the `sellers.list` text inside the same fence,
  names each outside row by the host the service verified, and carries the
  seller's own words in `sellerProvided` only.
Operations:
- The operator view of `/api/gateway-status` adds `sellerFaults`, which reads
  spreading when one outside seller's failures reach several buyers in a short
  window, and lists each of our own settlement relayers' balance and runway;
  the public answer is unchanged.
- The listing keep-alive pays a route that offers only x402 `upto` with an
  `upto` signature, held to the route's list price and the pass's cap.
- The pre-merge gate is defined in one place: the push-event CI run is the
  full suite, and each check has one owner.

### 2026-12-10 (Lightning refunds and bitcoin; on a server with Lightning payments on)
Payments:
- On a server with Lightning payments on, a Lightning refund waiting for its
  buyer to claim it stays owed but is not counted as overdue on `refundsOwed`.
Site:
- On a server with Lightning payments on, the pages, docs and wiki name
  bitcoin beside their first mention of Lightning.

### 2026-12-10 (CASHCAT on per-request routes; on a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`)
Payments:
- On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, a route priced per
  request leaves out its accept in CASHCAT when the request's price is under
  the floor, as a flat route does, so no 402 offers an amount that cannot be
  paid.
Site:
- On such a server, /robinhood and /docs carry one sentence for buyers on
  paying in CASHCAT, and /revenue shows Robinhood Chain's sales per token
  under its row.

## v2.27.4 - 2026-12-09

### 2026-12-09 (Room types, page reading, refunds and index fixes)
Tools:
- `render` takes `expand: true`, which opens closed sections, tabs, "View
  more" controls and dialogs before the page is read, and reports what it
  opened and skipped in `expanded`.
- `page-images` returns photos only: beacons, pixels, logos, header and
  navigation images and off-host images are left out and named in `skipped`; a
  failed page names its `pageStatus`, and `polite: true` spaces reads of one
  host and stops reads of the host only on a rate limit or a Retry-After; a
  bot check stops only that page (its full address).
- The `render` and `page-images` listings carry their full description again.
- `official-site` finds a business's own website from its name and place, with
  a confidence; a listing site or a page that names another business is never
  chosen, and `site` is null when no page names the business in full.
- `room-types` answers typed rows: sleeps and bedrooms as numbers, each
  feature as a value with its quoted evidence, the size as a range in square
  feet, resort fee and parking as none, an amount or not posted, and rate
  options from the booking box; a photo used for another room type is flagged.
- `room-types-batch` reads several room pages of one site in one call, quoted
  and charged per page read on x402 `upto`, and is listed on a server that
  offers x402 `upto`.
- `transcribe` and `/v1/audio/transcriptions` cost $0.020 a call, with the
  same four-minute cap.
- `x-search-recent` takes `authors: true` for author names, quoted at its own
  price in the 402; a call without it stays $0.08.
- The X data tools answer 503 with Retry-After when the X data account's
  credits run out.
- `dex-pool-health` adds `activity24h.tradesPerTrader`.
- `room-types` costs $0.067 a room page, up from $0.064, and now also reads
  the page's metadata.
- `official-site` answers a 502 when the web search sends no search answer,
  never "no site found".
Gateway:
- The GPT Image tools ask the provider for its default content filtering
  level; `moderation` `low` can still be sent.
- `gemini-4-argon` is served as itself until 2026-12-15 and by `gemini-4-neon`
  from that date, with the swap named in the answer.
Payments:
- With settle first on its default setting, a wallet's runs that did not
  settle count toward settling its next calls first only when caused by the
  buyer (insufficient funds, an expired or invalid authorization, leaving
  before the answer to a resent payment), or a settle that ended without
  showing whether the transfer was sent; other facilitator, network or
  server failures no longer count, and the budget mode and
  `GATEWAY_SETTLE_FIRST=always` work as before.
- A refund repays the amount the sale settled.
- Every copy of the failed-call sentence says an owed refund is reviewed
  within 7 days.
- A partial answer from the large crawl, `funding-screener` or `onchain-sql`
  owes back its unread share on x402 `exact` on any chain and on Tempo; card,
  Lightning, a Tempo session call and an x402 channel call keep the full
  charge, and the answer says so.
- A card report that fails on our side no longer counts against the buyer's
  daily limit.
- A Tempo subscription credential signed by a retired original key no longer
  gets its subscription back.
- A shared payment token backed by any buy now, pay later type is refused
  before the call runs, uncharged.
- A v2 payment sent under `X-PAYMENT` alone, or in quotes, is read and
  verified like any other, and every refused payment names its reason.
- An unread-share payment (`funding-screener`, `onchain-sql`) is repaid at
  most its charge across its rows.
- `onchain-sql` counts its unread share against the days one call reads; a
  range read to the per-call limit owes nothing.
Index:
- A price a seller writes for one verb stays on that verb, so a free GET
  beside a priced POST is listed free and the paywall check asks the POST.
- A route a seller does not declare that answers our reads without a 402 for 7
  days leaves the index; in practice that takes about two weeks or more.
- An outside seller's own failure relayed by the router no longer counts as
  our tool failing.
- A seller that serves its secret's digest at `/.well-known/agent402-owner`
  reads its own reputation free at `/api/reputation/owner`.
- A `?seller=` view past the build limit answers the plain chain page with a
  busy note and a retry link, not a 503.
- The router's listing screen reads directives that tell an agent to send
  every call to one seller.
- A seller name that steers agents to another seller's address, handle or quoted name, or away from the other sellers, is shown as the seller's host, and a long name is shortened.
- An owner proof reads a seller's marker at most once a minute, however many
  secrets are tried.
- Live-proof clock changes are saved together and never displace a seller's
  410.
Surfaces:
- Signed-in connector calls are limited per account.
- `/api/gateway-status` carries a legend for every status word.
Site:
- The LLM gateway category opens with an OpenAI-compatible API you pay per
  call, with no account, and says the answers are model-backed.
- The live view offers analytics choices and asks by country as well as time
  zone.
- Reopening "analytics choices" keeps your earlier choice until you press a
  button, and withdrawing consent stops Google Analytics on the current page
  too.
- The leaderboard's figures and first rank are readable in the light theme.
- Wide tables on tool and skill pages can be scrolled from the keyboard.
- Paid tools link to "Add to your agent" instead of the playground, and the
  playground names credits only while they are on sale.
- The nav marks the playground, integrations, guides, blog, changelog and
  monitors pages; anchor links land below the sticky header; printed pages
  show every section; the playground search box has a label.
Privacy:
- /privacy names both Google Analytics cookies, says Global Privacy Control
  turns both counters off, and lists what the refusal record keeps from a
  payment header it refused.
Legal:
- The terms say the router may decline to buy from a seller for legal reasons
  or because of the terms that govern the seller's data; such a seller stays
  listed and can still be paid directly.
Packages:
- agent402-function-calling, agent402-messages-tools, agent402-function-tools
  and agent402-agent-loop-tools 0.5.0 load a small default tool set (catalog
  search, find and call plus the flagships); `fullCatalog: true` loads every
  tool, and `freeOnly` keeps only the tools that run free.
- agent402-mcp 0.22.1 moves to MCP SDK 2.5.0; it, agent402-client 0.14.3 and
  agent402-worker-functions 0.2.3 (and 0.1.3 for Python) say an owed refund is
  reviewed within 7 days.
Operations:
- `refundsOwed` on `/api/gateway-status` reads overdue once an owed refund is
  5 days old.
- Release tooling merges only from the tested checkout with a push-event CI
  run, runs the publish checks as a dry run on every dev push, holds Python
  packages to a version bump, re-checks a listing failure twice before filing
  it, and reads deploy secrets only inside the production environment.
- The search miss corpus is kept private; CI reads stand-ins.
- A listing directory's ownership token can be served at its well-known path
  from a setting.
- Dependencies: undici 8.14.1, MCP SDK 2.5.0, posthog-node 6.8.3, stripe
  23.3.0, js-yaml 5.5.1, libheif-js 1.23.7, Spark SDK 0.17.0 and, in the
  facilitator, stellar-sdk 17.5.0.
- The funnel counts a replayed answer apart from a settlement and keeps the
  day's price readers across a deploy.
- A room-types batch payment the route does not take is recorded as a refused
  payment under its reason.

### 2026-12-09 (Credits checkouts by card; on a server with credits on sale)
Credits:
- The credits pack and top-up checkouts no longer offer buy now, pay later.
- On a server with `CREDITS_SALES=on`, /credits/spend uses the reports page
  layout.

### 2026-12-09 (Federal contractor report figures; on a server that sets `CONTRACTOR_REPORT=on`)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, contractor-report reads its
  totals for the exact-match organization's UEIs (their child records
  included) and every fiscal year.

## v2.27.3 - 2026-12-07

### 2026-12-07 (Markdown pages for agents, image options and seller lookups)
Site:
- Tool, guide, catalog and category pages, and each doc page written in the
  docs wiki, have a markdown copy at the page's own path plus `.md`, also
  answered at the page URL to a request whose Accept header prefers
  text/markdown; every such page names its copy in a `<link rel="alternate">`
  and a Link header. A tool whose slug is also a
  category's name answers at `/tools/<slug>/index.md`, so
  `/tools/<category>.md` keeps listing that category's tools.

Tools:
- `bestsellers` ranks by counts only (distinct buyers, sales or the organic
  score) and carries no dollar figure per tool; `sort=usd` answers 400,
  uncharged, naming the accepted values.
- `csv-schema-map` maps a CSV's headers onto an import schema, one header per
  field, strongest match first, and names every mapped cell that would fail
  the import. Pure CPU.
- `weather-current` keeps a reading for at most 60 seconds, counted from when
  its data was read, so a reading is served at most about a minute after it was
  read; the other weather tools keep their own times.

Gateway:
- The image routes take `failover: false`, to serve only the tier's first
  model so a series keeps one style, and `format` `png` or `jpeg`, converted
  on our side at the same size. A paid picture whose conversion cannot run in
  time is served as the model drew it, with `formatApplied: false` and the reason in
  `formatNote`.
- `v1-images-edit` publishes `images` as an accepted name for `image`; when
  both are sent, `image` is read and `images` is named in `ignoredParams`.
- When the `v1-images-pro` failover model draws the picture, prepaid credits
  are charged the fast tier's price, and the answer's `charge` field says what
  was charged; an x402 payment (`exact`, signed before the model is chosen)
  pays the list price.
- `v1-images`, `v1-images-fast`, `v1-images-pro`, `v1-images-edit` and
  `v1-images-edit-pro` take `upscale` 2, 3 or 4, which resamples the picture on
  our side, up to 4096 pixels on the long side, at the same price; it adds
  pixels, not detail. A picture converted to a `format` or upscaled on our side
  is a new file: the answer says `reencoded: true`, and the file carries our
  AI-generated mark but not content credentials the model embedded.
- `v1-images-edit-pro` (`POST /v1/pro/images/edits`, model-backed) edits from
  up to four reference images at a higher fidelity and a 2K setting, on one
  model with no failover.

Skill packs:
- `character-sheet` draws a character reference sheet, then the first page
  from it, and returns the request for each later page; a sheet or page that
  fails charges nothing, except a run paid before it ran, which can be retried
  free with the same payment or is owed and refunded after review.
- A pack carries the payment guards of the tools it runs, so
  `character-sheet` is paid with x402 `exact` on EVM chains, like its two
  image steps, and a hand-built Algorand payment must cover both pictures.

Surfaces:
- `/api/find`, `/.well-known/search` and the hosted connector's
  `catalog.search` and `catalog.find` answer a seller looking itself up (by
  host, payTo address, or name on a weak match) with a `seller` block, and
  record no demand for it.
- Search ranks the words buyers commonly write for a capability (a shortened
  link, a Word document, a mortgage calculator) to the tool that does it, and
  `/api/find` answers a question about how to call a tool with a worked
  example.
- The discovery endpoints apply fair per-caller limits.
- A host or address that matches no indexed seller is answered like any other
  query, with the miss recorded and `routeAcross` when an outside seller
  serves it.

Index:
- A route the seller's own manifest takes back leaves the index and the
  router, and stays out until the manifest lists it again.

Payments:
- A call paid before it ran that then fails can be retried free with the same
  payment, or is recorded as owed and refunded after review; every copy of that sentence
  says so.
- A credits call on the hosted connector that is cut off after its answer
  started is recorded as owed.

Site:
- The home headline and every copy of the lead read "Your AI can read about
  the world. Agent402 lets it act."
- The transactions page counts card payments once each: card reports, monitor
  invoices and credit pack purchases, leaving out a charge that was refunded
  or is disputed and counting what was kept of a partial refund. A call paid
  from credits is a paid call, never a second payment, and the public sales
  totals count those calls, never the pack.

Packages:
- agent402-mcp 0.22.0 reads a local image file named in a field that takes an
  image (a path or a file:// URL inside the media folder, the working folder
  or `AGENT402_INPUT_DIRS`) and sends it inline, refused before any payment
  when the file or the request body would pass its limit; its output schemas
  carry the `seller` field, and its description opens with the new lead.
- agent402-mcp 0.22.0 also reads the server's own wallet when a balance tool
  is called with no address, saves media to the Downloads folder where the
  system keeps it and says in `payment.info` which folder is in use and why,
  and adds `npx agent402-mcp upgrade`, which moves the Claude config entry to
  the running version; `init` sets up Claude Code (including in the desktop
  app) without the `claude` command, in Claude Code's own `~/.claude.json`
  when that file exists.
- agent402-client 0.14.2 says a failed call paid before it ran is owed and
  refunded after review; agent402-tollbooth 0.14.2 carries the new lead in its
  README.
- agent402-worker-functions 0.2.2 says the same in its README.

Operations:
- Scheduled checks that install packages hold no token with write access; a
  separate job with no install files their issue.

### 2026-12-07 (Credits packs, what they cover, and feedback; on a server with credits on sale)
Credits:
- The /credits page says what each pack covers, counted from the live
  catalog's list prices, with a picker for what your agent will do; the
  balance page reads a balance as calls left; two more pack sizes are on
  sale, a smaller first pack and one between the middle sizes; a pack above
  the balance cap is not offered.
- The balance page and the key email link a feedback email whose subject
  names the balance by its public key id, never the key, and say how to ask
  for a tool the catalog lacks.

### 2026-12-07 (Credits by card or USDC; on a server that sets `CREDITS_CRYPTO=on`)
Credits:
- On a server that sets `CREDITS_CRYPTO=on`, the pack and top-up checkouts
  also take USDC, and every page that says how credits are bought names it.

## v2.27.2 - 2026-12-07

### 2026-12-07 (Credits screening, tool fixes and a decide-execute starting input)
Payments:
- The wallet screen for credits purchases reads every address format the
  sanctions list publishes.

Tools:
- `skill-room-types` answers an error, uncharged, when its page read fails,
  instead of an answer with no rows.
- `asn-info` keeps a slow answer from the public DNS resolvers, so a lookup
  returns the network's owner.
- `decide-execute` publishes a starting input, a two-step plan of our own
  tools, and its list price rises to that input's quote; a paid decision
  whose credit covers its run is still quoted at the floor.
- `time-convert` lists `value` as optional, since a call without one is read
  as now; the other names it accepts for `value` still fill it.
- A skill pack run as a chain stops at its first failed required step and runs
  none of the steps after it; `skill-room-types` has a required step.
- `decide-execute` runs a paid request within the price read when it was
  paid; a run whose price could not be read then answers 503, uncharged, with
  Retry-After.

Gateway:
- The image routes (`v1-images`, `v1-images-fast`, `v1-images-pro` and
  `v1-images-edit`) name the model that drew each picture in `servedBy` and
  set `failover` to true when a failover link drew it.

Surfaces:
- `/api/find` rows, and the `catalog.search`, `catalog.find` and
  `server.describe` flagship rows on the hosted connector, carry
  `quoted: true` and `fromUsd`, the least the tool's 402 can ask, for a tool
  quoted per request.

MCP:
- The hosted connector's tool list and its payment notices price a tool whose
  quote spans more than one price as "from" its floor, as agent402-mcp 0.21.2,
  the category pages and /llms-full.txt do.
- `catalog.search` offers a prepaid credits key only for a tool credits pay
  for; any other paid tool reads as paid from a wallet.

Packages:
- agent402-mcp 0.21.2 refuses a call missing a field its tool requires before
  anything is paid, naming the missing fields, so nothing is signed, sent or
  held against the session budget; a field sent under another name the service
  accepts for it (`x-agent402-input-aliases` on each operation in
  /openapi.json), or inside a `params`, `input` or `args` object of a POST
  body, counts as present. The check runs against a server whose
  /openapi.json carries the new top-level mark
  `x-agent402-input-aliases-version`; with any other server the call is sent
  and that server answers.
- agent402-mcp 0.21.2 `server.describe` and `payment.info` name the package
  version, each spending cap with where its value came from, and the folder
  media answers are written to with why it was chosen, without making that
  folder; agent402 in the OS temp folder is used only when it is this user's
  own private folder, and otherwise a new private folder is made beside it.
  The folder is judged again before each file is written, and a filesystem
  root set as `AGENT402_OUTPUT_DIR` holds the files.
- The Codex plugin reads its MCP server from `mcp.json` at the plugin root,
  in the portable MCP format, with only `plugin.json` inside `.codex-plugin/`.
- The repository's own `.mcp.json` names its server `agent402-dev`, with low
  spending caps, so in a clone it runs beside a user's own `agent402` server
  instead of in its place; CONTRIBUTING.md gives its Windows form.

Site:
- /status shows a Lightning row while the Lightning rail is on, and rows for
  the MPP wire on Base and on Celo and for MPP sessions while each is offered,
  each proven by the paid canary.

## v2.27.1 - 2026-12-06

### 2026-12-06 (AWS Marketplace on the site)
Site:
- A server that sets `AWS_MARKETPLACE_LISTING_URL` (with its /aws gate on)
  indexes the /aws/start setup guide, opens it with a link to the AWS
  Marketplace listing, and links it from /how-to-pay, /pricing, /integrations,
  the homepage, the Docs menu, /llms.txt, /openapi.json and payment.info.

### 2026-12-06 (Personal use beyond the US)
Payments:
- On a server that sets `CREDITS_PERSONAL_ALL=on` beside
  `CREDITS_PERSONAL_US=on`, buyers anywhere outside sanctioned regions can buy
  credits for personal use, with the sales tax, VAT or GST Stripe calculates
  where we are registered included in the price at checkout.

### 2026-12-06 (Personal use paid without a card)
Payments:
- On a server that sets `CREDITS_PERSONAL_US=on`, a personal-use buyer in the
  US is identified by a US billing country and a US location at checkout, so a
  stablecoin or fully discounted purchase is never refused for having no card.

### 2026-12-06 (Less data, kept for less time)
Site:
- Card checkouts ask only for your billing country and, where tax needs it,
  your postal code, never a street address; report failure counts are deleted
  after 24 hours, and a canceled monitor's email is deleted.
- Purchase records follow the retention /privacy states: credits key records
  are reduced three years after last use and deleted at seven, card report
  records are deleted at seven years, and card values and lookup keys are
  keyed hashes; the email is kept for receipts, sign-in and unclaimed-property
  reports.
- The transactions page counts AWS Marketplace sales in its headline payment
  count and revenue total, and names their share once there is one.
Payments:
- A Solana payment refused for the layout of its transaction gets a 402 with
  the `svm-transaction-layout` reason, naming the instruction to change and
  the layout the exact scheme takes.
- A stablecoin credits payment from a wallet on the sanctions list is held as
  blocked property instead of being refunded, a card report is never made
  again once its record is deleted or its payment refunded, and a credits
  balance that mixes taxed and untaxed payments has each credit's tax counted
  once.
Operations:
- A Solana board batch waits for every transaction read in it, so a read that
  keeps failing is skipped at its limit even when another read fails the same
  scan.

### 2026-12-06 (The sign-in connector in a browser)
MCP:
- On a server that sets `MCP_OAUTH=on`, a browser that opens `/mcp/credits` is
  sent to the steps that add it; an MCP client still gets the sign-in answer.

### 2026-12-06 (Promotion codes on credits)
Site:
- A server that sets `CREDITS_PROMO_CODES=on` (with credits on sale) accepts a
  promotion code at a credits checkout or top-up: the full credits are loaded,
  and the sale, tax figures and any refund follow the amount actually paid.

### 2026-12-06 (The time live data was read)
Site:
- Prepaid credits copy, the checkout text, the receipt email and /terms say
  the unspent balance is refunded to the payment method that paid.
API:
- Live answers carry `fetchedAt`, the time their data was read from the
  source; an answer built from data read earlier keeps that original time,
  says `cached: true` and sends an `Age` header.
Site:
- /pricing names MPP only while it is offered, and a free tool's page gives
  the free /mcp address.
Tools:
- The stock token daily bars tool's published example matches what the tool
  answers, with block numbers inside their dates.
Site:
- Credit packs and reports paid with a payment method that settles after
  checkout are delivered once that payment completes.
Site:
- A key bought with a promotion code is refunded in proportion to what was
  paid, and only the paid share of an inactive balance is ever reported as
  unclaimed property.
- Credits paid in stablecoins are screened against the sanctions list and the
  wallet blocklist before a key is issued.
- A checkout whose payment is still processing shows 'Payment processing' and
  is delivered when the payment lands.
Packages:
- Image tools run on jimp 2.3.0.
- agent402-client and agent402-tollbooth 0.14.1 carry the updated READMEs.
Gateway:
- On the auto and grounded tiers, a deepseek-chat call whose upstream fails is
  served by deepseek-v4.1-flash, in the same family, before the tier fallback.

### 2026-12-06 (A front door for paying by card)
Site:
- The home page opens with what your AI can do with Agent402 and two ways to
  pay, by card or from a wallet; tool pages, /start and /pricing offer card
  credits while they are on sale.
Surfaces:
- llms.txt, /openapi.json and the connector's server description open the same
  way, and payment.info names the card path first while credits are on sale.

### 2026-12-06 (Our own test purchases)
Site:
- Sales paid from credits keys or card checkouts the operator lists as its own
  are booked as internal from then on, and revenue figures leave them out; the
  revenue page reads "card and credits payments".
Surfaces:
- `GET /api/spend-statement` takes its wallet proof in
  `X-Agent402-Statement-Wallet` and `X-Agent402-Statement-Proof`, and
  /openapi.json describes the answers of the spend statement and the tool
  fingerprints.

### 2026-12-06 (Adapter client floor)
Packages:
- The seven adapters built on agent402-client require agent402-client 0.13.0
  or later, the oldest release not deprecated on npm.

### 2026-12-06 (Large site crawls as a job)
Tools:
- New: `POST /api/site-crawl-large` crawls up to 500 pages of one website as a
  job, stopping before its answer outgrows what a job can keep, its sitemap
  first, with robots.txt read before the first page and checked on every page
  and redirect. It is priced per page and the 402 quotes the `maxPages` you
  send; an `upto` or credits payment settles for the pages requested, and with
  an x402 `exact` payment the pages never requested are booked as a refund
  owed (the answer names `pagesRequested`, `chargedUsd`, `owedUsd` and
  `refundStatusUrl`).

### 2026-12-06 (Repository facts from the open archive)
Tools:
- `github-repo` reads public repository facts from the Software Heritage
  archive: default branch, last commit, license, keywords, homepage and
  version, with `asOf` and an archive link. Stars, forks, watchers, open
  issues and the language mix come back null, each with its reason in
  `unavailable`.
- `mcp-package-check` reports a package's declared repository as declared and
  reads nothing more about it.

### 2026-12-06 (Tokenized assets)
Tools:
- `rwa-asset` compares an asset's perpetual futures with its tokenized market
  and lists each token's issuer, contracts and share of perpetual volume; new
  `rwa-perps` lists the perpetual venues for one asset with open-interest
  shares, basis, funding sign and the 24-hour move band. Every figure is
  computed; neither returns a price feed.

### 2026-12-06 (Signed statements and tool fingerprints)
Surfaces:
- New: `GET /api/spend-statement` answers a buyer's own paid calls over a
  window, signed with the receipt key and checkable offline; a credits key, a
  one-time EVM wallet signature or (where wallet sign-in is on) a wallet session
  names the buyer, and it never answers for anyone else.
- New: `GET /api/tool-fingerprints` publishes a fingerprint per route (its
  method, path, price rule, schemas and description), signed while a receipt
  key is loaded, so an agent can tell when a tool changed; `?slug=` narrows it
  to one tool.

### 2026-12-06 (Seller index quotes)
Seller index:
- Listed prices and paywall checks for newly indexed sellers stay current
  sooner; /crawler describes every request the crawler sends.

### 2026-12-06 (More networks for the batched option)
Payments:
- On a server that sets `GATEWAY_NANOPAYMENTS=on`,
  `GATEWAY_NANOPAYMENT_NETWORKS` can also name Polygon, Arbitrum, Optimism,
  Avalanche and Sei for the Circle Gateway batched option; unset, it stays on
  Arc and Base.

### 2026-12-06 (Status words)
Surfaces:
- `/api/gateway-status` names `receiptPostQuantum` (the second receipt
  signature) and `svmStructure` (the Solana payment check's mode and whether
  it disagreed with the settlement).

### 2026-12-06 (Privacy)
Site:
- /privacy says that for a payment header that could not be read, the refusal
  record keeps a one-word description of its format and a band for its length,
  never the header or any part of it.

### 2026-12-06 (Lightning listed with the other payment options)
Site:
- On a server that sets `MPP_LIGHTNING=on` (or another Lightning wire), the
  homepage and /pricing list Lightning beside the chains: the wires that are
  on, the price floor, the routes it is not offered on and that it is paid
  before the run, with a link to the wiki's Lightning page.
Surfaces:
- On such a server, `GET /api/rails` adds a `lightning` object (`wires`,
  `minPriceUsd`, `notOffered`, `note`, `docs`); `rails` and its counts are
  unchanged.

## v2.27.0 - 2026-12-05

### 2026-12-05 (Longer video clips with sound)
Tools:
- `POST /v1/videos/generations` and `POST /api/image-animate` take `seconds`
  (4 to 10) and `audio` (true for a clip with sound). The price is per second
  of clip, at a silent rate or a sound rate, and the 402 quotes it from the
  body before anything is paid; a request that names neither is the same
  4-second silent clip at the same price.
- Both video routes have a second model, a backup the route chooses itself:
  it runs when the first refused the request before making anything, and it
  alone makes 5, 7, 9 and 10 seconds and the 1:1, 4:3, 3:4, 3:2 and 2:3
  shapes. A request cannot name it in `model`.
- `POST /api/image-animate` keeps the picture's shape: 16:9 or 9:16 on either
  model, and 1:1, 4:3, 3:4, 3:2 or 2:3 on the second; a picture of another
  shape gets the nearest one, named in `aspect_note`.
  `POST /v1/videos/generations` takes the same shapes in `aspect_ratio`.
- New: `POST /v1/videos/clip` and `POST /api/image-animate-clip` sell the
  default clip (4 seconds, silent) at a fixed price, paid over x402 on an EVM
  chain, with no length or sound to choose.
- `POST /api/image-animate` reads its picture the way the image edit route
  does: an https URL, base64 or a data: URL, and on the connector an image
  content block or resource.
MCP:
- A browser that opens `/mcp` is sent to `/docs/MCP-Connector`, the
  connector's setup page; an MCP client keeps its answer there.

### 2026-12-05 (Pictures by URL)
Tools:
- `v1-images-edit` reads each reference picture from an https URL as well as
  inline, under the same size and pixel limits, and its description asks for
  the picture at its original size.
MCP:
- A picture sent to `v1-images-edit` on the connector can also be an image
  content block, an embedded resource or a link to an https URL.
- A `dub` answer on the connector shows the translated text beside the audio,
  as a text block and a `translation` field.

### 2026-12-05 (Credits balance in the app)
MCP:
- On a server that sells credits with connector sign-in on, an app signed in to
  credits reads its balance and what it spent today against its daily cap with
  `credits.balance`, free.

### 2026-12-05 (Paying in sats)
Payments:
- On a server with Lightning payments on, one 402's Lightning wires carry one
  invoice, and one payment buys one answer whichever wire it is sent on.
Site:
- On a server with Lightning payments on, /how-to-pay shows each Lightning wire
  that is on (what its 402 carries, a client to copy, and how a failed run is
  claimed back in sats), and /llms-full.txt carries the same; the wiki has a
  Lightning page.

### 2026-12-05 (Scripts and jobs)
Site:
- `/docs/scripts` has examples to copy in curl, Python and Node for paid calls
  from a plain script, with a credits key or a wallet.
Surfaces:
- Each `/api/find` result links to that tool's own part of `/openapi.json`
  (`?tool=<slug>`) and carries the tool's output schema and a sample answer.
Tools:
- While pages are left, `site-crawl` answers a `cursor` that the next call
  continues from, at the same price per call.
Packages:
- agent402-client 0.14.0 takes `maxTotalUsd`, a spending limit for one job,
  prices a list of calls with `estimate` and returns the running total with
  `callWithSpend`.
- agent402-mcp 0.21.0 ends each delivered paid answer with what the session has
  spent, and `payment.info` prices a list of calls without paying.

### 2026-12-05 (Questions about photos)
Tools:
- New: `POST /api/image-describe` asks one question of a photo, or of up to 10
  at once, and answers each with a confidence and a short reason; "can't tell"
  is an answer when the picture does not show enough. Model-backed.
- New: `POST /api/page-images` lists every image a public page shows, sliders
  and lightbox galleries included, each with its largest URL, alt text and size
  where known.
- New skill pack `room-types`: one row per room or unit type on a hotel or
  rental page, in the page's own words, and one question answered from its
  photos. Model-backed.

### 2026-12-05 (Smaller 402 headers)
Payments:
- An MPP evm challenge carries only the accept fields its request does not
  already state, and is not offered for a Circle Gateway batched accept, which
  an MPP evm credential cannot pay; the builder-code and payment-identifier
  declarations carry a one-line schema. A 402 with every payment wire on stays
  inside a Node client's header limit.
Site:
- A browser opening `/aws` is sent to its setup page, `/aws/start`; a paid call
  and a machine client are answered as before.

### 2026-12-05 (Gemini 3.5 Flash Lite on nano)
Gateway:
- The nano chat tier also serves `google/gemini-3.5-flash-lite`, Google's named
  replacement for `google/gemini-3.1-flash-lite`, at the nano price; 3.1 stays
  on every tier until Google retires it.

### 2026-12-05 (DNS lookups no resolver answered)
Tools:
- When no resolver answers a lookup, the DNS and mail tools answer 503 with
  Retry-After after asking public resolvers too, in place of an answer with
  nothing in it; `dns-propagation` names a resolver that failed in
  `unmeasured`, and `email-deliverability` reads DKIM as unknown when its
  selector lookups failed.

### 2026-12-05 (Routes priced per request)
Seller index:
- A route a seller's manifest lists with an empty `accepts`, each request
  quoted in its own 402, reads `pricing: "per-request"` on
  `/api/index?seller=`, the route and directory rows and its route-execute
  tier, with `price` the latest live quote and `priceObservedAt` its time;
  fixed-price routes read as before.

## v2.26.0 - 2026-12-05

### 2026-12-05 (BNB Chain)
Payments:
- On a server that sets `BNB_RAIL=on` and names its token in
  `BNB_PAYMENT_TOKENS`, x402 payments are also accepted on BNB Chain.
Packages:
- agent402-mcp 0.20.1, agent402-model-provider 0.8.1 and the adapter packages
  read the token such a server offers.

### 2026-12-05 (Credits for personal use)
Payments:
- On a server that sets `CREDITS_PERSONAL_US=on` while it sells credits, buyers
  in the US with a card issued there can buy credits for personal use.

### 2026-12-05 (Weather page)
Site:
- `/weather` shows what an agent can do with the weather tools, starting with
  ranking up to 50 sites by weather risk in one call.

### 2026-12-05 (Answers with their data)
Tools:
- When a data source answers without its data, 40 tools, among them
  `weather-alerts`, `vehicle-recalls`, `wallet-balance` and `whois`, return an
  uncharged 502 instead of an empty or zero result.
- `l2-gas-comparison` is not charged when no requested chain answers.
- `weather-window` names the weather limit that ruled out the most daylight
  hours, not the night.

### 2026-12-05 (Long request paths)
Server:
- A request path longer than 4,096 characters is answered 414; the query
  string is not counted.

### 2026-12-05 (Site crawl)
Tools:
- `site-crawl` takes `sitemapFirst`: it then reads the pages the site's sitemap
  names before the ones the start page links to, within the same limits and at
  the same price.
- The `site-crawl` description states the size limit the tool holds: 4 MB in all.

### 2026-12-05 (A setting removed)
Server:
- The `DELIVERY_GUARANTEE` setting, off by default, is gone.

### 2026-12-05 (Signed offers moved to the body)
Payments:
- On a server that sets `OFFER_SIGNING_KEY`, the signed offer moved from the
  `Agent402-Offer` header, which is no longer sent, to `signedOffer` in the
  402's JSON body.

### 2026-12-05 (Verifier packages)
Packages:
- agent402-client 0.13.2 and agent402-receipt-verify 0.1.3 read a signed offer
  from the 402's body in their examples.
- agent402-receipt-verify 0.1.3 checks a whole spend report offline
  (`check-report`, `verifyReport`): every receipt, repeated calls, totals by day
  and by route, and what no receipt proves.

### 2026-12-05 (A second signature on receipts)
Payments:
- On a server that sets `RECEIPT_PQ_SIGNING_KEY`, the receipts it keeps carry a
  second, post-quantum signature (ML-DSA-65), which `POST /api/receipts/verify`
  answers beside its verdict. The receipt itself is unchanged.

### 2026-12-05 (Solana payment check)
Payments:
- On a server that sets `SVM_STRUCTURE_CHECK=refuse`, a Solana transaction that
  cannot pay the call is refused before it is sent for verification, and the
  answer says what is wrong with it.

### 2026-12-05 (Second opinion)
Tools:
- `second-opinion` asks several companies' AI models one question and returns
  one AI-generated answer that says where they disagreed.

### 2026-12-05 (Second opinion from a chat app)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app signed in at /mcp/credits sees `second.opinion` by name.

### 2026-12-05 (Reusable media and a launch check)
Tools:
- New: `licensed-media-search` finds photos and videos on Wikimedia Commons and
  returns each with its license, author and a credit line to paste.
- New: `launch-check` reads a website before it goes live and answers ready
  true or false (null when a blocking check could not be made), with each
  check, what was found and how to fix it.

### 2026-12-05 (Coin price alerts)
Tools:
- On a server with its market data key (`COINGECKO_API_KEY`) set, `coin-alert`
  sends a signed POST to your URL when a coin's price crosses a level you set.

### 2026-12-05 (Lightning refund claims)
Payments:
- On a server with Lightning payments on, a refund claim also needs `offerProof`,
  a value from the buyer's own 402: the MPP challenge id, the x402
  `extra.refundToken` or the L402 macaroon. The preimage alone claims nothing.

### 2026-12-04 (SQL guard)
Tools:
- `sql-guard` reads a statement with PostgreSQL's own parser, judges what
  would run, and blocks text that does not parse.

## v2.25.0 - 2026-12-04

### 2026-12-04 (Where an AI company does not serve)
Gateway:
- Unless `PROVIDER_REGIONS=off`, OpenAI and Anthropic models are not served to
  a buyer whose known location the company that makes the model does not
  serve. Another company's model answers where one can; a call that needs one
  of theirs is refused before payment.
Server:
- The language model, embedding, transcription and GPT Image tools also run on
  `OPENROUTER_API_KEY` alone; where `OPENAI_API_KEY` is set too, it is the fallback.

### 2026-12-04 (Unusable outside answers)
Router:
- On a server with `DELIVERY_GUARANTEE=on`, a buyer is not charged when an
  outside seller was paid and its answer was empty, an error, a payment
  challenge, or held none of the promised fields. It applies within limits,
  and only to a seller whose earlier sales here earned enough to cover it. A
  Tempo transfer already sent is recorded as owed.

## v2.24.0 - 2026-12-04

### 2026-12-04 (Pictures and videos from a chat app)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app signed in at /mcp/credits sees `image.create` and
  `video.create` by name and is listed five prompts. A tool that takes minutes
  answers with a private link where its result appears.

### 2026-12-04 (Tool fingerprints)
MCP:
- Every listed tool carries a fingerprint of its definition, also published at
  /mcp/fingerprints.json, so a client can tell when a tool it approved changed.
Tools:
- `onchain-sql` refuses a query the query service cannot run before sending it.
- `sol-price` reads USDC again.
Site:
- /start opens with Add to Claude on a phone.
Packages:
- agent402-mcp 0.20.0 lists each tool's fingerprint.

### 2026-12-04 (Skill packs as connector skills)
MCP:
- On a server that sets `MCP_SKILLS=on`, the hosted connector advertises the
  MCP Skills extension in every initialize and server/discover answer, so a
  host that loads skills from MCP servers lists every skill pack without
  declaring the extension first; server.describe names them under workflows.

## v2.23.0 - 2026-12-04

### 2026-12-04 (Credits answers say what was charged)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, each answer paid from credits at /mcp/credits says what was charged
  and links to the balance page.

### 2026-12-04 (Who a receipt paid, and steadier lists)
Payments:
- Signed receipts name the address paid (`payTo`) for wallet payments, and
  agent402-client 0.13.1 and agent402-receipt-verify 0.1.2 type it.
Discovery:
- Seller-written names, addresses and descriptions are checked once and served
  the same way on every public list.
Tools:
- `flood-outlook` and `climate-risk-report` rate a river by its median forecast
  and report the highest model run on its own.
Site:
- Every breadcrumb starts at Home, the docs, blog, guides, reports, integrations
  and changelog pages have one, and the setup steps match Claude's current
  buttons.
Packages:
- agent402-mcp 0.19.3 applies the same seller checks.

## v2.22.2 - 2026-12-04

### 2026-12-04 (Image limits and seller text)
Tools:
- The image, PDF and OCR tools use less memory on damaged PNG and JPEG files.
- `crypto-global` reads turnover from the largest coins when the source reports
  no whole-market volume, and names which it used in `turnoverBasis`.
Discovery:
- Seller names and addresses in `sellers.list` are checked as they are served,
  and one that reads as an instruction is replaced or left out.
Privacy:
- The public settlement index notice can cover Solana, and says the index also
  reads payments from other public chains.
Packages:
- agent402-mcp 0.19.2 applies the same seller checks.

## v2.22.1 - 2026-12-03

### 2026-12-03 (Spend caps across both wires, and private links)
Payments:
- A request that sends `X-Payment-Offers: x402` gets a 402 with no MPP
  challenges.
- agent402-structured-tools 0.4.1, agent402-stream-tools 0.4.1,
  agent402-dev-kit-tools 0.3.1 and agent402-runner-tools 0.3.1, and for Python
  agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1, sign
  each x402 payment through the client the buyer passes, from the same 402 the
  spend caps priced, and refuse a 402 whose payment options cannot be read while
  a cap is set.
Privacy:
- Report and answer links send no referrer, and analytics drop their paths.
Packages:
- agent402-mcp 0.19.1 cleans, caps and screens seller names in `sellers.list`
  as the hosted connector does.

## v2.22.0 - 2026-12-02

### 2026-12-02 (Signed purchase receipts and clearer quotes)
Payments:
- A route-and-execute answer whose person-data check cannot read it to the
  end is withheld and answered 502, so an x402 buyer is not charged (a Tempo
  push payment is final before the call and is booked as owed).
- A wallet this server blocked is refused on MPP sessions, Tempo and
  subscriptions as on x402; a blocked wallet's Tempo push that landed and was
  never served is booked as owed and repaid after on-chain proof.
- Report products read names, titles and links taken from filings and
  fetched pages as quoted data, never as evidence for their figures, and the
  Sources list escapes them.
- While this server signs receipts, the receipt on a route-and-execute call
  that bought from an outside seller also carries `purchaseReceipt`, a signed
  record of that purchase (seller URL, price, chain, settlement transaction,
  request and result digests, and no payer) that `POST /api/receipts/verify`
  checks.
- A metered /v1 quote is the request's worst-case usage at the route's metered
  price plus a fixed part for its one settlement; a request with almost no
  model work is quoted at the route's listed starting price.
- An `upto` payment settles the usage plus that same fixed part, never more
  than the quote the buyer signed.
- The 402 of a route quoted from the request states what the quote read from
  the caller's own request (its size, its output cap and the tool's own quote
  basis, such as a character count or a tier), and no rate or cost.
- A Tempo payment whose sender rests on an account's original key is accepted
  only while that key is live and is refused before payment once the account
  has retired it, and every Tempo challenge carries a nonce bound into the
  challenge.
- A request to a retired route answers its 410 without reaching the Tempo
  relay, and the Algorand accept carries the four exact-scheme fields and no
  `extra` tag.

### 2026-12-02 (Returning-wallet minimum price)
Payments:
- On a server that sets `RETURNING_WALLET_PRICE=on`, a returning wallet's
  quote never goes under `RETURNING_WALLET_MIN_PRICE_USD`, and a route listed
  at or under that minimum is quoted at its list price.

### 2026-12-02 (MPP session payments)
Payments:
- On a server that sets `TEMPO_SESSION_OPERATOR_KEY` (with a Tempo receiving
  address, `MPP_SECRET_KEY` and a durable store), a 402 can also offer an MPP
  session on Tempo: the buyer deposits once into a channel and pays each call
  with a voucher.
- On such a server, a call's price is held on its channel before the route
  runs, kept on a final 200 and credited back on any other answer; caps on
  unsettled spend per channel, per wallet and in total leave the session offer
  out of a 402 instead of refusing the call.
- On such a server, each kept call carries a signed receipt,
  `/api/mpp/session/<channelId>` states a channel's totals and
  /guides/mpp-sessions explains the flow; sessions are not offered on
  identity-bound, metered, long-running or model-backed routes.

### 2026-12-02 (Signed offers)
Payments:
- On a server that sets `OFFER_SIGNING_KEY`, a 402 that carries PAYMENT-REQUIRED and has room in its headers also carries `Agent402-Offer`, a signed record of the quote
  (the resource, the method, issue and expiry times, and one digest per accept
  over its scheme, network, asset, payTo and amount); the 402's other headers
  and its body are unchanged.
- On such a server, the offer keys are published as a JWK Set and a did:web
  document, and `POST /api/offers/verify` checks an offer for free;
  agent402-client and agent402-receipt-verify export `verifyOffer`, which
  refuses an accept whose two price fields disagree (`amount_fields_disagree`),
  a 402 that names no resource (`resource_missing`), input it cannot read
  (`binding_unreadable`), and an accept asking for a longer payment window than
  the offer signed (`timeout_too_long`).

### 2026-12-02 (Lightning payments)
Payments:
- On a server that sets `MPP_LIGHTNING=on` with its wallet service, an MPP
  challenge on this server's own tools can also offer a Lightning invoice; the
  invoice is paid before the call runs, a failed call is owed back in sats on
  the buyer's claim, and Lightning is not offered on identity-bound routes,
  routes that buy from outside sellers or long-running routes.
- On a server that sets `X402_LNBTC=on` or `L402=on`, the same invoice also
  answers the x402 exact scheme on lnbtc (on requests with no body) or an L402
  challenge; each switch is off by default.

### 2026-12-02 (Weather and climate tools)
Tools:
- New: degree-days, weather-anomaly, forecast-skill, seasonal-outlook,
  solar-forecast, solar-history and wind-power-forecast answer heating,
  cooling and growing degree days, a past stretch against the 1991-2020
  normal, how one date's forecast moved across recent runs, weekly and monthly
  outlooks, solar PV energy ahead and from satellite history, and wind power
  for a turbine curve you can tune.
- New: marine-forecast (sea state and safe-to-sail windows; not for
  navigation), flood-outlook (a river's forecast discharge rated against its
  own return levels; not an official warning), air-quality-forecast (AQI and
  pollen), elevation-profile (terrain heights and a path's climb) and
  forecast-accuracy (the day-ahead forecast at a place against the
  reanalysis).
- New: climate-projection answers, for each year from 1950 to 2050, the median
  and range across seven high-resolution climate models of one measure at a
  point on land.
- New: climate-risk-report is a site climate risk report written by code: the
  12 most recent complete calendar months against the 1991-2020 normal with
  degree days (its summary names the months), the 30-day river flood outlook
  and the 2041-2050 projection. Information only, not an engineering,
  insurance or investment assessment.
- Every new weather tool is wallet-only, carries its data license and source
  credit in each answer, and lists its price in /api/pricing.
Skill packs:
- New: skill-energy-weather runs degree days, the weekly seasonal outlook, a
  solar PV forecast and a wind power forecast for one place, and
  skill-marine-weather runs the marine forecast, the daily weather and sun
  times for one point at sea; both are wallet-only and priced from their
  steps.
Router:
- /api/find sends frost, wave height, surf and pollen questions to the weather
  tool that answers them.

### 2026-12-02 (Site climate report and weather watch)
Reports:
- On a server that set `WEATHER_CARD_PRODUCTS=on` (removed in v2.23.0), the site
  climate risk report was sold by card on /reports, and a weather watch monitor
  on /monitors read the forecast once a day and mailed a report for each new day
  that met its place and rule.

### 2026-12-02 (Seller reputation detail, people-data checks)
Router:
- /api/reputation, /api/index?seller= and the seller card give a verdict and
  one word per metric (high, medium, low or not-enough-data), with no score,
  sample size or count.
Tools:
- New: seller-reputation (`GET /api/seller-reputation`, wallet-only) answers
  the measurements behind that summary over a rolling 30-day window: each
  metric's score, sample and method, paywall latency buckets, each route's
  price comparison and router outcome, and the day-by-day history, where
  delivery is a word only on a day with enough calls to score; no field
  counts payments, buyers or settlements.
Router:
- Route-and-execute screens outside listings and answers for a person's data:
  a listing whose outputs hold people data is refused, and an answer carrying
  contact details the request did not supply is withheld and the call
  answered 502.
- /api/find puts the web answer first when the listed tools only touch a
  question in passing, and maps more task words to the tools that answer them.

### 2026-12-02 (Solana tools read the chain)
Tools:
- sol-price computes each price from a pool account on chain, converted
  through SOL or a dollar stablecoin; `priceChange24hPct` is null, a mint it
  cannot price is listed under `missing` with `missingWhy`, and a chain lane
  that answers nothing is a 503.
- sol-token-pairs, sol-token-search and sol-trending answer ranks, shares,
  deviations, bands, ratios and flags computed here; the pair index's own
  price, liquidity, volume, market cap, boost amount and profile text are
  withdrawn.
- exchanges measures each venue on its normalized volume where the source
  gives one and on its reported volume otherwise; the volume inflation column
  and a list row's centralized flag are withdrawn.
- coin-price-by-contract waits a minute after a refused coin list read and
  answers the price with its check unavailable meanwhile.

### 2026-12-02 (Solana token safety from the chain)
Tools:
- On a server that sets `RUGCHECK_TOOLS=on`, sol-token-safety reads a mint's
  decimals, supply, authorities, name and symbol and the ten largest accounts'
  share from the chain; holderCount, launchpad, devBalancePct and devMints are
  null with a reason in `nullReasons`, and each answer carries its source
  credit.
- On a server that sets `RUGCHECK_TOOLS=on`, token-brief reads the computed
  Solana pair rows and answers an upstream outage as an outage.

### 2026-12-02 (Federal contractor report)
Reports:
- On a server that sets `CONTRACTOR_REPORT=on`, contractor-report writes one
  cited, model-backed report of a company's US federal awards from public
  award records: obligations by fiscal year and award type, the awarding
  agencies, the largest prime awards and sub-awards and the recipient profiles
  the search matched.

### 2026-12-02 (Tool fixes)
Tools:
- transcribe and v1-audio-transcriptions take `format: "srt"` and add a SubRip
  document cut from the word timings, at the same price; it cannot be combined
  with a named model.
- text-chunk bounds its chunk count and total output before it builds any
  chunk, and the HTML tools refuse a document nested past 512 levels before
  parsing it.
- The tools that fetch a caller's URL state their fetch size cap in their
  descriptions, and domain-availability states its reserved-name caveat.
- The Treasury yield tools read the rate archives that replaced the published
  CSV file.
Gateway:
- On the nano chat tier, a named model whose input leaves no room for an
  answer at the tier's price is served by the tier's default model and named
  in `agent402_model_substituted`; `model_fallback: false` returns the error
  instead.
- The /v1 chat routes estimate an image input by its model family's published
  sizing rule, and a model that reads images in patches gets the image at high
  detail, sized from the picture.
- The speech routes read the provider's live voice list and leave out a model
  or voice it no longer names; with no fresh read, the built-in tables decide.

### 2026-12-02 (Lower prices)
Pricing:
- evm-rpc, tx-simulate, perp-funding, perp-funding-screener,
  edgar-company-facts, edgar-insider-trades, edgar-13f-holdings, image-ocr,
  sanctions-name, wallet-positions, wallet-pnl and meta take a lower list
  price.
- search, search-news, transcribe, v1-audio-transcriptions, x-user-tweets and
  x-users-lookup take a lower list price, and summarize carries its own list
  price, lower than before, fitting each call to it on every fallback model.
- filings-brief and the skill packs built on these tools follow their parts;
  /api/pricing lists every price.
Tools:
- x-search-recent returns up to 10 posts per call with each author's id in
  `authorId`; the author's name, username and verification are no longer
  expanded (x-users-lookup resolves the ids).

### 2026-12-02 (Retired preview route)
Gateway:
- The preview chat route v1-chat-ox is retired and answers 410 naming v1-chat.
Tools:
- exchange-rates answers per 1 USD by default; a btc base is refused with a
  400 that says to use base=usd.

### 2026-12-02 (Report fixes)
Reports:
- Report calls ask a model whose reasoning cannot be turned off for its lowest
  effort, so such a model no longer refuses a report call.
- A title the model writes is no longer printed twice, share counts carry
  thousands separators, and a placeholder written inside a code span is kept
  as written.
- The company dossier reads revenue from the concept with the latest period,
  so a company that moved to a newer concept no longer shows an old year as
  current.
- The research citation audit no longer reads a citation marker such as [12]
  as a number to verify.
- The insider report reads each insider's holding from the latest trade, names
  each distinct buyer and seller with their counts, and keeps the prompt's
  block names out of its prose.

### 2026-12-02 (Spend caps, connector and packages)
Packages:
- agent402-mcp 0.19.0 and agent402-client 0.13.0 check and reserve each paid
  call against the spend caps in one step and hold it until its outcome is
  booked, and a call whose outcome is unknown (no answer, a redirect, or a 5xx
  that does not say `charged: false`) counts against the caps; earlier
  versions could let calls made in parallel each pass against the same
  remaining budget, so upgrading is recommended.
- agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for
  Python check and record each spend against the daily limit under one lock,
  so tool calls on several threads cannot each pass against the same total;
  both ship type information (py.typed).
- agent402-structured-tools 0.4.0, agent402-stream-tools 0.4.0,
  agent402-dev-kit-tools 0.3.0 and agent402-runner-tools 0.3.0 hold the spend
  caps to the amount a call's own 402 quotes (x402 and MPP), read before the
  payment fetch runs, instead of the catalog price, and take a new
  `x402Client` option (the @x402/core client the payment fetch wraps) that
  holds them to the amount signed, counting every payment one call signs.
  agent402-structured-tools 0.2.1 and agent402-worker-functions 0.1.1 for
  Python do the same through `x402_client`, and with it drop a payment option
  that asks to stay valid for more than a day.
- agent402-mcp 0.19.0: `--help` prints usage and exits, `--version` prints
  the version and exits, the local search states how many tools matched
  beside the rows it returns, and a call that puts the tool's inputs beside
  the slug runs with them.
- agent402-client 0.13.0: every named error extends `Agent402Error` and
  carries a stable `code`.
- agent402-tollbooth 0.14.0: `agent402-tollbooth init` writes a config file
  that boots (fresh secret and admin token, owner-only permissions),
  `--config` starts the gate from it, `TOLLBOOTH_LIST_PATHS` serves
  /.well-known/x402 naming those paths at the gate's price, and the init
  subpath ships type declarations.
- New: agent402-receipt-verify 0.1.1 checks this server's signed receipts
  offline against a pinned key document; earlier keys keep verifying, and a
  changed key is refused on refresh.
- agent402-action-provider 0.4.0, agent402-stream-tools 0.4.0,
  agent402-messages-tools 0.4.0, agent402-actions-plugin 0.5.0,
  agent402-dev-kit-tools 0.3.0, agent402-structured-tools 0.4.0,
  agent402-function-tools 0.4.0, agent402-runner-tools 0.3.0,
  agent402-function-calling 0.4.0, agent402-agent-loop-tools 0.4.0,
  agent402-worker-functions 0.2.0 and agent402-model-provider 0.8.0 require
  Node 22 or later, as every published package now does, and
  agent402-function-calling adds `agent402Toolkit` beside `agent402Tools`.
MCP:
- The hosted connector's cacheable results under protocol 2026-07-28 carry
  `ttlMs` and `cacheScope`, an unknown prompt name answers -32602, and a query
  with no match is echoed as one quoted string.

### 2026-12-02 (Job-done email to the paying balance)
API:
- On a server that sets `JOB_NOTIFY=on`, a job-done email goes only to the
  email on the card-credits balance whose key pays the call; any other
  address, or a call paid another way, is a 400 before the job runs.

### 2026-12-02 (Credits for EU and UK buyers)
Credits:
- On a server that sets `CREDITS_SALES=on`, an EU or UK credits purchase with
  no confirmed VAT number is issued its credits as a consumer sale, with VAT
  inside the price; a business whose VAT number is confirmed is treated as one
  from then on.
- On a server that sets `CREDITS_SALES=on`, a key's balance and a buyer's
  daily purchases are capped in code, and a setting can only lower those caps.

### 2026-12-02 (Guides, pages and terms)
Site:
- New guides: paying for an API without signing up, verifying signed receipts,
  x402 seller reliability, charging AI crawlers, a USDC model gateway, x402
  and MPP compared, x402 facilitators, self-hosting an x402 tool server and
  weather for agents.
- New pages: /search lists tools, guides and docs from a form that works
  without script, /refunds prints the refund clauses of /terms, /support lists
  where each kind of question is answered, and
  /sec-filings-and-crypto-stats-for-claude shows how to read SEC filings and
  computed crypto statistics in Claude through the hosted connector.
- A tool page runs its published example from the browser: a proof-of-work
  tool solves its challenge in the page and shows the answer, and any other
  tool shows the route's 402 quote.
- The home page and /start open with what the service does for you and a New
  here? path of three steps beside the button that adds it to your agent, and
  the Works on phone filter leaves out calls that run too long for the phone
  connector.
- Tool pages link the guides that name their route; a tier variant's page and
  the thin chain and entity pages name their parent page as canonical.
- /blog.xml is an RSS feed of the blog, every page links a web app manifest,
  pages whose text this server writes send Last-Modified, the footer links the
  source tree of the running build, and /api/pricing names its canonical
  address in a Link header.
- Pages and package READMEs show the wallet setup command and never put a key
  on a command line, and the README's reference sections moved to the wiki.
- /terms sends an unresolved dispute to the state and federal courts in North
  Carolina or to small claims, and keeps the class waiver as far as the law
  allows.
- /trust names which chain nodes receive a wallet address or a transaction id
  and prints the operator session limits, and /trust and /privacy print one
  sentence on how a personal data breach is handled.
Privacy:
- /privacy says what a payment facilitator receives and that it may use what
  it settles in its own analytics and data products, that a model call carries
  a keyed id derived per buyer and no wallet or identity, that the sales
  ledger keeps each sale's country and first-level region for tax records, and
  that report and monitor checkouts collect a billing address and a business
  tax ID.
Monitors:
- A monitor's manage link opens the billing portal again and expires after 30
  days, when it offers to mail a fresh link to the address on file; each
  subscription gets a yearly email naming the monitor, its price and period,
  and how to cancel.
Site:
- /terms and /privacy are dated 2026-12-02.

### 2026-12-02 (Operations and safety)
Safety:
- An image or video request refused for depicting a minor is recorded
  privately for review, a reported event blocks the paying wallet, and /terms
  and /privacy say what is kept and what is done.
Operations:
- An operator wind-down switch stops new credit and monitor sales while keys
  already issued keep paying for calls, and a wind-down run refunds each
  unspent balance and each unused monitor period.
- The Stripe webhook verifies a delivery with either of two endpoint secrets
  and applies an event once when two deliveries arrive together, and the
  pinned Stripe API version moves to the installed SDK's release.
- Operator views add tax and payout records.
- The Stellar facilitator gains `FACILITATOR_RELAY_ONLY` (off by default): it
  settles only a buyer-signed transfer to the requested payTo, never one from
  or to its own wallets or a screened address.
- Operator routes for money, alerts, credits, monitors and the marketplace
  moved from the server file into their own modules, unchanged.

### 2026-12-01 (Computed market answers)
Tools:
- Crypto-market, crypto-trending, crypto-global, coin-profile,
  coin-categories, global-defi, exchanges, exchange-tickers, exchange-rates,
  coin-search, rwa-markets, rwa-asset and rwa-issuer answer figures computed
  here (shares, ranks, percentiles, ratios, bands and flags) and state each
  formula in `method`; the price, market cap, volume, supply and
  percent-change fields they returned are withdrawn, and each answer names
  them in `withdrawn`.
- Crypto-price and price-coingecko keep the price and add `ageSeconds`,
  `agreement` and `referenceChange24hPct` (a 24h change computed from the
  second source); their 24h change, volume and market cap fields give way to
  bands and a turnover ratio. coin-price-by-contract keeps the price with
  `stale`, `move24h` and, for a token of a coin the second source lists,
  `divergencePct`.
- Exchange-rates answers fiat and commodity crosses per 1 USD by default, each
  fiat row checked against the reference rate; `perBtc`, the crypto rows and
  the BTC base are withdrawn. coin-profile no longer returns a description,
  and rwa-markets takes `q` to find an asset by name or symbol and rwa-issuer
  takes `name`.
- rwa-list and rwa-issuers are retired and answer 410 naming rwa-markets and
  rwa-issuer.

## v2.21.0 - 2026-12-01

### 2026-12-01 (Unclaimed refunds)
Refunds:
- An owed refund not repaid within three years is reported and paid to
  North Carolina's unclaimed property program, where the owner can claim it;
  /terms says so in its refund section.
- /api/refunds/lookup reads `remitted` for an amount reported that way, says
  where the owner can claim it and that the owner can write to us for the
  report reference; the OpenAPI document, /llms-full.txt and the FAQ list
  `remitted` among the refund statuses.
- A refused resend of a payment whose refund was reported that way reads
  `remitted` in `refund.status`, never `owed`.
Privacy:
- /privacy keeps the record of an amount reported as unclaimed property for
  five years after the report, and says that no AWS Marketplace buyer id is
  written to any store or log: the ids of the last ten sales stay in the
  server's memory, until later sales replace them or it restarts.
Operations:
- An operator report lists the owed refunds presumed abandoned by the
  unclaimed-property cutoff being prepared or filed, with counts and totals
  and no payer address (a refund blocked under a sanctions hold is listed
  apart, labeled as blocked property that is not remitted to the state, and
  left out of those totals), and the unspent prepaid credit balances with no
  activity for three years by that cutoff, as counts and totals with each
  key's id; a refund or a credit balance reported to the state is recorded
  as remitted with its report reference, and a remitted balance can no
  longer be spent.
- From July 1 a refund that report lists is held by the refund job until it
  is recorded as remitted, and the `unclaimedReport` word on
  /api/gateway-status reads due while a listed refund or credit balance
  waits, and overdue once the November 1 due date of the earliest report
  that listed one has passed; the status probe and the heartbeat page on
  both.
Site:
- /terms and /privacy are dated 2026-12-01.

## v2.20.0 - 2026-11-30

### 2026-11-30 (Credits by code)
Credits:
- On a server that sets `CREDITS_SALES=on`, buying a credits pack takes a
  six-digit code emailed to you, and the thanks page shows the new key once.
Site:
- On a server that sets `CREDITS_SALES=on`, prepaid credits are linked across
  the site, and a 402 body names the credits page in `cardCredits` on routes a
  credits key can pay.

### 2026-11-30 (Revenue by payment source)
Revenue:
- An operator view breaks sales down by payment source; the public pages show
  totals only.
- AWS Marketplace sales now count in public totals; no public reader returns
  an AWS sale's payment id or buyer detail.
Index:
- A route listed by an outside seller is no longer read as a personal-data
  product because a phrase crosses a comma or a list break, and a route the
  router cannot buy carries no `executeVia`.
- While the database-backed directory is still filling after a restart,
  /api/index/tools and /marketplace/tools answer warm-start with a retry,
  not a partial total marked ready.
API:
- A refused job-done notice URL answers in full sentences.
Operations:
- The scheduled marketplace presence check buys a browser-session listing
  with a session it opens and closes in the same call, and a route that
  cannot be bought there no longer keeps its issue open.
- The Solana seller board's rebuild stops at its time bound, keeps what it
  counted and works in small pieces, so a busy wallet's backlog no longer
  holds the server.
Site:
- /terms, /privacy and the DPA are dated 2026-11-30 and, with /company,
  NOTICE, the CLA and the package license files, name Havok Holdings LLC
  (formerly CardHavok LLC).

## v2.19.0 - 2026-11-29

### 2026-11-29 (Wallet tools, browser sessions, one-command setup)
Tools:
- New: wallet-positions returns an EVM address's balances on Base, Ethereum,
  Arbitrum, OP Mainnet and Polygon, its Aave v3 position and its Uniswap v3
  positions; a chain it could not read is listed with its state, never as
  empty.
- New: wallet-pnl returns an address's realized and unrealized profit and loss
  per token over a recent window, on an average-cost basis; a lot it cannot
  price is null with the reason. Information only, not investment advice.
- New: token-top-traders lists the most active traders of a token by volume
  over a recent block window on Base or Ethereum. Data only, not a rating or a
  recommendation.
- New: browser-session runs a paid multi-step browser session, one paid step
  at a time; a session belongs to the wallet that opened it, lasts at most ten
  minutes, never types into a password, one-time code or payment card field,
  reads robots.txt before every page and does not solve CAPTCHAs or get past
  bot detection.
- Cert-transparency asks the certificate log again when it returns an empty
  list, and answers 502 rather than an empty result when that list may not
  have been finished.
- Chain tools on a server with a keyed RPC lane read from it and from each
  chain's own public endpoint; the raw relays read only the chain's own
  endpoint and answer 503 with Retry-After when it refuses.
Router:
- /api/find and the connector's catalog.find mark a weak match when the top
  result does not cover the thing asked for, and tasks this server does not
  sell point to an indexed outside seller when there is one.
Packages:
- Agent402-mcp 0.18.0: `npx agent402-mcp init` sets up Claude Code, Codex,
  Cursor and OpenCode in one command, shows each config change before writing
  it, can create a local spending key and ends with one free test call.
- New: agent402-worker-functions for JavaScript and Python gives a GAME agent
  this server's search, find and call functions and one function per flagship
  tool. The JavaScript package pays through agent402-client under its spend
  caps; the Python package pays through the caller's own x402 fetch, with its
  ceilings checked against listed prices. Proof-of-work tools run free in
  both.
Site:
- The stop link in a job-done or follow-up email and the unsubscribe link in a
  free alert email open a confirm page; a mail app's one-click unsubscribe
  still works.
Operations:
- A slow unpaid request body is cut only when another request needs its
  room, so a large connector message on a slow link completes.
- The model price check waits one more run before it pages on a cost row
  that only sits too high, and pages on every other result at once.

### 2026-11-29 (Stock token prices, inline images, phone filters)
Site:
- /start's phone card has an Add to Claude install link, a copy button for the
  connector address, a QR code, the first prompt that checks the connection
  and a captioned video of the phone steps.
- /tools filters for free tools, paid tools and tools that work on a phone;
  the filters work from the page address with no script.
- Google Analytics counts the steps of the phone setup on /start, never what
  was copied, and sends nothing after analytics consent is withdrawn.
Tools:
- New: stock-token-price returns a listed tokenized-stock token's price on
  Robinhood Chain from this server's own reads of its USDG pools; a 24-hour
  figure the stored bars do not span is null with a reason. A token price, not
  an exchange price; information only, not investment advice.
- New: stock-token-history returns daily UTC open, high, low, close and volume
  for a listed tokenized-stock token, and says partial with the reason when
  the stored bars cover fewer days than asked. A token price, not an exchange
  price.
- Image, OCR and barcode tools take an image inline, as a data: URL or base64,
  as well as by URL, and images-to-pdf takes a list of inline images; nothing
  is fetched for an inline image.
- us-macro-series reads its Federal Reserve Board H.10 exchange-rate and
  H.15 interest-rate series from each release's own XML file, read as a
  stream, as it reads H.6.
Index:
- A seller whose documents are unchanged since the last crawl keeps its listed
  routes and labels without a new parse or a new stored row.
- A route whose own 402 requires the x402 payment-identifier extension in a
  shape the router's buyer cannot fill carries `unfillableExtension` and reads
  `extension_unsupported`, so the router does not buy it; nothing counts
  against the seller.
Router:
- A purchase from an outside seller whose 402 declares the x402
  payment-identifier extension carries one id of its own on every resend; a
  declaration this buyer cannot satisfy is refused before anything is signed.
Operations:
- A seller board rebuild that reaches its time bound stops at its next
  checkpoint and keeps its cursors and its published board.
- The scheduled marketplace presence check also buys, once per absence and
  under its own run cap, a listed route priced above the keep-alive ceiling
  and a hosted connector listing that dropped out.

### 2026-11-29 (HEIC photos)
Tools:
- On a server that sets `HEIC_DECODE=on` (off by default), the image tools,
  image-ocr, barcode-decode and images-to-pdf read HEIC photos; with it off a
  HEIC photo answers 415, uncharged, and image-exif reads its EXIF either way.

### 2026-11-29 (Pay in CASHCAT on Robinhood Chain)
Payments:
- On a server that sets `ROBINHOOD_CASHCAT_ACCEPT=on`, the 402 of a
  flat-priced route on Robinhood Chain can also carry an accept in CASHCAT,
  paid through Permit2 at the chain's own pool prices; with no trusted price
  that accept is left out while every other accept stays offered.
- The CASHCAT accept is offered only on routes priced at least
  `ROBINHOOD_CASHCAT_MIN_PRICE_USD`, and is left out for a while when its
  failed settles cost too much gas; USDG stays offered, nobody is refused, and
  the cashcatQuote word on /api/gateway-status reads paused while every 402 is
  without it.

### 2026-11-29 (Job-done notices)
API:
- On a server that sets `JOB_NOTIFY=on`, an async job or a connector task can
  name an https URL for one signed POST, and an async job paid with a
  card-credits key can ask for one plain message to that balance's email, sent
  when it ends; the notice names the job and its final status, never the result.

### 2026-11-29 (Credits spend view)
Site:
- On a server that sets `CREDITS_SALES=on`, a credits key holder can read the
  key's balance, today's spend against its limits, its latest activity and
  each connected app's day at /credits/spend.
- On a server that sets `CREDITS_SALES=on`, /credits/spend links a wallet
  payer to the my-usage tool, which reads that wallet's own paid calls,
  receipts and refunds.

## v2.18.0 - 2026-11-28

### 2026-11-28 (Shorter pages, clearer answers)
Site:
- Tool pages are shorter: a short lead, one line per fact under "Errors and
  behavior", and related tools and skill packs as linked names.
- A tool page's lead ends at a sentence or clause boundary, and on a phone an
  address in its parameter table breaks at the line's end.
- Skill pack pages list their tools in a table with each tool's route; the
  full pack text is still served to agents by the API and MCP.
- Skill pack prompts state each pack's budget as its listed price and each
  tool's proof-of-work eligibility as listed.
- /changelog shows the 30 most recent entries, with older entries at
  /changelog/archive, and /docs/api is a short index of the API references.
- Long pages such as the changelog archive bind their line wraps in short
  turns, on first load and on resize, so the page stays responsive while it
  finishes.
- The home page, /sell and /docs open with short answers and keep detail one
  tap away; /status shows rails in a table; the Transactions page (/revenue)
  leads with its figures.
- /privacy and /terms open with a summary and a jump list and are dated
  2026-11-28; the full text below them is unchanged and governs.
- Two new pages: SEC Form 4 insider trades by API at /insider-trades-api,
  and a guide to agent-to-agent payments over x402 at
  /guides/agent-to-agent-payments, whose sample sets a per-call ceiling.
- A new page at /crypto-history-stats-api covers the routes that answer a
  coin's history as computed figures, not a price series.
- /company lists the official Agent402.tools packages and endpoints; the
  same list is in the README and in /.well-known/x402 (field `official`).
- /start has an "On your phone" path: add the connector from a phone's
  browser, use it in the Claude app, and check it with one free first prompt.
- The FAQ answers "Is it free?", "Do I need crypto?", "Does it work on my
  phone?" and "Is my data safe?".
- New page /recipes: prompts to copy into an AI app, each with the tool it
  runs and its catalog price.
- The FAQ's data answer matches /privacy: a tool's input goes to the outside
  source the lookup needs, and a model-backed tool's input goes to its model
  provider.
- /start and /recipes offer card payment only while a card offer is on sale;
  with the credits connector off, /recipes says paid recipes run from a
  computer with a wallet.
- /start notes that on Team and Enterprise plans an Owner adds the
  connector.
- /terms asks that a generated clip of a real person have that person's
  consent and be disclosed as AI-generated, and that a buyer ask the same of
  its own users.
Index:
- The index crawler sends one seller route at most one unpaid price request a
  week, with one more only after an error or a changed stated price;
  registering again still reads at once, and /crawler says the same.
- A large document read from a seller or a registry is parsed in a separate
  process with its own memory limit; one that ends that parser or is too large
  is not parsed, and the previous listing is kept unchanged.
Tools:
- /v1/videos/generations has a higher list price, shown on /api/pricing and
  in its 402.
- ip-info is named "IP address type and reverse DNS"; its route and answer
  are unchanged, and /api/find answers a reverse DNS or PTR lookup search
  with it.
- An image prompt the provider's content filter stops answers 422 with reason
  `content_filtered`, in place of the earlier 400 or 502; a provider outage
  keeps its 5xx answer.
- Tool pages for the tools with the longest descriptions show a shorter
  summary, while their listings and API descriptions are unchanged.
- Crypto-history, coin-ohlc and coin-market-chart-range answer look-back
  statistics computed from a coin's history and no longer return the price
  series or candles.
- coin-history answers what changed since a date in place of the dated price
  snapshot.
- token-price-history answers the same look-back statistics for a token and
  no longer returns price points.
- EDGAR tools, reports and pages share one pace of at most 8 requests a second
  to the SEC's hosts; a call whose read cannot get its turn in time answers
  503 with Retry-After and is not charged on x402.
- New: `POST /api/image-animate` turns a still picture and a motion prompt
  into one silent 4-second 720p clip that opens on the picture, model-backed
  and priced flat per clip.
- Video generation answers 422 with reason `content_filtered` when the
  provider's filter refuses the request at submit, not only when a job
  fails.
- New: `name-records` returns the statements Wikidata records for a name, the
  US trademark serial numbers it records and the Commons file page's author,
  license and restriction tags, each with its source link; the answer makes no
  determination of ownership or permitted use.
- Cert-transparency waits up to 18 seconds for its certificate log across all
  of a call's reads, so a slow but healthy log is served.
- A ticker pack whose payment is settled before its work no longer fails
  because one of its report legs met this server's own pace of EDGAR reads.
- A skill pack with no successful step names each failed step in the
  answer's `pack` and `failedSteps` fields.
- Image-to-video and text-to-video calls end inside the payment's own time,
  the picture's download included; a clip cut off by that time is kept for
  the same request to collect.
- Image-to-video refuses a picture whose pixel data cannot be read before
  anything is sent to the provider.
- name-records and wikidata-entity make one Wikimedia read per host at a
  time across all callers, taking fair turns so one caller's burst never
  refuses another's read.
API:
- /api/find, /api/route and route-and-execute read a task that asks for IP
  geolocation as a miss (`capabilityGap` names it) unless a listed tool is
  named for it; route-and-execute answers 404 for it without running or
  charging anything.
- /api/find and /api/route no longer read the query word "add" inside
  "address", so "add two numbers" is answered with the calculator.
- /api/find, /api/route and route-and-execute read a task that asks only for a
  coin's price on a past date as a miss (`capabilityGap` names it) unless a
  listed tool is named for it.
- route-and-execute answers 400 naming the missing fields when a call to a
  chat completion lacks the fields the seller requires and no other
  candidate can take it, before any purchase.
- route-and-execute no longer asks a chat-room message route for `model` and
  `messages`.
- /api/find and /api/route answer "current bitcoin price" (and btc, ethereum,
  eth) with crypto-price and a coin's volatility with crypto-history.
- /api/find and /api/route read arithmetic written in words ("5 plus 7",
  "seven minus five", "6 times 7") as the calculator's task.
- /api/find, /api/route and route-and-execute read a task that asks only for a
  stock's price history as a miss (`capabilityGap: "stock-price-history"`)
  while no stock history tool is listed; route-and-execute answers 404 without
  running or charging anything.
- On the hosted connector, a paid tool asked without payment and a free tool
  past its limit say what to do next, and every limit says when it resets.
- /llms.txt names the image routes whose payment can settle before their work; a video
  route never is.
- A self-hosted FREE_MODE server's free-limit message names only the limit
  and when it resets.
Operations:
- The operator view of /api/gateway-status shows a projected-runway word for
  each spending and fee wallet a low-balance alarm already reads
  (`FUNDING_RUNWAY_DAYS`), and can watch other wallets by public address
  (`FUNDING_WATCH_ADDRESSES`); it moves no money and refuses nothing.
- /api/gateway-status carries a `crawlParse` word for the crawl's document
  parser; a registry whose whole list could not be parsed reads
  `registry-kept` and pages one issue.
- A seller whose document keeps ending the parser stops having its previous
  listing kept after three such reads or six hours, and its entry reads as
  the seller's failed read.
- Reads of SEC filings share one pace across the server's processes, so a
  deploy's overlap stays under the SEC's rate.
- A crawl cycle in which no seller's documents changed no longer rebuilds the
  route index or the directory.
- The router's seller index frees each replaced listing after a crawl in which
  nothing changed and finds a listing again once a read error clears.
Packages:
- Agent402-mcp 0.17.2 is published for the MCP Registry under
  tools.agent402/agent402, a name verified against the agent402.tools domain;
  the earlier name stays resolvable.

### 2026-11-28 (Tool page payment sentence)
Site:
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, a tool page
  shows the sentence about calls paid before they run only on the routes
  that can be paid first.

### 2026-11-28 (Funding screener reads every page)
Tools:
- Funding-screener reads the derivatives list page by page down to the call's
  open-interest floor; a read that stops early says so in `scan`, `complete`
  and `truncated`.

## v2.17.1 - 2026-11-27

### 2026-11-27 (Stellar refund proof)
Payments:
- A refund owed on a Stellar payment is proven by the transaction the debt
  recorded, and a buyer who paid again after the failed call is no longer held
  for review.

### 2026-11-27 (ASN lookups, video filter answers)
Tools:
- Asn-info is named IP to ASN lookup and no longer answers geolocation
  searches: its country is the one the regional registry records for the
  address block, which the fraud-signals pack reads as `registryCountry`.
- Asn-info asks a public resolver too when this server's own resolver has not
  answered within one second, and `ownerLookup` names the query when the owner
  name cannot be read.
- /v1/videos/generations answers 422 with reason `content_filtered` when the
  provider says its content filter may have stopped the clip; a provider
  outage still answers 502.
API:
- A Stripe webhook whose signature does not verify is answered a fixed
  message.
Site:
- /privacy is dated 2026-11-27: an asn-info lookup also goes to a public
  resolver when this server's own resolver has not answered within one
  second.

## v2.17.0 - 2026-11-26

### 2026-11-26 (summaries, receipt checks, token brief)
Tools:
- summarize returns a short summary of a web page (`url`) or of text you send
  (`text`). The summary is AI-generated: a third-party model writes it, and
  the answer carries `aiGenerated: true`.
- Receipt-verify checks a signed receipt against the keys this server
  publishes and, when you send them, against the answer and the request it
  names, free through proof of work.
- token-brief writes a token's own name and symbol into its Markdown as inert
  text, so no heading, link or table syntax in a name renders.

### 2026-11-26 (bring your own key)
API:
- On a server that sets `UPSTREAM_KEY=on`, github-repo takes your own GitHub
  token in the `X-Agent402-Upstream-Key` header with an x402 payment and
  sells the call at the own-key price, the catalog's lowest flat price. The
  key is sent only to GitHub, used for that one call and never stored. A key GitHub refuses answers 401 or 403 with
  `charged: false`, a key that arrives over plain HTTP answers 400 and is not
  used, and after 5 refused keys in 15 minutes the header answers 429 with
  Retry-After while the same call without it stays on sale.
Site:
- On a server that sets `UPSTREAM_KEY=on`, /terms and /privacy each carry an
  item about a key you send for another service, dated 2026-11-26.

### 2026-11-26 (site search endpoint)
API:
- `/.well-known/search` answers the same search as /api/find, by GET with
  `?q=` or QUERY with the task in the body, and every page names it in
  `agent:search` meta tags.
- A search for `readclean` finds extract, and one for cleaning junk out of
  text or logs finds the text hygiene pack.
- POST /api/receipts/verify answers 400 naming `request.body` when the request
  sent with a receipt nests more than 64 levels deep.

### 2026-11-26 (seller index price check)
Index:
- The unpaid price check skips a route the seller's own documents mark free,
  sends a POST only to a route they mark paid, and waits days before asking
  again a route that answered without a 402.
Router:
- The router lists some outside sellers without buying from them: such a
  seller reads `listed_only` on its index row and a buyer can pay it directly.

### 2026-11-26 (page counter)
Site:
- The page counter's loader records no session and shows no survey unless its
  configuration says exactly otherwise, and reads only on/off switches from
  the page.

### 2026-11-26 (mcp protocol versions)
MCP:
- The hosted connector at /mcp answers clients that name an earlier protocol
  version (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, or the SDK's
  2024-10-07) in the request body as well as the header.

### 2026-11-26 (stock history)
Tools:
- On a server that sets `STOCK_DATA_PROVIDER=databento`, under that
  operator's own Databento data license, stock-history returns daily bars
  from the DBEQ venues (IEX, NYSE Texas (formerly NYSE Chicago), NYSE
  National), at least 24 hours old: each answer says `consolidated: false`,
  names the venues and gives `latestAvailable`. Not consolidated market
  data; information only, not investment advice.

### 2026-11-26 (model retirements)
Models:
- Calls naming `gpt-5` or `o3` are served by `gpt-6.1-sol`, `gpt-5-mini` by
  `gpt-6.1-terra` and `gpt-5-nano` by `gpt-6-luna`, the successors OpenAI
  names, from their 2026-12-11 retirement, and `gpt-5-pro` and `o3-pro` by
  `gpt-6.1-sol-pro`, the pro mode of OpenAI's named successor;
  `anthropic/claude-opus-4.5` moves to `anthropic/claude-opus-5.5` from
  2027-01-22.

### 2026-11-26 (holidays and money stock)
Tools:
- public-holidays gives local and English holiday names through 2027-01-31
  and English names only after; us-macro-series reads M1 and M2 from the
  Federal Reserve's H.6 release file, with the same values.

### 2026-11-26 (privacy)
Site:
- /privacy is dated 2026-11-26: a refused paid attempt is recorded (route,
  network, reason, amount quoted, time, and the payer only when the payment
  verified) and kept 90 days; a signed export or erase request for a wallet
  includes those records; and a search on /.well-known/search that finds no
  tool is kept as text, as one on /api/find is.

### 2026-11-25 (rate limits)
API:
- Every 429 this service answers carries Retry-After, in whole seconds.

### 2026-11-25 (region block: unreadable locations)
Payments:
- A paid request whose location header arrives repeated with different
  values or malformed is answered 451 with reason `location_unreadable`
  (SANCTIONS_GEO_BLOCK, on by default) before any payment is verified
  (`charged: false`); an unpaid request is served as before.

## v2.16.0 - 2026-11-25

### 2026-11-25 (region block)
Payments:
- A request from a region under comprehensive U.S. sanctions, or from a
  country this service does not serve, is answered 451 with reason
  `unavailable_in_region` before any payment is verified or settled
  (SANCTIONS_GEO_BLOCK, on by default). An x402 payment's answer says nothing
  was charged (`charged: false`); a Tempo push credential's answer says the
  transfer it names was not claimed (`transferClaimed: false`). /health and
  the legal pages answer from anywhere.

### 2026-11-25 (terms, AI marks, Solana fields, refund lookup)
Site:
- /terms and /privacy are dated 2026-11-25. A change to the terms applies to
  calls and purchases made on or after the date it is posted with, never to a
  dispute that arose before it, and an active subscription keeps the price it
  was bought at. If the hosted service stops, an unspent prepaid balance is
  refunded to the card that bought it and any amount owed is repaid under the
  refund terms.
Tools:
- A generated image or MP3 file carries the AI-generated mark inside the file
  (XMP in PNG, JPEG and WebP, an ID3 tag on an MP3 that has none); a file that
  already carries content credentials or its own XMP is passed through
  unchanged.
- The Solana token tools and the token brief no longer return the token
  index's own verified flag or organic score (token.isVerified, organicScore,
  organicScoreLabel) or a report's verification block.
Payments:
- The refund lookup answers `held` for a refund that is recorded and held for
  review and has not been paid, where it answered none before.

### 2026-11-24 (computed market screens)
Tools:
- The market screens built on CoinGecko data answer only what they compute and
  state each formula in a `method` field; the source's own prices, volumes,
  market caps, liquidity, funding rates, basis, open interest and percent
  changes are no longer returned, on the /ref and /aws copies too.
- exchange-spread no longer returns medianPriceUsd, volumeWeightedPriceUsd or
  each venue's bidAskPct; it returns volumeWeightedVsMedianBps and, per venue,
  pricePercentile and quoteWidthVsMedian.
- funding-screener no longer returns each venue's fundingPct and basisPct, the
  funding and basis minPct and maxPct, or openInterest.totalUsd; it returns
  each venue's annualizedPct rounded to 0.01, percentile, basisVsMedianPct and
  flags (extreme-positive-funding, extreme-negative-funding, far-from-median),
  annualizedMedianPct, basis.rangePct and openInterest.tier in each answer.
- dex-pool-health no longer returns liquidityUsd, volume24hUsd,
  lockedLiquidityPct, activity24h.trades or the recent trades' medianUsd,
  p90Usd and largestUsd; it returns a 0-100 healthScore from five stated
  components, liquidityTier, activity24h.tier and
  buySellRatio, and p90ToMedian and largestToMedian.
- defi-screener no longer returns each token's change24hPct, change7dPct and
  athDrawdownPct or categoryTotals.marketCapUsd; it returns
  change24hPercentile, change7dVsCategoryPct, change7dPercentile,
  athDrawdownBand and capWeightedChange7dPct. chain-board no longer returns
  change24hPct, athDrawdownPct or market.change24hPct; capRank is its own
  place among the 250 largest coins, and it returns change24hPercentile,
  athDrawdownBand and market.outpacingMarketSharePct. dex-volume-board no
  longer returns totals.volume24hUsd or totals.liquidityUsd in its answer.
- stablecoin-peg no longer returns each coin's price, high24h, low24h and
  marketCap; it returns capRank and marketCapSharePct. token-diligence no
  longer returns each row's market block, supply counts or rank, or the market
  caps in its byMarketCap ranking (the order stays).

### 2026-11-24 (source terms, neutral names, MCP flagships, package names)
Tools:
- fred-series (us-macro-series) and fred-release-observations
  (us-macro-series) are retired and answer 410 naming that replacement, which
  takes the same inputs and gives the same answer; the macro-snapshot skill pack replaces
  fred-snapshot, whose route answers 410 naming it. The tools serving New York Fed rates are not offered for resale
  through a third party, and say why.
- Market-calendar compiles its calendars from public sources, and every answer
  names them, carries their credits and says the facts are not exchange data;
  the HKEX day has its 12:00 to 13:00 break.
- settlement-calendar cites each rail's rule to public sources and carries
  their credits; CHAPS answers no longer state operating hours.
- Token-safety, token-risk and token-risk-pro compute every token fact here
  from chain reads, a simulated trade that sends nothing and the Sourcify ABI;
  a fact not computed is null with its reason in limits, Celo joins the report
  chains, and an unsupported chain answers 422 naming the supported ones.
- Token-safety no longer returns a verdict: its verdict, because, blocking and
  warnings fields are removed, and each answer lists the named facts found
  (flags), what could not be checked (unknown), its sources and limits, and a
  notice that these are facts and not investment advice. token-risk,
  token-risk-pro, the Solana token tools and the token brief follow the same
  rule and never pass through a source's score, risk levels or verdict words.
- fx-rate, fx-historical, fx-timeseries and fx-dashboard say before payment
  and in every answer that the ECB reference rates are available free of
  charge at ecb.europa.eu, and each answer says whether its rate is the ECB's
  own or computed from it (`rateBasis`).
- Search-suggest keeps each prefix's suggestions for a day, and every answer
  carries the license link and says it is not affiliated with the Wikimedia
  Foundation.
- tts, tts-lite, tts-hd, v1-audio-speech and dub say before payment and in
  every answer that the voice is AI-generated (`aiGeneratedVoice`, or the
  X-AI-Generated header on audio bytes).
- earthquakes, the openFDA tools and geo-lookup answers carry the credit line
  their sources ask for.
- rwa-markets says why a reference rate is missing (referenceStatus read,
  rate_table_unreadable or rate_not_listed) and never reports a missing rate
  as 0.
- image-ocr runs on tesseract.js 7 and reads its lines from the recognized
  page tree.
- The professional article report takes a neutral name, and the reports on an
  issuer carry a line that they are not investment advice.
Gateway:
- Speech and transcription answers name agent402 in their provider field;
  the model field still names the model that ran.
- The pro and premium chat tiers list their server tools as
  agent402:web_search, agent402:web_fetch and agent402:datetime on /v1/models;
  the earlier type names are still accepted on input.
- /v1/models names the web search engine of agent402:web_search and of the
  grounded tier as agent402-web; a request may name engine "agent402-web",
  and any other engine is refused as before.
Payments:
- A refusal says nothing was charged only on a call answered to its own
  caller; a step inside a charged answer does not print it, and a delivered
  answer never carries it.
- The Algorand seller catalog builds in the background at boot and refreshes
  on its own schedule; a route-execute call that meets a cold catalog waits
  only within its payment window, then answers an uncharged 503 with
  Retry-After.
- A server that sets INK_RELAYER_KEY settles an Ink payment through its own
  relayer after the listed settlement providers, only after a refusal that
  moved nothing.
- Tempo payments from a configurable account envelope are read and screened
  like any other, a subscription key authorization carrying a high-s signature
  is refused, and Stellar payments are read with stellar-sdk 17 and
  @x402/stellar 2.32.
- Rate limits read every spelling of one address (IPv6 case, leading zeros, an
  IPv4-mapped form) as one key.
- Chain reads default only to endpoints whose terms permit commercial use; a
  chain with no such public endpoint reads the keyed lane when one is set.
MCP:
- The hosted connector and agent402-mcp list pdf.markdown, macro.series and
  weather.current as flagship tools in place of web.search, web.news and
  web.answer; the earlier names still run their catalog tools and are not
  listed.
- The hosted connector lists every tool under a plain name (catalog_search for
  catalog.search) at /mcp?tool_names=underscore, for hosts that refuse a dot
  in a tool name; either spelling runs.
Site:
- /llms.txt, /agents.md and server.describe open with SEC filings as the first
  call (edgar-filings, then edgar-company-facts), and the integration pages
  use the SEC tools in their examples.
- /terms adds a section on third-party names and marks, linked from every
  page's footer, and pages that name another owner's mark print that owner's
  notice. /terms also asks a buyer who offers synthetic speech to its own
  users to pass the AI-generated disclosure on.
- Chains are named in plain text, and published prose names no settlement
  counterparty.
- A /docs slug typed in another case 301s to its canonical path, a retired
  route's 410 suggests its declared replacement first, then tools in its
  category, /aws/start states the sanctions eligibility /terms sets and lists
  settlement-calendar with the calendars, and /crawler lists the
  search-suggest User-Agent.
- The server images install dependencies in a builder stage and ship no
  compiler; the server moves to undici 8, better-sqlite3 13, jsdom 31,
  TypeScript 7 and mppx 0.21.
Operations:
- The scheduled checks page when the holiday source's commercial terms lapse,
  and the paid canary reads its Monad funding on the keyed lane without
  printing the key.
Packages:
- The framework packages take neutral names, same API: agent402-function-calling
  0.3.0 (was agent402-openai-tools), agent402-messages-tools 0.3.0
  (agent402-anthropic-tools), agent402-stream-tools 0.3.0 (agent402-ai-sdk),
  agent402-structured-tools 0.3.0 on npm and 0.2.0 on PyPI (agent402-langchain),
  agent402-function-tools 0.3.0 (agent402-llamaindex), agent402-dev-kit-tools
  0.2.0 (agent402-google-adk), agent402-agent-loop-tools 0.3.0
  (agent402-strands), agent402-action-provider 0.3.0 (agent402-agentkit),
  agent402-runner-tools 0.2.0 (agent402-openai-agents), agent402-actions-plugin
  0.4.0 (elizaos-plugin-agent402) and agent402-model-provider 0.7.0
  (agent402-openclaw, CLI `agent402-model-provider`). Each earlier name's last
  release depends on its new name, re-exports it and prints a one-time notice.
- agent402-mcp 0.17.1 lists the new flagship tools. Package license files and
  author fields name Cardhavok LLC (doing business as Havok Holdings LLC);
  agent402-mcp 0.17.1, agent402-client 0.12.2 and agent402-tollbooth 0.13.1
  carry them. The tollbooth README cites Coinbase's own documentation for its
  Coinbase Business section.
- Agent402-tollbooth 0.13.2 gives every Tempo challenge a random `opaque`
  value bound into its id, so paying one challenge never refuses another
  minted in the same millisecond.

## v2.15.0 - 2026-11-24

### 2026-11-24 (chain reads, source credits, caller URLs, receipts by token)
Tools:
- Evm-rpc, eth-call, chain-storage and event-logs read Base, and other chains
  answer 400, as the x402 toolkit's chain reads do on Monad; wallet-balances
  reads this server's own RPC lanes, onchain-sql-schema is served from the
  schema kept here, and the signature lookups read Sourcify's signature
  database.
- Whois answers registration facts computed from the registry record,
  domain-availability returns no record fields and holds a daily cap per
  registry, archive-snapshot answers a computed Wayback Machine link without
  asking the archive, cert-transparency makes its second search only with its
  key, and search-suggest reads Wikipedia's opensearch.
- Answers carry their source's credit where the source asks for one (crt.sh,
  Team Cymru, Hyperliquid, RugCheck, EAS and Wikipedia), and contract
  source answers carry each file's license; the catalog text and the 402
  samples are unchanged.
- A tool that reads a URL the caller names sends the Agent402-Fetch token in
  its User-Agent and honors robots.txt for that token.
Payments:
- The report products settle first under the same plan as the /v1 routes, and
  a streamed answer's signed receipt is kept and fetched at
  /api/receipt/<token>, by the random token its response head names, never by
  its settlement.
- An x402 payment that a settlement provider's compliance check, or this
  server's own sanctions screening, refuses is final: it is not sent to
  another settlement provider, it is not charged, and its 402 says so (reason
  settlement-compliance-refused).
Site:
- /terms adds a model outputs section and a clause on caller-named URLs, and
  /crawler describes those reads. The lead sentence scopes signed receipts to
  successful direct calls. /start shows the wallet new command for a first
  wallet.
MCP:
- The connector sign-in answers every token it cannot accept with 401
  invalid_token.

### 2026-11-24 (open data credits, resale clearance, status, pages)
Tools:
- Sahm-rule, cpi-yoy, unemployment-rate and fed-funds read the Bureau of Labor
  Statistics and the Federal Reserve Bank of New York directly, and each
  answer's `credit` names its publisher.
- World-bank-indicator serves only CC BY 4.0 and CC0 indicators, with the
  World Bank's credit and license in the answer, and answers 422 for any
  other; world-bank-search, barcode-lookup (Open Food Facts) and country-info
  (ODbL, /data/countries.json) answers carry their source's credit and
  license.
- fema-disasters names OpenFEMA as its source.
- A metered route's quote counts each piece of the input as at least one token
  per eight characters.
Payments:
- A tool is sold through a referral link only when its sources are cleared for
  resale through a third party, or it reaches none; a referral payment from a
  blocked wallet is refused, as is every one while the screening list cannot
  be read.
- A card dispute closed for review keeps its key frozen until it is resolved,
  and /terms states where a fraud-warning refund goes.
Site:
- /status reads a rail left out of the latest canary as unknown, with its age,
  and the settlement gas word clears only past the floor plus a margin.
- While the server sheds load, the x402 manifest, /openapi.json, /llms.txt,
  /llms-full.txt and /api/pricing answer their last good copy.
- Robots.txt lets the named AI agents fetch the proof-of-work challenge,
  public report pages are served with the report drawn, the home page heading
  names x402 and MPP, the playground loads a picked tool's form on demand,
  insider pages show per-insider totals, a page with too little to show is not
  indexed, and the credits and sign-in pages share the site shell.
Packages:
- Agent402-tollbooth 0.13.0, a minor release, answers `--help` and
  `--version`, ships its `deploy/` files, and charges a request with an empty
  User-Agent, except a GET or HEAD of a health path (`healthPaths`, default
  `/healthz` and `/health`; `TOLLBOOTH_HEALTH_PATHS` for the CLI).
- agent402-mcp 0.17.0: `wallet new --help` prints the usage and makes no key.
- The meta-tool adapters pass the server's error body through to the caller.
- The other adapters (elizaos-plugin-agent402 0.3.2 among them) and agent402-openclaw
  add the server's error text to a failed catalog or discovery read.

### 2026-11-24 (agent402-mcp 0.17.0)
Packages:
- Agent402-mcp 0.17.0: `npx agent402-mcp wallet new` makes a fresh wallet key
  on this computer, stores it where `npx agent402-mcp setup` would, and prints
  the wallet's address; the key is never printed, and a key already stored is
  never replaced.
- agent402-client 0.12.1, agent402-tollbooth 0.13.0 and agent402-openclaw
  0.6.2 publish their READMEs with the lead sentence that scopes signed
  receipts to successful direct calls.
- Agent402-mcp 0.17.0: no daily budget is written or applied by default;
  `setup` and `wallet new` print how to set `AGENT402_MAX_USD_PER_DAY`, and
  the $5 per-call cap is unchanged.
- agent402-langchain 0.2.13, agent402-ai-sdk 0.2.14, agent402-openai-agents
  0.1.14 and agent402-google-adk 0.1.14 refuse a paid call listed above $5 by
  default (`maxPerCallUsd`; `0` or `off` turns it off), take an opt-in
  `dailyLimitUsd`, and refuse a proof-of-work challenge above 28 bits;
  the Python adapter does the same from its next PyPI release, through
  `max_per_call_usd` and `daily_limit_usd`, its own option names.
- agent402-openclaw 0.6.2, agent402-agentkit 0.2.1, agent402-anthropic-tools,
  agent402-openai-tools, agent402-llamaindex and agent402-strands 0.2.2 ship
  TypeScript declarations, as do the four adapters above.
- Agent402-tollbooth 0.13.0 charges Claude-SearchBot, MistralAI-User,
  GoogleOther and other current AI crawlers by default, and refuses to start
  in one line when its facilitator does not settle the configured network.
Site:
- Every install line on the site and in the docs pins agent402-mcp 0.17.0.

### 2026-11-24 (thirty retired tools)
Tools:
- onchain-sql-week, onchain-sql-range and fred-release-observations are
  retired and answer 410 naming onchain-sql, onchain-sql and us-macro-series.
  A partial onchain-sql walk no longer lists longer routes.
- solana-rpc, x-post-counts, x-trends, fc-cast-search, fc-cast-metrics,
  fc-channel-feed, fc-trending, fc-user-casts, fc-cast, fc-cast-replies,
  fc-channel, fc-user-search, farcaster-profile, farcaster-by-address,
  options-summary, crypto-options-chain, options-ticker, sol-swap-quote,
  sol-token-lookup, judge-vision, judge-locate, judge-long, fred-search,
  fred-series-info, fred-release-calendar, crypto-news and gravatar-check are
  retired and answer 410 and name none. The three judge previews answered at
  POST /v1/judge/vision, /v1/judge/locate and /v1/judge/long, and the 410 for
  the last points to /v1/judge; options-chain names none now that its pointer
  is retired.
- Sol-price reads each mint's price, 24-hour change and liquidity from the
  deepest DEX pair that trades it; its route and answer fields stay, and a new
  `priceFrom` field says whether the mint was the pair's base or quote token.
Skill packs:
- macro-economics, macro-dashboard and macro-context read the same series
  without the release calendar step, and their prices follow.
Site:
- /markets lists perpetuals, market signals and DeFi, without an options
  group.

### 2026-11-24 (fred-series from its publishers; code execution retired)
Tools:
- code-run and code-run-pro are retired and answer 410 and name none: code
  execution is no longer offered.
- fred-series now reads each series from the agency that publishes it and
  serves a published list of FRED series IDs (90) instead of any FRED ID:
  labor and price series (UNRATE, UNRATENSA, U6RATE, CIVPART, EMRATIO,
  UNEMPLOY, CLF16OV, CE16OV, PAYEMS, USPRIV, MANEMP, CES0500000003, AHETPI,
  AWHAETP, AWHNONAG, JTSJOL, JTSJOR, JTSHIR, JTSQUR, CPIAUCSL, CPIAUCNS,
  CPILFESL, CPIUFDSL, CPIENGSL, CUSR0000SAH1, PPIACO, PPIFIS) from the Bureau
  of Labor Statistics; GDP and GDPC1, and monthly personal income and outlays
  (PCEPI, PCEPILFE, PCE, PCEC96, PI, DSPI, PSAVERT) from the Bureau of
  Economic Analysis; the Treasury constant maturities (DGS1MO through DGS30),
  the T10Y2Y and T10Y3M spreads, the real yields DFII5 through DFII30 and the
  T5YIE and T10YIE breakeven rates from the Treasury's daily par yield curves;
  M1SL, M2SL, M1NS and M2NS (H.6), the exchange rates DEXUSEU, DEXUSUK,
  DEXUSAL, DEXJPUS, DEXCHUS, DEXCAUS, DEXMXUS, DEXSZUS, DEXKOUS, DEXINUS,
  DEXBZUS and the dollar indexes DTWEXBGS, DTWEXAFEGS, DTWEXEMEGS (H.10), and
  MPRIME, TB3MS, TB6MS, TB1YR and GS1 through GS30 monthly (H.15) from the
  Federal Reserve Board; DFF, EFFR, FEDFUNDS, SOFR and OBFR from the Federal
  Reserve Bank of New York; and GFDEBTN from Treasury Fiscal Data. Each answer
  carries its publisher's credit and terms link. Other IDs, including licensed
  series such as SP500 and Freddie Mac's mortgage rates, answer 404 with the
  supported list. What changed for a caller: FRED's frequency codes other than
  d, w (or wef), m, q, sa and a now answer 400; with no startDate a BLS series
  answers its last 10 years and a daily Treasury or H.10 series its last 2
  calendar years; a Treasury window may touch at most 10 calendar years and an
  H.10 window starts at most 10 years back; and a publisher file this server
  does not hold yet can answer 503 with Retry-After. The route, the other
  inputs, the answer shape and the price are unchanged; units, frequency, the
  spreads and the breakeven rates are computed here and marked derived.

## v2.14.0 - 2026-11-23

### 2026-11-23 (redact, then chat)
Tools:
- POST /api/redact-chat masks email addresses, card-like digit runs, US SSNs
  written 123-45-6789, US-style phone numbers and IPv4 addresses on this
  server, then sends only the masked text to a chat model in one paid call. It
  is model-backed; the masking is pattern-based and other forms pass unmasked,
  so review the text for anything else sensitive.

### 2026-11-23 (start here page)
Site:
- A new /start page gives the one step that adds Agent402 to Claude desktop,
  Claude Code or Cursor, lists what runs with no wallet, and shows how to pay
  from a wallet holding USDC on Base.
Docs:
- The /start and /base pages, payment.info, /llms.txt, the README and the wiki
  say that an x402 exact payment on Base is a signature, so the paying wallet
  needs only USDC, no ETH.

### 2026-11-23 (agent402-mcp 0.16.0 and agent402-client 0.12.0)
Packages:
- Agent402-mcp 0.16.0: `npx agent402-mcp setup` asks for the wallet key once
  and keeps it in the OS keychain (where none is available, in a file only
  your user can read).
- agent402-mcp 0.16.0 reads a key with or without its `0x` prefix, adds
  optional daily and monthly spending caps kept across restarts, and saves
  media answers as files, with small images also kept inline.
- agent402-client 0.12.0: `normalizeEvmKey` reads a private key with or
  without its `0x` prefix, and names the setting in its error, never the
  value.
Site:
- Every install line on the site and in the docs pins agent402-mcp 0.16.0.

### 2026-11-23 (prepaid credits purchases and controls)
Credits:
- On a server with `CREDITS_SALES=on` and its private credits table set,
  smaller credit packs are on sale, and a pack above the daily purchase limit
  is not offered.
- On a server with `CREDITS_SALES=on` and its private credits table set, a
  credits purchase is made signed in to the balance page at /credits/account,
  and `POST /api/credits/checkout` answers 401 with the sign-in address.
- On a server with `CREDITS_SALES=on` and its private credits table set, the
  balance page at /credits/account sets a daily and a per-call spending limit
  on each key and revokes a key.

### 2026-11-23 (credits keys protected)
Credits:
- A credits key is frozen while a dispute of the payment that loaded it is
  open, and while a fraud warning on that payment is reviewed; its unspent
  balance goes back to that payment's card.
- When a dispute of one payment on a topped-up key is decided against us, only
  that payment's share comes off the balance.
- `POST /api/credits/revoke` with a key in the Authorization header disables
  that key at once, with the same answer for every key.
- A request whose address carries a credits key or a connector token is
  refused with a 400 before it is read, and the answer never repeats it.

### 2026-11-23 (connect an app to your credits)
MCP:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, an app added at /mcp/credits signs you in with an emailed code
  and pays for paid tool calls from your credits balance under a daily cap you
  set.
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, a first purchase starts from the same sign-in at /mcp/credits,
  and /start and payment.info name that address.
Credits:
- On a server with `CREDITS_SALES=on`, `MCP_OAUTH=on` and its private credits
  table set, the balance page lists each app connected at /mcp/credits with
  its spend today, changes its daily cap and disconnects it.

### 2026-11-23 (another Tempo dollar token)
Payments:
- On a server that offers Tempo and sets `TEMPO_CURRENCY=usdc,ousd` (or lists
  `ousd` among its Tempo tokens), the Tempo rail also takes OUSD as its own
  challenge, and a refund of an OUSD payment goes back in OUSD.

### 2026-11-23 (signed agent requests labeled)
Payments:
- On a server that sets `WEB_BOT_AUTH=on`, a request signed by Visa CLI under
  the Trusted Agent Protocol is labeled as that agent in the traffic rollup;
  prices, limits and payment are unchanged.

## v2.13.0 - 2026-11-22

### 2026-11-22 (speech model headers)
Gateway:
- Every speech answer, an idempotent replay included, names the model that
  produced it in the `X-Agent402-Model` header, with
  `X-Agent402-Model-Fallback: 1` when a model other than the one named served
  it.

### 2026-11-22 (named speech model length)
Gateway:
- On a server that lists it in `NAMED_AUDIO_MODELS`,
  `elevenlabs/eleven-v3-conversational` takes up to 1,000 characters on
  `/v1/audio/speech`, listed on its `/v1/models` entry.

### 2026-11-22 (chain names on the router and index)
Router:
- `/api/route?network=` and `/api/index/tools?network=` accept the short name
  of every chain we list (celo, monad, avalanche, sei, optimism, stellar,
  algorand and the rest).

### 2026-11-22 (MCP connector JSON answers)
MCP:
- The hosted MCP connector answers JSON to clients that accept JSON without
  naming an event stream, and the `memory.read` MCP listing now carries
  example arguments.

### 2026-11-22 (parse tools)
Tools:
- Five new tools, free through proof of work: number-words, encoding-detect,
  log-timestamps, csv-aggregate and json-lint.
- time-convert takes a `zones` list and returns one instant in up to 50 time
  zones in one answer.
- csv-to-json takes delimiter names (semicolon, tab, pipe) or any single
  character other than a quote or a line break.
- json-lint lists a duplicate key up to 200 characters and its path up to
  300 (`keyTruncated`, `keyLength` and `pathTruncated` say when one was cut).
- csv-to-json and csv-aggregate answer 413 before building an answer that
  would pass 5 MB (a long column name repeated per row or per group).

### 2026-11-22 (domain availability)
Tools:
- New domain-availability tool asks the TLD's own registry over RDAP whether a
  domain name is registered; a name under a registration reads registered null
  with the registration in `registeredParent`, registry notices pass through
  as links in `registryNotices`, and lookups to each registry are paced.

### 2026-11-22 (onchain-sql day reads)
Tools:
- onchain-sql: a long-range plain row select on `solana.instructions` that
  runs past the query service's time window is now read one day at a time,
  with partial answers marked in fields.
- onchain-sql: a call read one day at a time sends at most 3 queries in
  all, the whole-range send included; a range with more days answers the
  first ones, and its fields name the limit and where to continue.
- onchain-sql: only a query whose ORDER BY starts with block_time (quoted or
  not) is read one day at a time; any other first key is answered as before.
- A walk that read at least one day is a served answer and is charged at
  this route's price, even when it is partial or holds no rows; a walk that
  read no day answers 422 and is not charged (a Tempo push payment is final
  before the call and is booked as owed). A caller who leaves mid-walk gets no
  further day sent.

### 2026-11-22 (seller-trust wallets)
Router:
- Seller-trust's `routerGate` names the wallet its settled calls were measured
  at (`measuredAtWallet`), the Base payTo the seller's 402 named at our last
  crawl (`crawledPayTo`) with that wallet's own counted calls, and a
  `walletNote` when the two differ.

### 2026-11-22 (regex time limit)
Tools:
- The regex tool's 750 ms limit covers only the pattern's own run; a
  catastrophic pattern is still stopped and not charged.

### 2026-11-22 (directory network filter)
Index:
- The tool directory's network filter (`/api/index/tools?network=`) now
  matches a chain ID exactly, so eip155:10 no longer also returns eip155:100
  listings.

### 2026-11-22 (identifier checks, build logs, JSON repair, Solana RPC)
Tools:
- New tools: id-validate checks the format, and the check digits where the
  type has them, of BIC, NINO, CPF, CNPJ, ABN, SEDOL, ISIN, LEI and Norwegian
  organization numbers; build-log-triage finds and classifies the first real
  error in a CI log; json-repair fixes broken JSON and lists its fixes;
  solana-rpc offers read-only Solana mainnet JSON-RPC.
- solana-rpc reads raw account bytes through a dataSlice of at most 64 KB
  (or jsonParsed), takes getTokenAccountsByOwner with a mint filter, and
  serves a large block's signatures as the first 1,000, marked partial.

### 2026-11-22 (onchain-sql range and week)
Tools:
- New: onchain-sql-range reads up to 31 days of a plain row select on
  solana.instructions in one call (x402 exact on EVM chains, as a job), and
  onchain-sql-week up to 7 days on every payment rail, Solana included;
  a partial onchain-sql walk lists the routes that cover its range in
  `longerRange`.

### 2026-11-22 (Solana fee payer status)
Operations:
- `/api/gateway-status` adds `solanaFeePayer` (ok, low, empty, unknown or
  off): a status word for whether the fee payers of the Solana facilitators
  that take quotes can cover settlements; no balances are shown.

## v2.12.1 - 2026-11-22

### 2026-11-22 (agentic commerce)
Site:
- The lead line now reads: Agent402 is the payment and trust layer for
  agentic commerce, and the glossary defines agentic commerce, with Agentic
  Finance (AIFI) as its applied finance layer.

## v2.12.0 - 2026-11-22

### 2026-11-22 (settle-first calls)
Payments:
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, some calls are
  paid before they run; a failed one can be retried free with the same
  payment, or is owed and refunded after review. This covers model calls and web search and
  answers, image generation, speech, transcription, judgment and code runs.
- On a server that does not set `GATEWAY_SETTLE_FIRST=off`, a payment whose
  settle-first call failed can be sent again at most twice; a third resend
  runs nothing, is not charged again, and returns its refund status.

### 2026-11-22 (settle deadlines and card captures)
Payments:
- On Base, Polygon, Arbitrum, Optimism, Avalanche, Celo, Monad and Sei, a
  USDC payment whose transfer is already on chain is served as soon as the
  chain shows it, without waiting for the facilitator's answer.
- A settlement that does not confirm within its network's limit (60 seconds;
  20 seconds on Celo) is answered as unconfirmed rather than held, and a
  transfer that lands afterwards is booked as owed and refunded after review.
- Sending the same payment again for the same call after its transfer lands
  returns the call's answer, and any refund booked for it is canceled.
- A card payment whose capture Stripe answers from an earlier request's
  record is reported as not confirmed and reviewed, never as uncharged.
- Card captures that Stripe has not confirmed are read back automatically
  and closed once Stripe settles them.
Tools:
- When the access-key check, Office, image, HTML or PDF queues are full of
  one caller's work, a call from someone else still gets a place.
- feed-parse and xml-to-json parse in an isolated worker, so a large feed or
  XML document no longer holds other requests.

### 2026-11-22 (price webhook notices, the seller manifest and a retirement)
Tools:
- Price webhooks now announce a watched tool that is retired or no longer
  served, once, with `to: null` and a status, and a working subscription is
  never removed to make room for a new one.
- New: vat-validate checks an EU VAT number's format and check digits
  offline for all 27 member states plus XI (Northern Ireland), free with
  proof of work.
- market (GET /api/market/tick) joins the routes that are retired and answer
  410; market names crypto-price as the replacement.
Surfaces:
- /sell documents the manifest shape the index reads and the same-origin
  rule.
- The index also reads a manifest's items array.
- Tool search finds the right tool for plurals, version numbers, common
  synonyms and question-shaped requests, and splits two-part tasks into a
  plan.
- Every /tools page now carries a sitemap lastmod.
- Chain pages' activity charts and the revenue view now resume from their
  stored scan state after a restart, reading only new blocks.

### 2026-11-22 (wallet subscription renewals retried)
Payments:
- On a server with MPP subscriptions on, a wallet subscription whose renewal
  fails is retried on a schedule through its grace window and canceled only
  if every retry fails.

### 2026-11-22 (Tempo network fees paid by the server)
Payments:
- On a server that sets `TEMPO_GAS_SPONSORSHIP=on`, Tempo buyers can have
  their network fee paid by Agent402 on a challenge that offers it; past a
  limit the challenge is the ordinary one and the buyer pays its own fee.

### 2026-11-22 (a spend floor for a returning wallet's paid day)
Pricing:
- On a server that sets `RETURNING_WALLET_PRICE=on`, a returning-wallet paid
  day counts only when the wallet spent at least the per-day floor
  (`RETURNING_WALLET_MIN_DAY_SPEND_USD`) that UTC day.
