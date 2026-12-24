#!/usr/bin/env node
// Bazaar presence check: is every route of ours in the CDP discovery listing?
//
// Routes have been observed to leave the listing inside the 30-day window
// the keep-alive passes cover (2026-11-14: two routes, settled 17 days and
// less earlier, left the listing for up to an hour and returned after a
// settlement of ours). This check reads the listing every few hours
// (.github/workflows/bazaar-presence.yml) and decides three things:
//
//   which routes to buy   A route is missing when every full pass of the
//                         listing lacks it (walkAgreed, two passes at least,
//                         a third when they disagree), so a page shift
//                         between requests never reads as a missing row. A
//                         missing route is bought once per absence: on the
//                         first check that finds it missing, never again
//                         while it stays missing. Exempt kinds are never
//                         bought (scripts/lib/keepalive-plan.js exemptKind:
//                         quoted with no fromInput, model-priced, the route-execute tiers and
//                         every route whose effect outlives the answer, but
//                         for the ones CLEANUP_BUYS lists). A
//                         route at or under the ceiling is bought under one
//                         pair of caps: the whole buy is refused when it holds
//                         more than MAX_ROUTES routes or its list prices
//                         together are over MAX_SPEND_USD. A route above it
//                         (aboveCeilingRoutes: report products and premium
//                         tiers, which the twice-monthly pass also buys, and
//                         a route-execute tier with its cleanup rule, which
//                         it does not) is bought apart, under its own pair,
//                         filled cheapest first (one an earlier check left
//                         waiting first) while the buy stays within
//                         ABOVE_MAX_ROUTES routes and ABOVE_MAX_SPEND_USD: a
//                         route with no room waits, missing, for a later
//                         check; one over the caps alone is refused and asked
//                         again on each check (cappedFill).
//                         HOLD_BUY=1 (a keep-alive
//                         pass is running or queued) buys nothing and
//                         remembers no buyable route, so the next check
//                         treats it as new again. Catalog rows are keyed by
//                         method and path (a GET and a POST may share a
//                         path); the listing is keyed by path.
//   whether to page       ONE issue opens when a route is missing on two
//                         readable checks in a row (the first check bought
//                         it, or could not), whatever its kind but one: a
//                         lasting-effect route with no cleanup rule (no check
//                         here can buy it; notBuyableHere) is named in the
//                         log as not buyable here and never pages. A
//                         lasting-effect route WITH a cleanup rule
//                         (keepalive-plan.js CLEANUP_BUYS: browser-session,
//                         whose example opens a session and closes it in the
//                         same paid step; decide-execute, whose fromInput runs
//                         two of our own pure-CPU tools and buys from no
//                         outside seller; price-webhook, coin-alert and
//                         policy-alert, whose examples name a documentation
//                         host, for which nothing is stored or sent; the
//                         memory writers and feedback, bought through a
//                         cleanup sequence that ends with nothing kept or
//                         counted; route-execute-plus, -mid, -max and -pro,
//                         whose body runs one of our own pure-CPU tools in
//                         process) is bought like any route, by the buy its
//                         list price puts it in, and
//                         once more when a check before left it unbought as
//                         lasting-effect or route-execute. And when
//                         the listing or our catalog has been unreadable on
//                         UNREADABLE_PAGE_AFTER checks in a row. It closes
//                         on a readable check with no repeat miss.
//   what to remember      The routes missing now and the unreadable streak,
//                         for the next check (the workflow keeps the file in
//                         the Actions cache). An unreadable check keeps the
//                         previous missing set, buys nothing and closes
//                         nothing. A reading that has not completed
//                         within READ_DEADLINE_MS is unreadable.
//   MCP tool listings     The connector's fixed-price flagship tools are listed
//                         as MCP tools too (scripts/lib/mcp-listings.js), one
//                         feed row each at /mcp#<tool>. The check reads them
//                         beside the routes. One that has never been seen in
//                         the listing is not yet listed: it is logged and
//                         counts as nothing. Once seen (the state remembers
//                         the tool names), a listing that leaves is missing:
//                         the log names it on every check, and on the second
//                         check in a row ONE issue of its own opens
//                         (MCP_ISSUE_TITLE, fixed text, never edited; the
//                         route issue never lists a listing), whether or not
//                         the scheduled MCP listings pass is on
//                         (BAZAAR_MCP_KEEPALIVE). It closes on a readable check
//                         with no listing missing twice in a row. A listing
//                         that was seen and left is bought once per absence,
//                         like a route: on the first check that finds it
//                         missing from every pass, never again while it stays
//                         missing (a payment on the HTTP route does not
//                         restore it; scripts/refresh-bazaar.js MODE=mcp does,
//                         through the connector, with the explicit list this
//                         writes). Exempt kinds and unpriced listings are not
//                         bought; the whole MCP buy is refused when its list
//                         prices together are over MCP_MAX_SPEND_USD (unset:
//                         the live listings' list prices together). HOLD_BUY
//                         holds it as it holds the routes.
//   retired listings      An MCP tool listing the server no longer offers
//                         (RETIRED_MCP_LISTING_TOOLS: a deliberate flagship
//                         change) is expected to leave: it is never a catalog
//                         row, so never missing and never paged; the state
//                         drops it from the seen set, and the log names one
//                         still in the feed as retired, expected to age out.
//   feed lag              The public feed lags CDP's own index: a route
//                         bought minutes ago can be indexed and still absent
//                         from the feed for over an hour. So before a route
//                         counts as missing, the check asks CDP's validator
//                         about it (scripts/bazaar-validate.js validateOne).
//                         One the validator reports indexed (index.active)
//                         and valid, with a crawl at most FEED_LAG_GRACE_MS
//                         before the check, on a check at most
//                         FEED_LAG_GRACE_MS after the first check that found
//                         it absent (the state's absentSince), is pending the
//                         feed: not missing, not bought,
//                         not paged, and named in the log. A route reported
//                         invalid or not indexed, a read that fails, a crawl
//                         date that is absent, older or in the future, and every route past
//                         VALIDATE_MAX_PER_RUN stay missing as before. Only
//                         routes the feed lacks are asked, one at a time, the
//                         ones missing on the check before first, inside the
//                         reading's deadline and VALIDATE_PHASE_MAX_MS. The MCP
//                         tool listings are not asked: the validator probes
//                         an HTTP route for its 402, and a listing's offer
//                         rides a tool result.
//   stale cards           A card in the feed says what its route's 402 said at
//                         the last settlement the facilitator observed. Each
//                         card of ours is read against /api/pricing
//                         (scripts/lib/card-drift.js): an amount that is no
//                         price (class "amount": not a whole number, above a
//                         hard ceiling, or far above the most the route can
//                         ask on that network), an asset or a network not
//                         offered or retired ("asset", "network"), a scheme the
//                         route no longer offers ("scheme"). A route whose card
//                         every pass that holds it reads stale is bought once
//                         per episode through the same buy steps, in the room
//                         the missing routes leave under the same caps, most
//                         urgent class first, then the longest waiting; the
//                         rest wait for a later check (a rolling queue). A buy
//                         step that failed is sent once more. Exempt kinds are
//                         named and never bought. The log names each stale
//                         route and its fields, never an amount. ONE issue
//                         (CARD_ISSUE_TITLE, the fixed neutral text) opens
//                         when an "amount" card is still read stale
//                         STALE_CARD_PAGE_AFTER checks after its buy, and
//                         closes on a readable check with none.
//   lost state            With no saved state and an issue open, a route the
//                         issue already lists counts as a repeat miss (never
//                         bought again, the issue updated), and the issue is
//                         never closed while any route is missing. With the MCP
//                         listing issue open, that check holds it as is and
//                         records no absent listing as seen or missing; only a
//                         listing observed in the reading becomes seen.
//
// Reads only: /api/pricing and the listing. The buys are scripts/refresh-bazaar.js:
// MODE=missing with the slugs this writes (REQUIRE_SLUGS=1), once for the
// routes at or under the ceiling and once for those above it, each reading the
// listing again and buying only what is still missing then; and MODE=mcp with
// the MCP listings this writes.
//
// The run logs and the issue are public: nothing here prints a price, a total
// or a cap, and the issue carries route paths of ours and fixed words only.
//
// Env: TARGET_URL (default https://agent402.tools), BAZAAR_REGISTRY_URL,
// STATE_FILE (read and rewritten), OUT_DIR (body.md), OPEN_ISSUE (the number
// of the open issue, empty when none), OPEN_ISSUE_BODY_FILE (its body),
// MCP_OPEN_ISSUE (the open MCP listing issue's number), CARD_OPEN_ISSUE (the
// open stale card issue's number), HOLD_BUY,
// MAX_SPEND_USD, MAX_ROUTES, ABOVE_MAX_SPEND_USD, ABOVE_MAX_ROUTES,
// MCP_MAX_SPEND_USD (each empty: its default), UNREADABLE_PAGE_AFTER,
// READ_DEADLINE_MS, BAZAAR_MCP_KEEPALIVE ("on": the scheduled MCP listings
// pass runs; the log says so). Writes out/body.md and out/mcp-body.md, and
// slugs=, max_price=, above_slugs=, above_max_price=, above_cap=, stale_slugs=,
// mcp_slugs=, mcp_cap=, action=, mcp_action=, card_action= to $GITHUB_OUTPUT (a cap goes only to the
// buy step's own setting, never to a log line).
// Exit: 0 (a refusal and an unreadable listing included), 2 bad usage.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { walkAgreed, BAZAAR_REGISTRY_URL } from "./listing-coverage.js";
import {
  exemptKind, isCreditsOnlyRow, cleanupBuyOf, aboveCeilingRoutes, usdMicros, planMicros, microsToUsd, passMicros, spendCapVerdict, routeCountVerdict, capOr,
  PRESENCE_MAX_SPEND_USD, PRESENCE_MAX_ROUTES, PRESENCE_ABOVE_CEILING_MAX_SPEND_USD, PRESENCE_ABOVE_CEILING_MAX_ROUTES,
} from "./lib/keepalive-plan.js";
import { validateOne } from "./bazaar-validate.js";
import { mcpListingRoutes, mcpToolOfResource, mcpListingKey, mcpListingSlugOf, RETIRED_MCP_LISTING_TOOLS } from "./lib/mcp-listings.js";
import { offerFromPricing, staleCardRoutes } from "./lib/card-drift.js";
import { lagWait } from "./lib/lag-wait.js";
import { pushAll } from "./lib/spread-safe.js";

