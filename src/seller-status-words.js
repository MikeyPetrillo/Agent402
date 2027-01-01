// The status words a seller reads on its listing, in one place: each word, what
// it means and what the seller can do about it. Served as /sell/status-words,
// read by the seller status page (/marketplace/seller/<host>) and by /sell's
// router table.
//
// ONE SOURCE PER WORD. Where the code that emits a word already carries its
// sentence (the router's DISPATCH_REASONS and DISPATCH_DETAILS, the paywall's
// PAYWALL_REASONS, the re-check's RECHECK_NOT_MEASURED_REASONS), the meaning
// shown is that sentence, read from that object, so the page and the JSON
// cannot word a reason differently. This module adds the "what you can do"
// beside it, and the meaning of the words no legend object holds (the
// reputation words, the listing fields, the registration answers).
// scripts/test-seller-status-words.js fails when one of those objects, or a
// word the index source emits, has no entry here.
//
// What is written here is what a seller can do and see. No threshold, sample
// size or ranking rule is typed: where a figure matters the entry points at
// the seller's own status page or its own JSON. The one level that is stated
// is the proven-seller level (provenLevelText below), and its two figures are
// the gate's own values handed in at render time, never typed here.
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { DISPATCH_REASONS, DISPATCH_DETAILS } from "./dispatch-eligibility.js";
import { PAYWALL_REASONS } from "./paywall-reasons.js";
import { RECHECK_STATUSES, RECHECK_NOT_MEASURED_REASONS, RECHECK_PATH, WINDOW_DAYS } from "./seller-reputation.js";

export const STATUS_WORDS_PATH = "/sell/status-words";
export const SELLER_STATUS_PATH = "/marketplace/seller";

// Moving hosts, as /sell and every status page say it. The proofs and what
// each one does are succeedsOrigin's and registerOriginNow's (src/x402-index.js,
// whose SUCCESSION_PATH the file's path is held to by the test): either proof
// carries the first-listed date (src/stats.js recordSellerRegistrationSeen)
// and nothing else, and only the two files replace the old listing.
export const MOVE_FILE_PATH = "/.well-known/agent402-succession";
export const MOVE_PROOF_HTML = `Prove the move in one of two ways. Serve a JSON file at <code>${MOVE_FILE_PATH}</code> on each host: <code>{"succeeds":"https://YOUR-OLD-HOST"}</code> on the new one and <code>{"succeededBy":"https://YOUR-NEW-HOST"}</code> on the old one. Or have both hosts ask for payment to the same wallet address on the same network.`;
export const MOVE_RESULT_HTML = "Only the date you were first listed carries over. With the two files, the new listing also replaces the old one, whose status page then says where it went; keep both files up. With the shared wallet alone, the old listing stays as it is.";
/** Where the status page's form sends a caller back to: the fixed prefix and
 *  the one name after it, percent-encoded whole. Built from the decoded name,
 *  never from the request path as it came, so the address always stays on
 *  this host whatever slashes, backslashes or dots the name holds. A name
 *  with a bad escape is encoded as it came. */
export function sellerStatusReturnPath(requestPath) {
  const tail = String(requestPath || "").slice(SELLER_STATUS_PATH.length + 1);
  let name = tail;
  try { name = decodeURIComponent(tail); } catch { /* a bad escape: the text as it came, encoded below */ }
  return `${SELLER_STATUS_PATH}/${encodeURIComponent(name)}`;
}
/** A host or path seller as the status page names it: no scheme, no query
 *  or fragment, no trailing slash. Reads its text in one pass (a pattern
 *  anchored at the end rereads a long run of slashes). */