export const DEFAULT_MAX_ROUTES = PRESENCE_MAX_ROUTES;
export const DEFAULT_MAX_SPEND_USD = PRESENCE_MAX_SPEND_USD;
export const DEFAULT_ABOVE_MAX_ROUTES = PRESENCE_ABOVE_CEILING_MAX_ROUTES;
export const DEFAULT_ABOVE_MAX_SPEND_USD = PRESENCE_ABOVE_CEILING_MAX_SPEND_USD;
export const UNREADABLE_PAGE_AFTER = 3;
// A route pages only once it has been absent this long, counted from the
// first check that found it absent (the state's absentSince). The listing
// drops rows for hours and they return unaided, and two checks in a row can be
// under an hour apart (the fallback schedule), so a count of checks paged on
// absences that ended by themselves. The buy is unchanged: a missing route is
// still bought on the first check that finds it.
export const PAGE_AFTER_ABSENT_MS = 24 * 60 * 60_000;
// A buy step that did not succeed leaves its routes "buy-failed"; the next
// check that finds one still missing buys it once more ("bought-retry"), and
// a retry that fails too ("retry-failed") is not bought again this absence.
export const BUY_FAILED_NOTES = { bought: "buy-failed", "bought-retry": "retry-failed" };
// A stale card's notes that mean a buy was attempted in this episode.
const STALE_ATTEMPTED = { bought: 1, "bought-retry": 1, "buy-failed": 1, "retry-failed": 1 };
export const ISSUE_TITLE = "Scheduled check needs review: listing-presence";
// A card whose amount is no price (scripts/lib/card-drift.js class "amount")
// still in the feed after STALE_CARD_PAGE_AFTER checks since its buy pages
// under an issue of its own, with the fixed neutral text.
export const CARD_ISSUE_TITLE = "Scheduled check needs review: listing-card";
export const STALE_CARD_PAGE_AFTER = 2;
// Log lines per check for stale cards of the classes that never page; every
// "amount" card is always named.
export const STALE_CARD_LOG_MAX = 40;
// The MCP tool listings page under their own issue, never the route issue.
export const MCP_ISSUE_TITLE = "Scheduled check needs review: mcp-listing-presence";
/** The keys a retired MCP tool listing was read by, in any state an older check saved. */
const RETIRED_MCP_KEYS = new Set(RETIRED_MCP_LISTING_TOOLS.map((t) => `MCP ${mcpListingKey(t)}`));
// One page of the listing or the catalog waits this long; the whole reading
// (two or three passes) this long. The workflow's step and job timeouts are
// set above both (scripts/test-bazaar-presence.js reads them).
export const PAGE_TIMEOUT_MS = 30_000;
export const DEFAULT_READ_DEADLINE_MS = 20 * 60_000;

// The validator step (see "feed lag" above).
export const VALIDATE_MAX_PER_RUN = 25;
export const VALIDATE_PHASE_MAX_MS = 4 * 60_000;
// The feed buyers read trails a fresh crawl by hours, never longer: past this, indexed-but-unlisted is a real miss.
export const FEED_LAG_GRACE_MS = 6 * 60 * 60_000;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
// A path printed into the public issue: our own catalog's shape only.
// An MCP tool listing's is /mcp#<tool name>.
const PATH_RE = /^\/[A-Za-z0-9/_.:-]{1,200}(?:#[a-z][a-z0-9._-]{0,60})?$/;

/** A listing resource URL -> its path when it is on `host`, else null. */
export function pathOnHost(resource, host) {
  try {
    const u = new URL(String(resource));
    return u.host.toLowerCase() === String(host).toLowerCase() ? u.pathname : null;
  } catch { return null; }
}

/** A listing resource URL -> the key it is read by on `host`: an MCP tool
 *  listing's /mcp#<tool>, else the route's path; null off the host. */
export function listingKeyOnHost(resource, host) {
  const tool = mcpToolOfResource(resource, host);
  return tool ? mcpListingKey(tool) : pathOnHost(resource, host);
}

/** The catalog's MCP tool listings, shaped as catalogRows' entries: method
 *  "MCP", path /mcp#<tool>, `mcp` the tool name. */
export function mcpCatalogRows(pricing) {
  return mcpListingRoutes(pricing).map((r) => ({ row: { slug: r.slug, price: r.price }, key: `MCP ${r.key}`, slug: r.slug, path: r.key, method: "MCP", micros: r.micros, mcp: r.toolName }));
}

/** The catalog's rows as { key, slug, path, method, micros }, one per method
 *  and path: a GET and a POST on one path are two routes. A credits-only
 *  route is left out: it makes no x402 offer, so the Bazaar never lists it. */
export function catalogRows(pricing) {
  const rows = Array.isArray(pricing?.endpoints) ? pricing.endpoints : Array.isArray(pricing?.tools) ? pricing.tools : [];
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== "object" || typeof r.path !== "string" || isCreditsOnlyRow(r)) continue;
    const method = String(r.method || "GET").toUpperCase();
    const key = `${method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // A quoted route's buy price is its published fromInput quote when one
    // stands above its list price (keepalive-plan.js buyMicros), so the
    // max_price this check hands the buy step admits the route.
    // A route bought through a cleanup sequence (keepalive-plan.js
    // CLEANUP_SEQUENCES) is sized by what its whole sequence may sign, so the
    // caps this check holds (and the burner low-water mark counts) bound it.
    out.push({ row: r, key, slug: typeof r.slug === "string" ? r.slug : "", path: r.path, method, micros: planMicros(r, rows) });
  }
  return out;
}

/** The routes an open issue's body lists ("- `METHOD /path`: ..."), as keys. */
export function issueListedKeys(body) {
  const out = new Set();
  for (const m of String(body || "").matchAll(/^- `([A-Z]{3,7}) (\/[^`\s]+)`/gm)) if (PATH_RE.test(m[2])) out.add(`${m[1]} ${m[2]}`);
  return out;
}

/** The exempt kinds an earlier check remembered that a later one buys once,
 *  when the route is no longer exempt: a cleanup rule added (lasting-effect)
 *  or a fromInput published (quoted). */
export const REBUY_ONCE_NOTES = new Set(["lasting-effect", "route-execute", "quoted"]);

/** The notes on a route above the ceiling that a later check asks to buy
 *  again: left waiting for room under the caps, or refused under them. */
export const ABOVE_ASK_AGAIN_NOTES = new Set(["waiting", "refused"]);

/** Why the presence check does not buy a route, or null when it may. A route
 *  above the ceiling may be bought: under its own caps (decide). A
 *  lasting-effect route or route-execute tier with a cleanup rule
 *  (keepalive-plan.js CLEANUP_BUYS: one paid call, or one cleanup sequence,
 *  opens and ends its effect) may be bought. */
export function presenceExemption(entry) {
  if (entry.mcp) return "mcp listing";
  if (!SLUG_RE.test(entry.slug)) return "unreadable slug";
  if (!(entry.micros > 0)) return "unpriced";
  const kind = exemptKind(entry.row);
  if ((kind === "lasting-effect" || kind === "route-execute") && cleanupBuyOf(entry.slug)) return null;
  if (kind) return kind;
  return null;
}

/** A missing route no check here can buy and no page can help: its effect
 *  outlives the answer and it has no cleanup rule. It is named in the log as
 *  not buyable here and never counts toward the page (a hand pass owns it). */
export const notBuyableHere = (entry) => presenceExemption(entry) === "lasting-effect";

/** The MCP tool listings a presence check may buy, by catalog slug: priced,
 *  live, not an exempt kind (what refresh-bazaar.js MODE=mcp accepts). */
export function mcpBuyableSlugs(pricing) {
  return new Set(mcpListingRoutes(pricing).filter((r) => !r.exempt && r.micros > 0).map((r) => r.slug));
}

/** The MCP buy's cap: the given one, or, unset, the buyable listings' list
 *  prices together (one buy of each). */
export function mcpCapUsd(pricing, given) {
  const pool = mcpListingRoutes(pricing).filter((r) => !r.exempt && r.micros > 0);
  return capOr(given, microsToUsd(passMicros(pool)));
}

/** A held, capped buy list: { buy, refused }. The whole list is refused over
 *  either cap (a cap that is not a positive number refuses everything). */
function capped(list, { maxRoutes = null, maxSpendUsd }) {
  if (!list.length) return { buy: [], refused: null };
  if (maxRoutes !== null) { const c = routeCountVerdict(list, maxRoutes); if (!c.ok) return { buy: [], refused: c.reason }; }
  const s = spendCapVerdict(list, maxSpendUsd);
  return s.ok ? { buy: list, refused: null } : { buy: [], refused: s.reason };
}

/** The buy above the ceiling, filled under its two caps:
 *  { buy, waiting, refusedRoutes, refused }. The routes an earlier check left
 *  waiting go first, then the rest, each group cheapest first; a route is
 *  taken while the buy with it stays within both caps. One that fits alone
 *  but not beside the routes taken waits for a later check (each check buys
 *  at most what the caps allow, so every route that fits alone is bought on
 *  a check of its own at the latest); one that does not fit even alone is
 *  refused, with the reason. */