export function bareSeller(originOrHost) {
  let s = String(originOrHost || "").trim().replace(/^https?:\/\//i, "");
  for (const mark of ["?", "#"]) { const at = s.indexOf(mark); if (at >= 0) s = s.slice(0, at); }
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}
/** The status page of one host or path seller. */
export function sellerStatusHref(originOrHost) {
  const bare = bareSeller(originOrHost);
  return `${SELLER_STATUS_PATH}/${bare.split("/").map(encodeURIComponent).join("/")}`;
}

const cap = (s) => { const t = String(s || ""); return t ? t[0].toUpperCase() + t.slice(1) : t; };
const sentence = (s) => { const t = cap(s).trim(); return /[.!?]$/.test(t) ? t : `${t}.`; };

const ANSWER_402 = "Answer a bare unpaid request to every paid route with its 402, before you validate input. A route that needs a query parameter or a body still has to return its 402 to an empty request.";
const RECHECK_HOW = `Ask for a re-check: POST ${RECHECK_PATH}?seller=<your host>.`;
const REREGISTER = "Registering the origin again at /sell re-reads your documents and re-checks every route now.";

// What the router needs before it buys a market data route for a buyer
// (src/licensed-market-data.js), in the words the glossary and the status
// page both use, and the label on anything a seller's own documents state.
export const LICENSED_MARKET_DATA_NEEDS = "For the router to buy a market data route for a buyer, we need two things from its seller: where the route's data comes from, and the terms that let it be passed on to a buyer through a router. The router buys such a route only after a person here has read both.";
export const SELLER_STATED_LABEL = "stated by the seller, not checked by us";

// What a seller can do about each router verdict (routerDispatchReason and
// routerDispatchByChain.<chain>.reason on /api/index?seller=<host>). The
// meaning beside each is DISPATCH_REASONS' own sentence.
const ROUTER_DO = {
  eligible: "Nothing. The router buys from you when a buyer asks it for an outside seller and your route matches the task.",
  local_catalog: "Nothing. This verdict is given only to this host's own tools.",
  crawl_failed: `Serve your manifest, OpenAPI document or llms.txt at a public URL that answers with a parseable body. The next successful read restores routing. ${REREGISTER}`,
  no_supported_route: "Advertise at least one chain the router pays on, alongside any others you support. Your status page lists the chains it read from you and the chains the router pays on.",
  price_unknown: `${ANSWER_402} With no 402, no price can be read, and the router never spends against an unknown one.`,
  network_unknown: `${ANSWER_402} The route answered the probe with something other than a 402, so no chain was learned.`,
  usdc_domain_mismatch: "Advertise the token's own EIP-712 name in the accept's extra (\"USD Coin\" for Base USDC). Until then no stock buyer can pay you, ours included.",
  gateway_rail_unsupported: "Nothing to fix: your batched rail works for buyers that speak it. To be routable today as well, add a second accept on the same chain signed under the token's own EIP-712 domain.",
  payment_method_unsupported: "Offer the standard exact scheme, where the buyer signs a USDC authorization and the facilitator settles it. A 402 that asks the buyer to send a transfer and prove it afterwards cannot be paid by a stock x402 buyer, ours included.",
  extension_unsupported: "Declare the payment-identifier extension as the spec defines it ({ info: { required: boolean } }) on an x402 v2 challenge, with a schema that admits the extension's id format, or mark it optional. Until then the router does not buy the route; buyers that can fill your declaration still pay you directly.",
  route_malformed: "Give each route as a path string, or a resource URL string or a resource object whose url is a string, so the crawler reads the path you serve.",
  url_template: "Serve concrete paths; the router never buys a templated path such as /items/{id}.",
  listed_only: "Nothing to fix on the listing: the router lists you and does not buy from you. Buyers can still find and pay you directly.",
  category_excluded: "Nothing to fix: the route stays listed, buyers can still call it directly, and your other routes are judged on their own.",
  people_data_delivered: "Nothing to fix on the listing: the router lists you and does not buy from you. Buyers can still find and pay you directly.",
  settlement_required: "If the verdict also carries unprovenTier: true, there is nothing to fix: you are callable now in the unproven lane, and payments from real outside buyers move you up.",
  settlement_self_funded: "Payments made with USDC your own paid wallet sent the payer are netted out. Only buyers' own money counts.",
  settlement_checked_at_pay_time: "Nothing to fix on the listing. On this chain the router reads your payTo's recent inbound USDC when a buyer's call reaches you; payments from real outside buyers are what it reads.",
  delivery_failing: "Recent paid calls from the router to you, for different requests, did not deliver. It tries you again once a paid call to you delivers or the memo of those calls expires; fix the failing route first.",
};
// A priced route we hold no 402 from (src/server.js PAYWALL_UNVERIFIED, whose
// legend is longer): the routes table of a status page links here.
const PAYWALL_UNVERIFIED_ENTRY = ["this route has a listed price, and none of our unpaid requests to it has been answered with a 402 yet", "Check that the route answers an unpaid request with its 402. The crawl reads it on its own; registering the origin again at /sell asks for a fresh read."];
// The detail a settlement_required verdict may carry (routerDispatchByChain.<chain>.detail).
const ROUTER_DETAIL_DO = {
  licensed_market_data: `Nothing to fix on the listing, and nothing here changes it: the route stays in the index and buyers can pay you directly. ${LICENSED_MARKET_DATA_NEEDS} Write to ${COMPANY_MAILBOXES.operator} with both, from an address at the listed domain. What your own documents state about a route, such as a documentation link, is shown on your status page as ${SELLER_STATED_LABEL}; it does not change this verdict.`,
  evidence_payto_mismatch: "Have your 402 ask to be paid at the wallet your settlement history is on, or keep selling from the wallet it names now: history counts where that wallet is paid.",
  evidence_payto_unverified: `${ANSWER_402} Once the live 402 on Base names your wallet, its history counts.`,
  evidence_payto_shared: "Nothing to fix if you sell through a shared settlement contract: only payments measured on your own URLs count for you. A payTo of your own makes your history yours.",
};

const PAYWALL_DO = {
  answered_free: "If the route is meant to be paid, put the 402 before the handler so an unpaid request never gets the answer. If it is free on purpose, mark it free in your documents.",
  auth_required: "The index lists routes an agent can pay with no account. Answer an unpaid request with a 402 instead of a 401 or 403, or keep the route out of your manifest.",
  redirected: "Serve the 402 at the listed URL itself, or list the URL the redirect ends at.",
  client_error: `${ANSWER_402}`,
  server_error: `Fix the route so an unpaid request gets its 402 instead of a 5xx, then ${RECHECK_HOW.replace(/^Ask/, "ask")}`,
  probe_malformed: `${ANSWER_402} An example request in your OpenAPI document also lets our probe send a well-formed one. This reading is no mark against you.`,
  probe_incomplete: `Check that the route answers an unpaid request within a few seconds from outside your network. This reading is no mark against you. ${RECHECK_HOW}`,
};

const RECHECK_STATUS_ENTRY = {
  none: ["No re-check has been requested for this seller.", `${RECHECK_HOW} Use it after you have fixed something.`],
  scheduled: ["A re-check was accepted and waits for the crawl's next read of your origin.", "Wait. Asking again while one is scheduled changes nothing. Your status page shows the result."],
  measured: ["After your request the crawl read your origin and took a paywall verdict; the record holds both.", "Nothing. Read the words beside each metric."],
  "not-measured": ["On a re-check: the crawl read your listing and took no paywall verdict since the request, or no read was recorded while the request was held; the reason beside it says which. On a route's price: no live read in the window has both the 402 price and a listed price to compare.", "Read the reason beside it (probe_malformed, probe_incomplete, paywall_not_probed or not_read) and follow that entry."],
};
const RECHECK_REASON_DO = {
  probe_malformed: PAYWALL_DO.probe_malformed,
  probe_incomplete: PAYWALL_DO.probe_incomplete,
  paywall_not_probed: `Wait for the next paywall read. ${REREGISTER}`,
  not_read: RECHECK_HOW,
};

const entry = (word, means, todo, extra = {}) => ({ word, means: sentence(means), do: todo, ...extra });

/**
 * Every group of words, in the order a seller meets them. Each entry:
 * `{ word, means, do }`; `field` on the group is where the word appears in
 * GET /api/index?seller=<host> or the answer named.
 */
export const STATUS_WORD_GROUPS = Object.freeze([
  {
    id: "reputation",
    title: "Reputation",
    field: "reputation.verdict, reputation.metrics.<metric>.status and .level",
    intro: `Measured by this server from its own reads of your origin and from purchases its router made for buyers, over a rolling ${WINDOW_DAYS}-day window.`,
    words: [
      entry("scored", "the metric has enough readings in the window to carry a word: high, medium or low", "Nothing. Read the level beside it."),
      entry("high", "the metric, or the overall verdict, is in the top band", "Nothing."),
      entry("medium", "the metric, or the overall verdict, is in the middle band", "Open the metric that reads medium or low: manifestUptime is your documents answering, paywallUptime your paid route answering an unpaid request with a 402, responsiveness how fast it answers, priceMatchesListing the 402 price against the price your documents list, delivery the paid calls our router made to you."),
      entry("low", "the metric, or the overall verdict, is in the bottom band", "Fix what the metric names (see medium), then ask for a re-check. The window is rolling, so older readings leave it as new ones arrive."),
      entry("not-enough-data", "too few readings in the window to score yet. It is not a bad mark, and a new seller starts here", "Keep the origin and its paid routes answering. Readings add up with each read of your origin; your status page shows when each metric was last measured."),
      entry("measurementIssue", "days on which our own crawl failed broadly on our side. Their readings are left out of manifestUptime, paywallUptime and responsiveness", "Nothing. Those days do not count against you."),
    ],
  },
  {
    id: "recheck",
    title: "Re-check",
    field: "reputation.recheck.status and .reason",
    intro: `A re-check asks for a fresh measurement of one seller: POST ${RECHECK_PATH}?seller=<your host>. It is free and needs no account.`,
    words: [
      ...RECHECK_STATUSES.map((w) => entry(w, RECHECK_STATUS_ENTRY[w]?.[0], RECHECK_STATUS_ENTRY[w]?.[1])),
      ...Object.keys(RECHECK_NOT_MEASURED_REASONS).map((w) => entry(w, RECHECK_NOT_MEASURED_REASONS[w], RECHECK_REASON_DO[w], { source: "RECHECK_NOT_MEASURED_REASONS" })),
    ],
  },
  {
    id: "paywall",
    title: "Paywall check",
    field: "paywall.reason",
    intro: "The crawl sends one of your paid routes an unpaid request and expects a 402. A verdict other than a 402 carries one of these reasons. The check is never a payment.",
    words: Object.keys(PAYWALL_REASONS).map((w) => entry(w, PAYWALL_REASONS[w], PAYWALL_DO[w], { source: "PAYWALL_REASONS" })),
  },
  {
    id: "listing",
    title: "Listing fields",
    field: "errorKind (seller-answer, our-read-incomplete), source (manifest, registry, openapi-fallback, bazaar-fallback), toolsCapped, and per route priceKnown, paid, declared, runtimeVerified",
    intro: "What the index holds for your origin and for each route.",
    words: [
      entry("seller-answer", "the last read failed on what your origin answered (a status, a body that did not parse, no route found). The error beside it says what was read", `Fix what the error names, then register the origin again at /sell. ${REREGISTER}`),
      entry("our-read-incomplete", "our own read did not complete (our time limit, our resolver or our size limit). The listing from the last completed read stands", "Nothing, unless it repeats: then check that your documents answer quickly and are not very large."),
      entry("manifest", "the route was read from your own /.well-known/x402 manifest", "Nothing."),
      entry("registry", "the route was learned from a settled payment a public x402 registry recorded, not from a document you serve", "Declare the route in your own manifest so it stays listed whatever a registry holds."),
      entry("openapi-fallback", "your origin served no manifest we could read, so the routes came from your own OpenAPI, agents.json or llms.txt document", "Nothing is wrong. A manifest at /.well-known/x402 is read first and states prices and chains exactly."),
      entry("bazaar-fallback", "your origin served no document we could read, so the listing comes from a public x402 registry's record of it", "Serve a manifest at /.well-known/x402 on the origin. Until a document of your own is read, the listing is a registry's record and not a read of your origin."),
      entry("toolsCapped", "your listing held more routes than the index keeps for one seller. The described routes are kept first", "Describe the routes you most want found; your status page shows how many are held and how many your listing had."),
      entry("priceKnown", "reads false when no usable price is held for the route, so its price reads as not published", ANSWER_402),
      entry("paid", "reads false when your own documents mark the route free, and true when they or a live 402 mark it paid", "If a paid route reads false, state its price in your manifest or annotate the operation in your OpenAPI document."),
      entry("declared", "reads true when your own manifest, OpenAPI, agents.json or llms.txt names the route", "A route you do not declare has to keep answering a live 402 to stay listed. Declare every route you sell."),
      entry("runtimeVerified", "reads false on a request or response contract: the contract is what your documents state, and we have not checked it against a live answer", "Nothing. Keep the schemas in your documents true to what the route accepts and returns."),
    ],
  },
  {
    id: "router",
    title: "Router",
    field: "routerDispatchReason, routerDispatchByChain.<chain>.reason and .detail",
    intro: "Listing and routing are separate: a listed seller can be paid directly by a buyer whether or not our router buys from it, as long as its 402 can be paid. These words say whether our router also buys from you, per chain.",
    words: [
      ...Object.keys(DISPATCH_REASONS).map((w) => entry(w, DISPATCH_REASONS[w], ROUTER_DO[w], { source: "DISPATCH_REASONS" })),
      entry("paywall_unverified", ...PAYWALL_UNVERIFIED_ENTRY),
      ...Object.keys(DISPATCH_DETAILS).map((w) => entry(w, DISPATCH_DETAILS[w], ROUTER_DETAIL_DO[w], { source: "DISPATCH_DETAILS" })),
    ],
  },
  {
    id: "registration",
    title: "Registration answers",
    field: "the answer of POST /api/index/register",
    intro: "What registering an origin can answer.",
    words: [
      entry("listed", "the origin was read and is in the index now", "Open your status page to see what was read."),
      entry("pending", "the origin's turn came and it is being read now; some of its routes are slow to answer", "Open your status page in a minute or two. If the origin is not listed then, its x402 surface could not be verified; registering again retries."),
      entry("queued", "the origin is in the waiting line. It is read automatically when a slot frees up, and listed if that read verifies it. The answer gives your place", "Wait. Registering again while it waits only reports your place."),
      entry("networkWaiting", "registrations from your network already hold the most places one network may hold in the waiting line, so this one did not join", "Register again after one of them has been read."),
      entry("domainWaiting", "another origin on the same domain already holds a place in the waiting line, so this one did not join", "Register this one again after that one has been read."),
      entry("waitlistFull", "the waiting line is full too, so nothing was recorded for this origin", "Register again later. The line moves as slots free up."),
      entry("notPublic", "the origin's host does not resolve to a public address, or could not be looked up just now, so it was not put in line", "Register again once its DNS answers."),
      entry("held", "this hour's registration reads of your host are used, or your origin answered our last read with a Retry-After. Nothing was listed or changed", "Register again after the seconds the answer gives (retryAfterSeconds)."),
      entry("joined", "the origin joined the waiting line with this registration (it rides beside queued)", "Wait, as for queued."),
      entry("removed", "the origin was removed from the index at its owner's request, so registering does not list it", "If you removed it with a file on the origin, change the word in that file to listed and send the same call again (see Manage your listing on /sell). Otherwise write to us from an address at its domain."),
      entry("notLoaded", "this server has not loaded its list of removed origins yet, so it lists nothing new for the moment", "Register again shortly."),
      entry("reverify", "on an origin already listed: what this registration re-read. documentsReread and routesRechecked say whether your documents and your routes' live 402s were read again now, or how long until they can be", "If either was not re-read, register again after the seconds it gives."),
    ],
  },
]);

/** word -> its entries, with the group each sits in (a word can sit in two). */
const BY_WORD = new Map();
for (const g of STATUS_WORD_GROUPS) for (const w of g.words) {
  if (!BY_WORD.has(w.word)) BY_WORD.set(w.word, []);
  BY_WORD.get(w.word).push({ ...w, group: g.id });
}
/** One word's entry, from `group` when the word sits in more than one. */
export function statusWord(word, group = null) {
  const hits = BY_WORD.get(String(word)) || [];
  return (group ? hits.find((h) => h.group === group) : null) || hits[0] || null;
}
/** Every word the glossary holds. */
export const statusWordList = () => [...BY_WORD.keys()];
/** The anchor of a word on the glossary page. */
export const statusWordAnchor = (word, group) => `${STATUS_WORDS_PATH}#${group}-${String(word).replace(/[^A-Za-z0-9]+/g, "-")}`;

// THE PROVEN-SELLER LEVEL IN WORDS (owner decision 2026-12-25). A seller whose
// Base verdict reads settlement_required or settlement_self_funded is told
// what the level is: on its status page, and in the glossary's
// settlement_required row. The two figures are the values the router's gate
// runs on (src/server.js SOR_MIN_SETTLED_TX and SOR_MIN_DISTINCT_PAYERS),
// handed in by the server that renders the page, so the sentence follows a
// changed setting. No other router figure is stated anywhere a seller reads:
// the unproven ceilings, caps, weights, bands and reading counts stay out
// (scripts/test-seller-status-page.js scans for them). With no level handed
// in, or one that is not two positive whole numbers, nothing is said.
export const PROVEN_LEVEL_WORDS = Object.freeze(["settlement_required", "settlement_self_funded"]);
export const PROVEN_LEVEL_CHAIN = "base";
export function provenLevelText(level) {
  const settled = Number(level?.minSettled), payers = Number(level?.minPayers);
  if (!Number.isInteger(settled) || settled < 1 || !Number.isInteger(payers) || payers < 1) return "";
  return `Today that level is ${settled} recent settled payments on Base from at least ${payers} different outside payers. Recent means roughly the last 7 to 30 days, depending on which record we read. Payments funded from the wallet you're paid at, or from our own wallets, don't count. We may change that level over time.`;
}

/** The router rows /sell shows: [reason, what you can do]. */
export const ROUTER_VERDICT_ACTIONS = Object.freeze(Object.keys(DISPATCH_REASONS)
  .filter((w) => w !== "eligible" && w !== "local_catalog")
  .map((w) => [w, ROUTER_DO[w]]));

// The lookup form (GET /marketplace/seller?host=<host> redirects to the
// host's status page) and its styles, for the pages that carry it: the status
// page, the glossary and /sell. No script.
const escAttr = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const SELLER_LOOKUP_CSS = `.ss-form{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:0 0 var(--sp-4);max-width:560px}
.ss-form input{flex:1;min-width:0;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-mono);font-size:var(--fs-sm);padding:var(--sp-2) var(--sp-3)}
.ss-form label{flex-basis:100%;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint)}
.ss-form .ss-check{display:flex;gap:var(--sp-2);align-items:flex-start;color:var(--ink)}
.ss-form .ss-check input{flex:none}`;
export function sellerLookupForm({ value = "", id = "ss-host", label = "Your API's host" } = {}) {
  return `<form class="ss-form" method="get" action="${SELLER_STATUS_PATH}" role="search">
  <label for="${escAttr(id)}">${escAttr(label)}</label>
  <input id="${escAttr(id)}" type="text" name="host" value="${escAttr(value)}" placeholder="api.example.com" autocapitalize="none" autocorrect="off" spellcheck="false" required>
  <button class="btn btn-secondary" type="submit">Check status</button>
</form>`;
}