function cappedFill(list, { maxRoutes, maxSpendUsd, first = new Set() }) {
  const fits = (l) => routeCountVerdict(l, maxRoutes).ok && spendCapVerdict(l, maxSpendUsd).ok;
  const order = [...list].sort((a, b) => (first.has(b.key) - first.has(a.key)) || (a.micros - b.micros) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const buy = [], waiting = [], refusedRoutes = [];
  let refused = null;
  for (const m of order) {
    if (fits([...buy, m])) { buy.push(m); continue; }
    if (fits([m])) { waiting.push(m); continue; }
    refusedRoutes.push(m);
    refused ||= routeCountVerdict([m], maxRoutes).reason || spendCapVerdict([m], maxSpendUsd).reason;
  }
  return { buy, waiting, refusedRoutes, refused };
}

/** Pure: the catalog's routes absent from every pass of the listing. `passes`
 *  is walkAgreed's: each with `keys`, the set of our paths it held. */
export function missingFromEveryPass(catalog, passes) {
  const seen = new Set();
  for (const p of passes || []) for (const k of p.keys || []) seen.add(k);
  return catalog.filter((c) => !seen.has(c.path));
}

/** Pure: the crawl time (ms) when a validator answer reports the route in
 *  CDP's index, valid, with a crawl at most FEED_LAG_GRACE_MS before `now`, else
 *  null. A read that failed, a route not indexed, and a crawl date that is
 *  absent, unparseable, older or in the future never count. */
export function indexedRecently(r, now = Date.now()) {
  if (!r || r.ok !== true || r.valid !== true || r.indexed !== true || typeof r.lastCrawledAt !== "string") return null;
  const t = Date.parse(r.lastCrawledAt);
  if (!Number.isFinite(t) || t > now || now - t > FEED_LAG_GRACE_MS) return null;
  return t;
}

/** Asks the validator about the catalog routes every pass of the feed lacks
 *  (the ones missing on the check before first), one at a time, at most
 *  `max`, until `deadlineAt`. Returns { pending: Map(key -> ms since the crawl), asked,
 *  unreadable, skipped }. `validate` is validateOne's shape. */
export async function feedPendingRoutes({ reading, prev = null, target, validate = validateOne, validateUrl, deadlineAt = 0, max = VALIDATE_MAX_PER_RUN, now = () => Date.now() }) {
  const out = { pending: new Map(), asked: 0, unreadable: 0, skipped: 0 };
  if (!reading) return out;
  const prevMissing = prev && prev.missing && typeof prev.missing === "object" ? prev.missing : {};
  const absent = missingFromEveryPass(catalogRows(reading.pricing), reading.passes);
  const ordered = [...absent.filter((m) => Object.hasOwn(prevMissing, m.key)), ...absent.filter((m) => !Object.hasOwn(prevMissing, m.key))];
  const ask = ordered.slice(0, Math.max(0, max));
  out.skipped = ordered.length - ask.length;
  const base = String(target).replace(/\/+$/, "");
  for (const m of ask) {
    if (deadlineAt > 0 && now() >= deadlineAt) { out.unreadable += ask.length - out.asked; break; }
    out.asked++;
    let r;
    try { r = await validate({ method: m.method, path: m.path }, { base, deadlineAt, ...(validateUrl ? { validateUrl } : {}) }); } catch { r = null; }
    if (!r || r.ok !== true) { out.unreadable++; continue; }
    // The clock is read when the answer is in: a crawl made while the run was
    // asking is not in the future.
    const at = now();
    const t = indexedRecently(r, at);
    if (t !== null) out.pending.set(m.key, at - t);
  }
  return out;
}

/** Pure: the decision for one check. `reading` is null when the listing or the
 *  catalog could not be read, else { pricing, passes }. `prev` is the state the
 *  last check left ({ missing: { "METHOD path": note }, unreadable }), or null
 *  when none was saved. `issueListed` is the set of keys the open issue lists,
 *  or null when its body could not be read. `pendingFeed` maps the keys of
 *  routes CDP's validator reports indexed recently (feedPendingRoutes) to
 *  how long ago they were crawled: absent from the feed, they are not missing. `hold` buys nothing. The MCP tool
 *  listings are decided apart (`mcpMissing`, `mcpRepeat`, `mcpAction` for
 *  their own issue, `mcpOpenIssue` whether it is open); `mcpKeepalive` (the
 *  scheduled MCP pass is on) changes only what the log says, never whether a
 *  listing counts. */
export function decide({ reading, prev, now = Date.now(), pendingFeed = new Map(), openIssue = false, issueListed = new Set(), mcpOpenIssue = false, cardOpenIssue = false, hold = false, mcpKeepalive = false, maxSpendUsd = DEFAULT_MAX_SPEND_USD, maxRoutes = DEFAULT_MAX_ROUTES, aboveMaxSpendUsd = DEFAULT_ABOVE_MAX_SPEND_USD, aboveMaxRoutes = DEFAULT_ABOVE_MAX_ROUTES, mcpMaxSpendUsd = "", unreadablePageAfter = UNREADABLE_PAGE_AFTER, pageAfterAbsentMs = PAGE_AFTER_ABSENT_MS }) {
  const lost = !prev || typeof prev !== "object";
  const prevMissing = prev && prev.missing && typeof prev.missing === "object" ? prev.missing : {};
  const prevStreak = Number.isInteger(prev?.unreadable) && prev.unreadable > 0 ? prev.unreadable : 0;
  const prevSeen = Array.isArray(prev?.mcpSeen) ? prev.mcpSeen.filter((t) => typeof t === "string" && !RETIRED_MCP_LISTING_TOOLS.includes(t)) : [];
  // When each route was first found absent from the feed (ms); a time in the
  // future or unreadable is not kept.
  const prevSince = {};
  if (prev?.absentSince && typeof prev.absentSince === "object") {
    for (const [k, v] of Object.entries(prev.absentSince)) { const t = Date.parse(v); if (typeof v === "string" && Number.isFinite(t) && t <= now) prevSince[k] = v; }
  }
  const prevMcpMissing = Array.isArray(prev?.mcpMissing) ? prev.mcpMissing.filter((k) => typeof k === "string" && !RETIRED_MCP_KEYS.has(k)) : [];
  const prevStale = prev?.stale && typeof prev.stale === "object" && !Array.isArray(prev.stale) ? prev.stale : {};
  if (!reading) {
    const streak = prevStreak + 1;
    const page = streak >= unreadablePageAfter;
    return {
      readable: false, buy: [], refused: null, unbuyable: [], stale: [], staleBuy: [], cardPaging: [], cardAction: "none", aboveBuy: [], aboveRefused: null, aboveWaiting: [], aboveRefusedRoutes: [], aboveAsked: [], mcpBuy: [], mcpRefused: null, mcpHeld: [], mcpExempt: [], repeat: [], pendingFeed: [], exempt: [], newlyMissing: [], notYetListed: [], mcpMissing: [], mcpRepeat: [], mcpRetiredListed: [], mcpAction: "none", mcpKeepalive,
      state: { missing: prevMissing, unreadable: streak, mcpSeen: prevSeen, mcpMissing: prevMcpMissing, mcpAbsentSince: prev?.mcpAbsentSince || {}, absentSince: prevSince, stale: prevStale },
      action: page && !openIssue ? "open" : "none", cause: page ? "unreadable" : null,
    };
  }
  const mcpRows = mcpCatalogRows(reading.pricing);
  const catalog = catalogRows(reading.pricing);
  // Which of the two buys a route goes to: above the ceiling by its list
  // price, a route with a cleanup rule included (route-execute-max and -pro),
  // so a dear tier is held to the caps above the ceiling, never the route buy's.
  const tailSlugs = new Set(aboveCeilingRoutes(reading.pricing, { withCleanup: true }).map((r) => r.slug));
  // State lost with an issue open: what the issue lists was missing before.
  const inherited = lost && openIssue && issueListed instanceof Set ? issueListed : new Set();
  const wasMissing = (m) => Object.hasOwn(prevMissing, m.key) || inherited.has(m.key);
  const pending = pendingFeed instanceof Map ? pendingFeed : new Map();
  const absentRoutes = missingFromEveryPass(catalog, reading.passes);
  // Indexed by CDP, not yet in the public feed: never missing, bought or paged.
  // The grace counts from the first check that found the route absent too, so
  // a route CDP keeps re-crawling is not pending the feed forever. One with no
  // recorded time (first absent now, or an older state) starts its clock now.
  const nowIso = new Date(now).toISOString();
  const absentSince = {};
  for (const m of absentRoutes) absentSince[m.key] = prevSince[m.key] || nowIso;
  const inGrace = (m) => pending.has(m.key) && now - Date.parse(absentSince[m.key]) <= FEED_LAG_GRACE_MS;
  const pendingRoutes = absentRoutes.filter(inGrace).map((m) => ({ ...m, crawledAgoMs: pending.get(m.key) }));
  const missing = absentRoutes.filter((m) => !inGrace(m));
  // The MCP tool listings, apart from the routes. One counts as missing only
  // once it has been listed: seen by a check before, or missing before (the
  // state names it). An older state kept them in `missing` beside the routes;
  // that still counts. Only a listing observed in a reading becomes seen, so a
  // lost state never turns a listing that was never listed into a miss.
  const mcpAbsent = missingFromEveryPass(mcpRows, reading.passes);
  const absentKeys = new Set(mcpAbsent.map((m) => m.key));
  const mcpWasMissing = (m) => prevMcpMissing.includes(m.key) || Object.hasOwn(prevMissing, m.key);
  const seen = new Set(prevSeen);
  for (const m of mcpRows) if (!absentKeys.has(m.key)) seen.add(m.mcp);
  const notYetListed = mcpAbsent.filter((m) => !seen.has(m.mcp) && !mcpWasMissing(m));
  const mcpMissing = mcpAbsent.filter((m) => !notYetListed.includes(m));
  for (const m of mcpMissing) seen.add(m.mcp);
  const mcpRepeat = mcpMissing.filter(mcpWasMissing);
  // Bought once per absence: a listing newly missing from every pass now.
  const mcpBuyable = mcpBuyableSlugs(reading.pricing);
  const mcpNew = mcpMissing.filter((m) => !mcpWasMissing(m));
  const mcpExempt = mcpNew.filter((m) => !mcpBuyable.has(m.slug));
  // Retired listings still in the feed: named in the log, never counted.
  const feedKeys = new Set((reading.passes || []).flatMap((p) => [...(p.keys || [])]));
  const mcpRetiredListed = RETIRED_MCP_LISTING_TOOLS.filter((t) => feedKeys.has(mcpListingKey(t)));
  // Opened once, never edited while open (its text is fixed; the log names
  // the listings); closed on a readable check with no repeat miss, never on
  // lost state while a listing is absent: that check holds the issue as is
  // and records no absent listing, so the next readable check decides.
  // It opens once a repeat miss has been absent as long as a route must be.
  const mcpLag = lagWait(prev?.mcpAbsentSince, mcpMissing.map((m) => m.key), { now, waitMs: pageAfterAbsentMs });
  const mcpPaging = mcpRepeat.filter((m) => mcpLag.due.includes(m.key));
  const mcpAction = mcpPaging.length && !mcpOpenIssue ? "open" : mcpRepeat.length ? "none" : !mcpOpenIssue ? "none" : lost && mcpAbsent.length ? "none" : "close";
  // A route not buyable here is named and remembered, never paged: a repeat
  // miss of one does not open or keep the issue.
  const unbuyable = missing.filter((m) => wasMissing(m) && notBuyableHere(m));
  const repeat = missing.filter((m) => wasMissing(m) && !notBuyableHere(m));
  // A repeat miss pages once its absence is a day old; a route the open issue
  // listed when the state was lost has been absent at least that long.
  const absentFor = (m) => now - Date.parse(absentSince[m.key]);
  const paging = repeat.filter((m) => (inherited.has(m.key) && !Object.hasOwn(prevSince, m.key)) || absentFor(m) >= pageAfterAbsentMs);
  const pagingMissing = missing.filter((m) => !notBuyableHere(m));
  const newlyMissing = missing.filter((m) => !wasMissing(m));
  // State lost and the open issue unreadable: no way to tell a repeat, so no buy.
  const held = hold || (lost && openIssue && !(issueListed instanceof Set));
  const exempt = [];
  let wantLow = [], wantAbove = [];
  for (const m of newlyMissing) {
    const why = presenceExemption(m);
    if (why) exempt.push({ ...m, why }); else (tailSlugs.has(m.slug) ? wantAbove : wantLow).push(m);
  }
  // A route an older check left unbought as above the ceiling (that note is
  // no longer written) is bought now, once: it still pages as a repeat.
  for (const m of repeat) if (prevMissing[m.key] === "above the ceiling" && !presenceExemption(m) && tailSlugs.has(m.slug)) wantAbove.push(m);
  // A route an earlier check left unbought as lasting-effect that now has a
  // cleanup rule, or as quoted that now publishes a fromInput (decide-execute),
  // is bought once now: it still pages as a repeat.
  for (const m of repeat) if (REBUY_ONCE_NOTES.has(prevMissing[m.key]) && !presenceExemption(m)) (tailSlugs.has(m.slug) ? wantAbove : wantLow).push(m);
  // A route whose buy step failed on an earlier check is bought once more.
  const retry = repeat.filter((m) => prevMissing[m.key] === "buy-failed" && !presenceExemption(m));
  for (const m of retry) (tailSlugs.has(m.slug) ? wantAbove : wantLow).push(m);
  // A route above the ceiling an earlier check left waiting (no room beside
  // the routes it bought) or refused (over the caps alone, which a raised cap
  // can change) is asked again on every check until it is bought; one that
  // waited goes first, so a stream of newly missing routes never keeps it out.
  const waitedAbove = new Set();
  for (const m of repeat) {
    if (!ABOVE_ASK_AGAIN_NOTES.has(prevMissing[m.key]) || presenceExemption(m) || !tailSlugs.has(m.slug)) continue;
    wantAbove.push(m);
    if (prevMissing[m.key] === "waiting") waitedAbove.add(m.key);
  }
  let wantMcp = mcpNew.filter((m) => mcpBuyable.has(m.slug));
  const aboveAsked = [...wantAbove];
  const heldBuy = held ? [...wantLow, ...wantAbove] : [];
  const mcpHeld = held ? wantMcp : [];
  if (held) { wantLow = []; wantAbove = []; wantMcp = []; }
  const low = capped(wantLow, { maxRoutes, maxSpendUsd });
  const above = cappedFill(wantAbove, { maxRoutes: aboveMaxRoutes, maxSpendUsd: aboveMaxSpendUsd, first: waitedAbove });
  const mcp = capped(wantMcp, { maxSpendUsd: mcpCapUsd(reading.pricing, mcpMaxSpendUsd) });
  // Stale cards (scripts/lib/card-drift.js): a route whose card is in the feed
  // and says what the route no longer offers. Each is bought once per episode
  // (and once more when that buy step failed), in the room the missing routes
  // leave under the same caps, most urgent class first, then the longest
  // waiting: a rolling queue, so the rest waits for the next check and no
  // check makes one large buy. A route missing from the feed is the missing
  // rule's, never a stale card.
  const absentKeys2 = new Set(absentRoutes.map((m) => m.key));
  const staleNow = staleCardRoutes(catalog, reading.passes, offerFromPricing(reading.pricing)).filter((m) => !absentKeys2.has(m.key));
  const staleInfo = new Map();
  for (const m of staleNow) {
    const p = prevStale[m.key] && typeof prevStale[m.key] === "object" ? prevStale[m.key] : {};
    const since = typeof p.since === "string" && Number.isFinite(Date.parse(p.since)) && Date.parse(p.since) <= now ? p.since : nowIso;
    const attempted = Object.hasOwn(STALE_ATTEMPTED, p.note);
    const why = presenceExemption(m);
    staleInfo.set(m.key, { since, note: p.note, attempted, after: attempted ? (Number.isInteger(p.after) && p.after > 0 ? p.after : 0) + 1 : 0, why, retry: p.note === "buy-failed" });
  }
  const staleWant = staleNow
    .filter((m) => { const i = staleInfo.get(m.key); return !i.why && (!i.attempted || i.retry); })
    .sort((a, b) => a.rank - b.rank || (staleInfo.get(a.key).since < staleInfo.get(b.key).since ? -1 : staleInfo.get(a.key).since > staleInfo.get(b.key).since ? 1 : 0) || (a.key < b.key ? -1 : 1));
  const fill = (base, cands, max, cap) => {
    if (base.refused) return [];
    const cur = [...base.buy], took = [];
    for (const c of cands) {
      const next = [...cur, c];
      if ((max === null || routeCountVerdict(next, max).ok) && spendCapVerdict(next, cap).ok) { cur.push(c); took.push(c); }
    }
    return took;
  };
  const staleLow = held ? [] : fill(low, staleWant.filter((m) => !tailSlugs.has(m.slug)), maxRoutes, maxSpendUsd);
  const staleAbove = held ? [] : fill({ buy: above.buy, refused: null }, staleWant.filter((m) => tailSlugs.has(m.slug)), aboveMaxRoutes, aboveMaxSpendUsd);
  const staleBuy = [...staleLow, ...staleAbove];
  const staleHeld = held ? staleWant : [];
  const stale = staleNow.map((m) => ({ ...m, ...staleInfo.get(m.key), bought: staleBuy.includes(m), held: staleHeld.includes(m) }));
  // An "amount" card still in the feed STALE_CARD_PAGE_AFTER checks after its buy pages.
  const cardPaging = stale.filter((m) => m.cls === "amount" && m.attempted && m.after >= STALE_CARD_PAGE_AFTER);
  const cardAction = cardPaging.length ? (cardOpenIssue ? "none" : "open") : !cardOpenIssue ? "none" : lost && staleNow.some((m) => m.cls === "amount") ? "none" : "close";
  const buy = [...low.buy, ...staleLow], refused = low.refused;
  // A held listing is not remembered as missing: the next check sees it as new and may buy it.
  const state = { at: nowIso, missing: {}, unreadable: 0, mcpSeen: [...seen].sort(), mcpMissing: mcpMissing.filter((m) => !mcpHeld.includes(m)).map((m) => m.key).sort(), mcpAbsentSince: mcpLag.since, absentSince };
  for (const m of repeat) state.missing[m.key] = Object.hasOwn(prevMissing, m.key) ? prevMissing[m.key] : "listed";
  for (const m of exempt) state.missing[m.key] = m.why;
  for (const m of unbuyable) state.missing[m.key] = "lasting-effect";
  // A held route is not remembered: the next check sees it as new and may buy it.
  for (const m of [...low.buy, ...above.buy]) state.missing[m.key] = retry.includes(m) ? "bought-retry" : "bought";
  // The stale cards: each one's class, when it was first read stale, what was
  // done about it, and how many checks have read it stale since its buy.
  state.stale = {};
  for (const m of stale) {
    const note = m.bought ? (m.retry ? "bought-retry" : "bought") : m.why ? m.why : m.attempted ? m.note : "queued";
    state.stale[m.key] = { cls: m.cls, since: m.since, note, after: m.bought ? 0 : m.after };
  }
  // Which keys each buy step was handed, so a failed step marks only its own
  // (markBuyFailed, run after the buys).
  state.lastBuy = { low: buy.map((m) => m.key).sort(), above: [...above.buy, ...staleAbove].map((m) => m.key).sort() };
  if (low.refused) for (const m of wantLow) state.missing[m.key] = "refused";
  for (const m of above.waiting) state.missing[m.key] = "waiting";
  for (const m of above.refusedRoutes) state.missing[m.key] = "refused";
  // Opens or updates only on a repeat miss a day old. An open issue stays open
  // while any route is missing twice in a row, however young its absence, and
  // closes on a readable check with none. Never close on lost state while a
  // route is missing: the issue may be about it.
  const action = paging.length ? (openIssue ? "update" : "open") : !openIssue ? "none" : repeat.length ? "none" : lost && pagingMissing.length ? "none" : "close";
  return { readable: true, buy, refused, unbuyable, stale, staleBuy, cardPaging, cardAction, aboveBuy: [...above.buy, ...staleAbove], aboveRefused: above.refused, aboveWaiting: above.waiting, aboveRefusedRoutes: above.refusedRoutes, aboveAsked, mcpBuy: mcp.buy, mcpRefused: mcp.refused, mcpHeld, mcpExempt, held: heldBuy, repeat, paging, retry, pendingFeed: pendingRoutes, exempt, newlyMissing, notYetListed, mcpMissing, mcpRepeat, mcpRetiredListed, mcpAction, mcpKeepalive, state, action, cause: paging.length ? "missing" : null };
}

const NOTE = {
  bought: "a buy was sent on an earlier check",
  "bought-retry": "a buy failed on an earlier check; it was sent once more",
  "buy-failed": "a buy failed on the check before; it is sent once more",
  "retry-failed": "a buy and its one retry failed; not bought again",
  listed: "listed here before; not bought again",
  refused: "not bought: the check before refused the buy under its caps",
  waiting: "not bought yet: the buy above the ceiling had no room for it beside the routes it bought; a later check buys it",
  quoted: "not bought here: quoted route with no fromInput, which no keep-alive pass buys (its example quotes over the list price)",
  "model-priced": "not bought here: model-priced route",
  "route-execute": "not bought here: route-execute tier",
  "lasting-effect": "not bought here: its effect outlives the answer",
  // Written by an older check only; such a route is bought once now.
  "above the ceiling": "not bought on the check before: the pass above the ceiling buys it",
  unpriced: "not bought here: unpriced",
  "unreadable slug": "not bought here: unreadable slug",
};

/** The catalog slug the MCP listings pass takes for a missing MCP tool
 *  listing (`MCP /mcp#<tool>`), else null. */
export function mcpRerunSlug(m) {
  if (m?.method !== "MCP") return null;
  const tool = String(m.path || "").split("#")[1] || "";
  return mcpListingSlugOf(tool);
}

/** The issue body: fixed text and our own route paths, no figure or count. */
export function issueBody(decision, runUrl = "") {
  const run = runUrl && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl) ? `\n\nRun: ${runUrl}` : "";
  if (decision.cause === "unreadable") {
    return "The presence check could not complete a reading on several checks in a row, so it cannot tell whether every route of ours is listed. Nothing is bought until a reading completes. This issue closes on the next completed check that finds no route missing twice in a row." + run;
  }
  const lines = (decision.paging || decision.repeat)
    .filter((m) => PATH_RE.test(m.path))
    .map((m) => `- \`${m.method} ${m.path}\`: ${NOTE[decision.state.missing[m.key]] || "not bought here"}`);
  return [
    "These routes of ours were observed to leave the Bazaar discovery listing and have been missing for a day or more (each check reads the listing in two full passes at least, and a route counts as missing only when every pass lacks it).",
    "",
    ...lines,
    "",
    "A route the check may buy is bought once per absence (scripts/bazaar-presence.js, then scripts/refresh-bazaar.js MODE=missing), a route above the ceiling under caps of its own. A route still missing after that, or one of a kind the check never buys, needs a hand pass: `gh workflow run bazaar-keepalive.yml --ref main -f slugs=<slug>` for a route at or under the ceiling, `gh workflow run bazaar-keepalive-tail.yml --ref main` for one above it. A quoted route is bought by these passes with its fromInput (on /api/pricing), a body quoted inside its list price; one without a fromInput is refused by every pass, since the keep-alive never pays over the list price, and returns once its tool declares a fromInput. MCP tool listings page under their own issue. This issue closes on the next readable check with no route missing twice in a row.",
  ].join("\n") + run;
}

/** The MCP listing issue's body: fixed text only (it is never edited while
 *  open, so it names no listing; each check's log does), no figure. */
export function mcpIssueBody(runUrl = "") {
  const run = runUrl && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl) ? `\n\nRun: ${runUrl}` : "";
  return [
    "An MCP tool listing of ours (`MCP /mcp#<tool>`) that was seen in the Bazaar discovery listing has been missing for a day or more (each check reads the listing in two full passes at least, and a listing counts as missing only when every pass lacks it).",
    "",
    "Every presence check's log names each missing MCP tool listing and its catalog slug. The presence check buys a listing once per absence, on the first check that finds it missing, through the connector (scripts/refresh-bazaar.js MODE=mcp), and never again while it stays missing. One still missing after that needs a hand pass: `gh workflow run bazaar-mcp-listings.yml --ref main -f slugs=<slug>` buys it, and that workflow's schedule does while the repo variable `BAZAAR_MCP_KEEPALIVE` is on. This issue closes on the next readable check with no MCP tool listing missing twice in a row.",
  ].join("\n") + run;
}

/** The stale-card lines of one decision: each route's path, its stale fields
 *  and what this check did, never an amount. Every "amount" card is named;
 *  of the others, the first STALE_CARD_LOG_MAX. */
export function staleLogLines(d) {
  const stale = d.stale || [];
  if (!stale.length) return [];
  const count = (cls) => stale.filter((m) => m.cls === cls).length;
  const out = [`Listed routes whose card is stale: ${stale.length} (amount ${count("amount")}, asset or network ${count("asset") + count("network")}, scheme ${count("scheme")}); to buy now ${(d.staleBuy || []).length}, the rest wait for a later check.`];
  let others = 0;
  for (const m of stale) {
    if (!PATH_RE.test(m.path)) continue;
    if (m.cls !== "amount" && ++others > STALE_CARD_LOG_MAX) continue;
    const fields = m.findings.map((f) => `${f.field} (${f.why})`).slice(0, 6).join("; ") + (m.findings.length > 6 ? `; and ${m.findings.length - 6} more` : "");
    const status = m.bought ? (m.retry ? "its failed buy is sent once more" : "bought now")
      : m.held ? "held: a keep-alive pass is running or queued, or the run is off main"
      : m.why ? `not bought here: ${m.why}`
      : m.attempted ? (m.note === "retry-failed" ? "a buy and its one retry failed; not bought again" : m.note === "buy-failed" ? "its failed buy waits for room under the caps" : `a buy was sent; read stale on ${m.after} check(s) since`)
      : "waits for room under the caps";
    out.push(`  stale card [${m.cls}] ${m.method} ${m.path}: ${fields}; ${status}${(d.cardPaging || []).includes(m) ? "; pages" : ""}`);
  }
  if (others > STALE_CARD_LOG_MAX) out.push(`  and ${others - STALE_CARD_LOG_MAX} more stale cards of the classes that do not page.`);
  return out;
}

/** The log lines for one decision: counts, paths and words, never a figure. */
export function logLines(d) {
  if (!d.readable) return [`The listing or the catalog could not be read; nothing bought. Unreadable checks in a row: ${d.state.unreadable}.`];
  const quietRepeat = (d.unbuyable || []).length;
  const out = [`Routes missing from every pass: ${d.newlyMissing.length + d.repeat.length + quietRepeat} (newly missing ${d.newlyMissing.length}, missing on the check before too ${d.repeat.length + quietRepeat}).`];
  for (const m of d.newlyMissing) {
    if (!PATH_RE.test(m.path)) continue;
    const ex = d.exempt.find((e) => e.key === m.key);
    if (ex && notBuyableHere(m)) { out.push(`  missing ${m.method} ${m.path} (not buyable here: ${ex.why}; never paged)`); continue; }
    const above = (d.aboveAsked || []).includes(m);
    out.push(`  missing ${m.method} ${m.path}${ex ? ` (not bought: ${ex.why})` : (d.held || []).includes(m) ? " (held: a keep-alive pass is running or queued, or the open issue could not be read)" : above ? " (above the ceiling)" : ""}`);
  }
  const since = d.state?.absentSince || {};
  for (const m of d.repeat) {
    if (!PATH_RE.test(m.path)) continue;
    const h = Math.floor((Date.parse(d.state?.at || "") - Date.parse(since[m.key] || "")) / 3_600_000);
    const notes = [Number.isFinite(h) ? `absent ${h} h` : null, (d.paging || []).includes(m) ? "pages" : `pages once absent ${Math.round(PAGE_AFTER_ABSENT_MS / 3_600_000)} h`, (d.retry || []).includes(m) ? ((d.buy || []).includes(m) || (d.aboveBuy || []).includes(m) ? "its failed buy is sent once more" : "its failed buy is not sent again now") : null].filter(Boolean);
    out.push(`  still missing ${m.method} ${m.path} (${notes.join("; ")})`);
  }
  for (const m of d.unbuyable || []) if (PATH_RE.test(m.path)) out.push(`  still missing ${m.method} ${m.path} (not buyable here: lasting-effect; never paged)`);
  const pend = d.pendingFeed || [];
  if (pend.length) {
    out.push(`Routes absent from the feed that CDP's validator reports indexed within the feed's lag grace (${Math.round(FEED_LAG_GRACE_MS / 3_600_000)} h): ${pend.length}; not missing, not bought, not paged.`);
    for (const m of pend) {
      if (!PATH_RE.test(m.path)) continue;
      const ago = Number.isFinite(m.crawledAgoMs) ? Math.round(m.crawledAgoMs / 60_000) : "?";
      out.push(`  indexed by CDP ${ago} min ago, not yet in the public feed: ${m.method} ${m.path}`);
    }
  }
  const mcpMissing = d.mcpMissing || [];
  if (mcpMissing.length) {
    out.push(`MCP tool listings missing from every pass: ${mcpMissing.length} (missing on the check before too ${(d.mcpRepeat || []).length}); one newly missing is bought once here, one still missing is not; ${d.mcpKeepalive ? "the scheduled MCP listings pass is on" : "the scheduled MCP listings pass is off (BAZAAR_MCP_KEEPALIVE)"}.`);
    for (const m of mcpMissing) {
      if (!PATH_RE.test(m.path)) continue;
      const slug = mcpRerunSlug(m);
      const note = (d.mcpExempt || []).includes(m) ? " (not bought: exempt kind or unpriced)" : (d.mcpHeld || []).includes(m) ? " (held: a keep-alive pass is running or queued, or the run is off main)" : "";
      out.push(`${(d.mcpRepeat || []).includes(m) ? "  still missing" : "  missing"} ${m.method} ${m.path}${slug ? ` (catalog slug ${slug})` : ""}${note}`);
    }
    out.push(`::warning::MCP tool listings missing from the Bazaar listing: ${mcpMissing.filter((m) => PATH_RE.test(m.path)).map((m) => m.path).join(", ")}`);
  }
  pushAll(out, staleLogLines(d));
  if ((d.mcpRetiredListed || []).length) out.push(`Retired MCP tool listings still in the Bazaar listing (expected after a flagship change; never counted, never paged): ${d.mcpRetiredListed.map((t) => mcpListingKey(t)).join(", ")}.`);
  if ((d.notYetListed || []).length) out.push(`MCP tool listings not yet listed (never seen in the listing, so not counted as missing): ${d.notYetListed.length}.`);
  if (d.refused) out.push(`Refusing the buy: ${d.refused}. Nothing bought.`);
  else out.push(`Routes to buy: ${d.buy.length}.`);
  out.push(`Routes above the ceiling to buy: ${(d.aboveBuy || []).length}.`);
  for (const m of d.aboveWaiting || []) if (PATH_RE.test(m.path)) out.push(`  left for a later check (no room under the caps above the ceiling beside the routes bought): ${m.method} ${m.path}`);
  if (d.aboveRefused) out.push(`Refusing ${(d.aboveRefusedRoutes || []).length} route(s) above the ceiling on their own: ${d.aboveRefused}.`);
  if (d.mcpRefused) out.push(`Refusing the MCP listing buy: ${d.mcpRefused}. No listing bought.`);
  else out.push(`MCP tool listings to buy: ${(d.mcpBuy || []).length}${(d.mcpBuy || []).length ? ` (${d.mcpBuy.map((m) => m.mcp).join(", ")})` : ""}.`);
  return out;
}

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  if (!r.ok) throw new Error("not ok");
  return r.json();
}

/** Reads the catalog and the listing; null when either is unreadable, when the
 *  listing holds none of our routes (an empty listing is no reading), or when
 *  the whole reading has not completed within `deadlineMs`. Logs fixed words
 *  only: no status, no upstream message. */
export async function readListing({ target, registryUrl = BAZAAR_REGISTRY_URL, fetchJson = getJson, log = () => {}, deadlineMs = DEFAULT_READ_DEADLINE_MS }) {
  const host = new URL(target).host;
  let expired = false;
  const say = (m) => { if (!expired) log(m); };
  const bounded = async (url) => {
    if (expired) throw new Error("deadline");
    return fetchJson(url);
  };
  const read = async () => {
    try {
      const pricing = await bounded(`${target.replace(/\/+$/, "")}/api/pricing`);
      if (catalogRows(pricing).length === 0) { say("The catalog lists no routes."); return null; }
      const feed = await walkAgreed(registryUrl, {
        isOurs: (it) => pathOnHost(it?.resource, host) !== null,
        keyOf: (it) => listingKeyOnHost(it?.resource, host),
        fetchJson: bounded,
      });
      say(`The listing was read in ${feed.passes.length} full passes${feed.agreed ? "; the last two agree" : "; they disagree, so only a route absent from every pass counts as missing"}.`);
      if (feed.passes.some((p) => p.keys.size === 0)) { say("A pass held none of our routes; not a reading."); return null; }
      return { pricing, passes: feed.passes };
    } catch {
      say("The reading did not complete (a page could not be read).");
      return null;
    }
  };
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("deadline"), deadlineMs); });
  const out = await Promise.race([read(), deadline]);
  clearTimeout(timer);
  if (out === "deadline") {
    expired = true;
    log("The reading did not complete within its deadline; this check counts as unreadable.");
    return null;
  }
  return out;
}

/** After the buys: the routes a buy step that did not succeed was handed are
 *  marked so the next check buys each once more (`bought` -> `buy-failed`), or
 *  never again this absence when that was the retry (`bought-retry` ->
 *  `retry-failed`). `groups` names the failed steps: "low" (the route buy),
 *  "above" (the buy above the ceiling). Only keys the step was handed change. */
export function markBuyFailed(state, groups) {
  if (!state || typeof state !== "object" || !state.missing || typeof state.missing !== "object") return { state, marked: [] };
  const handed = new Set();
  for (const g of groups) for (const k of Array.isArray(state.lastBuy?.[g]) ? state.lastBuy[g] : []) handed.add(k);
  const marked = [];
  const stale = state.stale && typeof state.stale === "object" ? state.stale : {};
  for (const k of handed) {
    const next = Object.hasOwn(BUY_FAILED_NOTES, state.missing[k]) ? BUY_FAILED_NOTES[state.missing[k]] : null;
    if (next) { state.missing[k] = next; marked.push(k); continue; }
    // A stale card the step was handed: its next check buys it once more.
    const s = stale[k];
    const sNext = s && typeof s === "object" && Object.hasOwn(BUY_FAILED_NOTES, s.note) ? BUY_FAILED_NOTES[s.note] : null;
    if (sNext) { s.note = sNext; marked.push(k); }
  }
  return { state, marked };
}

function readState(file) {
  if (!file) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/** One check; returns the exit code. Every dependency is injectable so
 *  scripts/test-bazaar-presence.js runs it offline. */
export async function run({ env = process.env, log = console.log, fetchJson = getJson, validate = validateOne } = {}) {
  const target = env.TARGET_URL || "https://agent402.tools";
  try { new URL(target); } catch { log("bazaar-presence: TARGET_URL is not a URL"); return 2; }
  const maxRoutes = env.MAX_ROUTES === undefined || env.MAX_ROUTES === "" ? DEFAULT_MAX_ROUTES : Number(env.MAX_ROUTES);
  const maxSpendUsd = capOr(env.MAX_SPEND_USD, DEFAULT_MAX_SPEND_USD);
  const aboveMaxRoutes = capOr(env.ABOVE_MAX_ROUTES, DEFAULT_ABOVE_MAX_ROUTES);
  const aboveMaxSpendUsd = capOr(env.ABOVE_MAX_SPEND_USD, DEFAULT_ABOVE_MAX_SPEND_USD);
  const mcpMaxSpendUsd = env.MCP_MAX_SPEND_USD ?? "";
  const pageAfter = Math.max(1, parseInt(env.UNREADABLE_PAGE_AFTER || "", 10) || UNREADABLE_PAGE_AFTER);
  const deadlineMs = Math.max(1, parseInt(env.READ_DEADLINE_MS || "", 10) || DEFAULT_READ_DEADLINE_MS);
  const prev = readState(env.STATE_FILE);
  const openIssue = /^\d+$/.test(String(env.OPEN_ISSUE || ""));
  const mcpOpenIssue = /^\d+$/.test(String(env.MCP_OPEN_ISSUE || ""));
  const cardOpenIssue = /^\d+$/.test(String(env.CARD_OPEN_ISSUE || ""));
  let issueListed = new Set();
  if (openIssue) {
    try { issueListed = issueListedKeys(readFileSync(env.OPEN_ISSUE_BODY_FILE || "", "utf8")); } catch { issueListed = null; }
  }
  if (!prev) log(openIssue ? "No saved state: the open issue's routes count as missing before." : "No saved state: this reads as a first check.");
  const hold = env.HOLD_BUY === "1";
  if (hold) log("A keep-alive pass is running or queued: this check buys nothing.");
  const readStart = Date.now();
  const reading = await readListing({ target, registryUrl: env.BAZAAR_REGISTRY_URL || BAZAAR_REGISTRY_URL, fetchJson, log, deadlineMs });
  // The validator step shares the reading's deadline and has its own cap.
  const deadlineAt = Math.min(readStart + deadlineMs, Date.now() + VALIDATE_PHASE_MAX_MS);
  const asked = await feedPendingRoutes({ reading, prev, target, validate, validateUrl: env.BAZAAR_VALIDATE_URL || undefined, deadlineAt });
  if (asked.asked || asked.skipped) log(`Asked CDP's validator about ${asked.asked} route(s) the feed lacks: ${asked.pending.size} indexed, ${asked.unreadable} not read (counted missing)${asked.skipped ? `; ${asked.skipped} not asked (per-run cap ${VALIDATE_MAX_PER_RUN}, counted missing)` : ""}.`);
  const pendingFeed = asked.pending;
  const mcpKeepalive = String(env.BAZAAR_MCP_KEEPALIVE || "").trim() === "on";
  const d = decide({ reading, prev, pendingFeed, openIssue, issueListed, mcpOpenIssue, cardOpenIssue, hold, mcpKeepalive, maxSpendUsd, maxRoutes, aboveMaxSpendUsd, aboveMaxRoutes, mcpMaxSpendUsd, unreadablePageAfter: pageAfter });
  for (const l of logLines(d)) log(l);
  log(`Issue: ${d.action}.`);
  log(`MCP listing issue: ${d.mcpAction}.`);
  log(`Stale card issue: ${d.cardAction}.`);
  if (env.STATE_FILE) writeFileSync(env.STATE_FILE, JSON.stringify({ v: 1, ...d.state }));
  if (env.OUT_DIR) {
    mkdirSync(env.OUT_DIR, { recursive: true });
    writeFileSync(join(env.OUT_DIR, "body.md"), issueBody(d, env.RUN_URL || ""));
    writeFileSync(join(env.OUT_DIR, "mcp-body.md"), mcpIssueBody(env.RUN_URL || ""));
  }
  if (env.GITHUB_OUTPUT) {
    const max = (list) => list.reduce((m, r) => Math.max(m, r.micros), 0);
    const above = d.aboveBuy || [], mcp = d.mcpBuy || [];
    // A buy step signs no more than its cap: the effective one, written only
    // when that step runs (refresh-bazaar.js falls back to its own default
    // when MAX_SPEND_USD is empty, so an empty cap is never handed over).
    const aboveCap = above.length ? microsToUsd(usdMicros(aboveMaxSpendUsd)) : "";
    const mcpCap = mcp.length ? microsToUsd(Math.min(usdMicros(mcpCapUsd(reading?.pricing, mcpMaxSpendUsd)), passMicros(mcp))) : "";
    appendFileSync(env.GITHUB_OUTPUT, [
      `slugs=${d.buy.map((r) => r.slug).join(",")}`,
      `max_price=${d.buy.length ? microsToUsd(max(d.buy)) : ""}`,
      `above_slugs=${above.map((r) => r.slug).join(",")}`,
      // The listed routes among the two buys' slugs whose card is stale: the
      // buy takes them though the feed lists them (refresh-bazaar.js STALE_SLUGS).
      `stale_slugs=${(d.staleBuy || []).map((r) => r.slug).join(",")}`,
      `above_max_price=${above.length ? microsToUsd(max(above)) : ""}`,
      `above_cap=${aboveCap}`,
      `mcp_slugs=${mcp.map((r) => r.slug).join(",")}`,
      `mcp_cap=${mcpCap}`,
      `action=${d.action}`,
      `mcp_action=${d.mcpAction}`,
      `card_action=${d.cardAction}`,
    ].join("\n") + "\n");
  }
  return 0;
}

/** `--mark-buy-failed`: BUY_FAILED (comma list of low, above) against STATE_FILE. */
export function runMarkBuyFailed({ env = process.env, log = console.log } = {}) {
  const groups = String(env.BUY_FAILED || "").split(",").map((g) => g.trim()).filter((g) => g === "low" || g === "above");
  const prev = readState(env.STATE_FILE);
  if (!prev || !groups.length) { log("No failed buy to record."); return 0; }
  const { state, marked } = markBuyFailed(prev, groups);
  writeFileSync(env.STATE_FILE, JSON.stringify(state));
  log(`A buy step did not succeed (${groups.join(", ")}): ${marked.length} route(s) marked; the next check that finds one still missing buys it once more, and a retry that fails is not sent again.`);
  for (const k of marked) if (PATH_RE.test(k.split(" ")[1] || "")) log(`  ${k}: ${state.missing[k] ?? state.stale?.[k]?.note}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes("--mark-buy-failed")) {
  process.exit(runMarkBuyFailed());
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then((code) => process.exit(code), (e) => { console.error("bazaar-presence:", String(e?.message || e).slice(0, 160)); process.exit(2); });
}
