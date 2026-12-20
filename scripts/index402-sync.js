#!/usr/bin/env node
// Keep our 402 Index listings priced at the live catalog price.
//
// 402 Index's own prober never refreshes the MPP listings we registered, so a
// price change on our side left those listings quoting the old figure (and on
// 2026-10-03 they read base units as dollars: $0.08 listed as $80,000). This
// reads our live /api/pricing, lists every 402 Index listing on our domain,
// and PATCHes the ones that carry a price which no longer matches. Listings
// with no price are left alone: they say nothing wrong.
//
// Every write is read back: a listing that does not hold the price we set is
// reported and fails the run.
//
// It also cleans up what we no longer sell, through the same domain claim,
// and only among the listings we submitted (`source: "self-registered"`): a
// copy the index imported itself (`source: "bazaar"`, or any other source) is
// never removed, only counted as kept, whatever its route.
//  - a listing of a RETIRED route (src/retired-tools.js: the route answers
//    410) or of a tool route we published once and no longer list (a switch
//    turned off: scripts/published-slugs.json names it, /api/pricing does not)
//    is removed (the index's soft delete, POST /services/bulk-delete: its
//    server reads the listings' own ids as `service_ids` and refuses a body
//    without it, while its documentation names the same list `ids`, so both
//    are sent). A path
//    outside the tool routes (/mcp, a /v1 route that is not retired, any page)
//    is never removed, only named. A listing of a live route that outside
//    directories do not list (scripts/outside-listings.json, generated from
//    the tool kits by the rule the other outside listings read: node
//    scripts/gen-outside-listings.js --write) is removed the same way, and
//    its line says only "withdrawn"; the index's imported copy of such a
//    route is kept and never described again. Removal is a plan unless INDEX402_REMOVE=1
//    (the workflow's `remove` input): a run without it prints what it would
//    remove, so the first removal is always read as a dry run first. More
//    than INDEX402_REMOVE_MAX (default 100) removals in one run removes
//    nothing and fails the run: a pricing read that lost a family of routes
//    must not empty the listings.
//  - a listing of a live route whose description states a chain count (the
//    count changes as chains come and go, so a stated one goes stale) is
//    given the catalog's own description of that route, and its name
//    `Agent402 <slug>` when the name carries protocol tags. Read back like a
//    price.
//
// A listing the index imports itself (`source: "bazaar"`) is written again by
// its importer from the importer's own source, hours after a correction of
// ours. A run after a deploy normally corrects every price that deploy
// changed, so with INDEX402_FLAG_REWRITTEN=1 (the daily run) an imported
// listing of a fixed-price route that is off the catalog price is corrected,
// named, and the run exits 3 (exit 1 when something also failed), or 5 while
// every such listing says MORE than the catalog price and INDEX402_WAIT_STATE
// (a file kept between runs) holds it for less than 7 days: most likely
// its source still carries an old price (or the run after the last deploy
// did not complete). The remedy is a paid call to the route through the
// importer's source (bazaar-keepalive.yml with slugs, stale_days=0 and
// max_price_usd and max_spend_usd at or above the route's price). A route priced per request (`quoted` or `pricedByModel`
// in /api/pricing) is corrected the same way and never flagged, since the
// importer's source carries the amount of the last call sold.
//
// Env: INDEX402_DOMAIN (default agent402.tools), INDEX402_TOKEN (the domain
// claim's verification token; required unless DRY_RUN=1), PRICING_URL
// (default https://<domain>/api/pricing), INDEX402_API (default
// https://402index.io/api/v1), INDEX402_TIMEOUT_MS (per request, default
// 40000; a request that times out, cannot connect or answers 429 or 5xx is
// asked once more, a 429 after the wait its answer names, at most 65 s),
// INDEX402_RUN_BUDGET_MS (default 780000: past it no further listing page is
// read and no further write is started, what is left is named and the run
// fails, so the run ends itself inside the job's limit), INDEX402_FLAG_REWRITTEN and
// INDEX402_WAIT_STATE (above),
// INDEX402_WAIT_SCALE (tests only: multiplies a 429's named wait),
// INDEX402_REMOVE and INDEX402_REMOVE_MAX (above).
// DRY_RUN=1 prints the plan and writes nothing.
//
// The index being unavailable is its outage, not our failure: a listing read
// or a write that still gets no answer, a 429 or a 5xx after the second ask
// is named on a line starting INDEX UNAVAILABLE, the other writes go on, and
// the run exits 4 (the workflow records a warning and pages nothing). Our own
// failures (the pricing read, a refusal, a write that does not hold, the run
// budget) still exit 1, and outrank it.
import { pushAll } from "./lib/spread-safe.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { mcpListingRoutes, MCP_ENDPOINT_PATH } from "./lib/mcp-listings.js";
import { readFileSync, appendFileSync } from "node:fs";
import { readState, writeState } from "./lib/weekly-read.js";
import { lagWait, waitingSummary } from "./lib/lag-wait.js";
import { forPublicText } from "./lib/public-log.js";
import { retiredEntryFor } from "../src/retired-tools.js";

/** "$0.08" | 0.08 | "0.080" -> integer micro-dollars, or null. */
export function microUsd(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/^\$/, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) : null;
}

/** The key a listing is priced by: its path, and for the hosted connector's
 *  MCP tool listings (`/mcp#<tool>`) the path with the tool's fragment. */
export function listingKey(u) {
  return u.pathname === MCP_ENDPOINT_PATH && u.hash ? `${u.pathname}${u.hash}` : u.pathname;
}

/** Live catalog price by listing key, in micro-dollars: every priced route,
 *  and each MCP tool listing the connector sells (scripts/lib/mcp-listings.js,
 *  the list the MCP keep-alive buys), at its tool's route price. A tool the
 *  catalog does not carry (a key-gated or retired one) has no key, so its
 *  listing still reads as not sold. */
export function livePrices(pricing) {
  const out = new Map();
  for (const e of pricing?.endpoints || []) {
    const path = e.path || e.route;
    const p = microUsd(e.price ?? e.priceUsd);
    if (path && p !== null) out.set(path, p);
  }
  for (const m of mcpListingRoutes(pricing)) {
    const p = out.get(m.path);
    if (p !== undefined) out.set(m.key, p);
  }
  return out;
}

/** Paths whose charge is set per request: quoted from the input, or priced
 *  by the model the request names. */
export function quotedPaths(pricing) {
  const out = new Set();
  for (const e of pricing?.endpoints || []) {
    const path = e.path || e.route;
    if (path && (e.quoted === true || e.pricedByModel === true)) out.add(path);
  }
  for (const m of mcpListingRoutes(pricing)) if (out.has(m.path)) out.add(m.key);
  return out;
}

/** Which listings to correct: on our host, carrying a price, and that price
 *  differs from the live one. A listing whose route we no longer sell is
 *  reported, never repriced. Each update says whether the index imports the
 *  listing itself and whether the route is priced per request. */
export function planUpdates(listings, prices, domain, quoted = new Set()) {
  const updates = [], unknown = [];
  for (const l of listings) {
    let u;
    try { u = new URL(l.url); } catch { continue; }
    if (u.hostname !== domain) continue;
    const listed = microUsd(l.price_usd);
    if (listed === null) continue;
    const key = listingKey(u);
    const live = prices.get(key);
    if (live === undefined) { unknown.push(l); continue; }
    if (live !== listed) updates.push({ id: l.id, url: l.url, protocol: l.protocol, from: listed / 1e6, to: live / 1e6, imported: l.source === "bazaar", quoted: quoted.has(key) });
  }
  return { updates, unknown };
}

/** The paths and slugs the live catalog serves (priced or not), by path. */
export function liveRoutes(pricing) {
  const out = new Map();
  for (const e of pricing?.endpoints || []) {
    const path = e.path || e.route;
    if (path) out.set(path, e);
  }
  return out;
}

/** Every tool route segment and skill pack we ever published
 *  (scripts/published-slugs.json, which only grows). */
export function publishedSegments(file = new URL("./published-slugs.json", import.meta.url)) {
  const j = JSON.parse(readFileSync(file, "utf8"));
  return { tools: new Set(j.tools || []), packs: new Set(j.packs || []) };
}

/** The catalog slugs outside directories do not list (generated:
 *  scripts/lib/outside-listing-clearance.js). */
export function withheldSlugs(file = new URL("./outside-listings.json", import.meta.url)) {
  const j = JSON.parse(readFileSync(file, "utf8"));
  return new Set(Array.isArray(j.withheld) ? j.withheld : []);
}

/** A catalog tool route's published segment, or null for any other path. */
function toolSegmentOf(path) {
  const pack = /^\/api\/skill\/([a-z0-9-]+)\/?$/.exec(path);
  if (pack) return { kind: "pack", seg: pack[1] };
  const tool = /^\/api\/([a-z0-9][a-z0-9-]*)\/?$/.exec(path);
  return tool && tool[1] !== "skill" ? { kind: "tool", seg: tool[1] } : null;
}

/** The index's mark on a listing we submitted ourselves; every other source
 *  (`bazaar`, or one the index adds later) is a copy it imported. */
export const SUBMITTED_SOURCE = "self-registered";

/** Which listings on our host to remove, among the ones we submitted only: a
 *  retired route's (it answers 410), a published tool route's that the live
 *  catalog no longer lists, and a live route's whose slug outside directories
 *  do not list (`withheld`). The index's imported copy of any of these (any
 *  source but SUBMITTED_SOURCE) is `kept`, never removed. Any other live
 *  path, an MCP tool listing and any path outside the tool routes are never
 *  removed. */
export function planRemovals(listings, live, domain, published = publishedSegments(), withheld = withheldSlugs()) {
  const retired = [], unlisted = [], withdrawn = [], kept = [];
  for (const l of listings) {
    let u;
    try { u = new URL(l.url); } catch { continue; }
    if (u.hostname !== domain || u.hash) continue;
    const path = u.pathname;
    const ours = l.source === SUBMITTED_SOURCE;
    const e = live.get(path) || live.get(path.replace(/\/+$/, ""));
    if (e) {
      if (typeof e.slug === "string" && withheld.has(e.slug)) (ours ? withdrawn : kept).push({ id: l.id, url: l.url, protocol: l.protocol, slug: e.slug });
      continue;
    }
    const gone = retiredEntryFor(path);
    if (gone) { (ours ? retired : kept).push({ id: l.id, url: l.url, protocol: l.protocol, slug: gone.slug, replacement: gone.replacement || null }); continue; }
    const t = toolSegmentOf(path);
    if (t && (t.kind === "pack" ? published.packs : published.tools).has(t.seg)) (ours ? unlisted : kept).push({ id: l.id, url: l.url, protocol: l.protocol, slug: t.seg });
  }
  return { retired, unlisted, withdrawn, kept };
}

/** A description that states how many chains it is paid on. */
export const STATES_CHAIN_COUNT = /\b\d+\s+(?:block)?chains?\b/i;
const DESCRIPTION_MAX = 2000, NAME_MAX = 200;
/** The catalog's description cut to the index's limit, at a sentence end when one fits. */
export function listingDescription(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length <= DESCRIPTION_MAX) return t;
  const cut = t.slice(0, DESCRIPTION_MAX);
  const end = cut.lastIndexOf(". ");
  return end > DESCRIPTION_MAX / 2 ? cut.slice(0, end + 1) : cut;
}

/** Listings of live routes whose description states a chain count: each gets
 *  the catalog's own description, and `Agent402 <slug>` as its name when the
 *  name carries protocol tags. A listing in `skip` (being removed, or an
 *  imported copy planRemovals keeps: its importer writes it back, so a fix
 *  would be sent again every run) is left. */
export function planDescriptionFixes(listings, live, domain, skip = new Set()) {
  const fixes = [];
  for (const l of listings) {
    if (skip.has(l.id)) continue;
    let u;
    try { u = new URL(l.url); } catch { continue; }
    if (u.hostname !== domain || u.hash) continue;
    const e = live.get(u.pathname);
    if (!e || !STATES_CHAIN_COUNT.test(String(l.description || ""))) continue;
    const description = listingDescription(e.description);
    if (!description || STATES_CHAIN_COUNT.test(description)) continue;
    const name = /\((?:MPP|x402)\)/i.test(String(l.name || "")) && e.slug ? `Agent402 ${e.slug}`.slice(0, NAME_MAX) : null;
    fixes.push({ id: l.id, url: l.url, protocol: l.protocol, description, ...(name ? { name } : {}) });
  }
  return fixes;
}

/** The corrections that mean an importer wrote an old price back: imported
 *  listings of fixed-price routes. */
export function rewrittenByImporter(updates) {
  return updates.filter((u) => u.imported && !u.quoted);
}

/** An error from the index that is its outage: no answer, a 429 or a 5xx,
 *  after the second ask. A refusal (any other 4xx) is not. */
export const isIndexOutage = (e) => e?.again === true && e?.outage !== false;

/** Does a listing read back from the index carry the price we set? */
export function holdsPrice(listing, to) {
  const got = microUsd(listing?.price_usd);
  return got !== null && got === microUsd(to);
}

const timeoutMs = () => {
  const n = Number(process.env.INDEX402_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 40_000;
};
export const DEFAULT_RUN_BUDGET_MS = 780_000;
export const DEFAULT_REMOVE_MAX = 100;
const removeMax = () => {
  const n = Number(process.env.INDEX402_REMOVE_MAX);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_REMOVE_MAX;
};
const runBudgetMs = () => {
  const n = Number(process.env.INDEX402_RUN_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RUN_BUDGET_MS;
};
/** A listing field as one printable line: the index's text never starts a log line of its own. */
export const plain = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long a 429 asks us to wait, in ms: Retry-After, else the reset of the
 *  rate-limit window, bounded; null when the answer names neither. */
export function waitNamedBy(headers) {
  const get = (k) => (typeof headers?.get === "function" ? headers.get(k) : headers?.[k]);
  const after = Number(get("retry-after"));
  const reset = Number((/reset=(\d+)/.exec(String(get("ratelimit") || "")) || [])[1] ?? get("ratelimit-reset"));
  const s = Number.isFinite(after) && after > 0 ? after : Number.isFinite(reset) && reset > 0 ? reset : null;
  return s === null ? null : Math.min(s, 65) * 1000;
}

/** The claim token never reaches a log, whatever an answer echoes back. */
function withoutToken(text) {
  const token = process.env.INDEX402_TOKEN || "";
  return token ? String(text).split(token).join("[token]") : String(text);
}

async function askOnce(url, init) {
  const method = init?.method || "GET";
  let res, text;
  try {
    // One limit covers the headers and the body: an answer that starts and
    // then stalls is no answer.
    // A redirect is refused: a write's body goes to the host we named, or nowhere.
    res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs()) });
    text = await res.text();
  } catch (e) {
    const why = e?.name === "TimeoutError" ? `no answer within ${timeoutMs()} ms` : (e?.cause?.code || e?.message || "request failed");
    // A redirect we refused is our rule, not the index failing to answer.
    const redirect = /unexpected redirect/i.test(String(e?.cause?.message || ""));
    throw Object.assign(new Error(withoutToken(`${method} ${url} -> ${why}`)), { again: true, ...(redirect ? { outage: false } : {}) });
  }
  let body; try { body = JSON.parse(text); } catch { body = { raw: withoutToken(text).slice(0, 200) }; }
  // Redacted before it is cut, so a cut never leaves part of the token.
  if (!res.ok) throw Object.assign(new Error(`${method} ${url} -> ${res.status} ${plain(withoutToken(JSON.stringify(body))).slice(0, 200)}`), { status: res.status, again: res.status === 429 || res.status >= 500, waitMs: res.status === 429 ? waitNamedBy(res.headers) : null });
  return body;
}

/** One request, asked once more when the first got no usable answer. Every
 *  request here is a read or a write of one fixed value, so asking again is safe. */
async function getJson(url, init) {
  try { return await askOnce(url, init); } catch (e) {
    if (!e.again) throw e;
    console.error(`  retrying once: ${e.message}`);
    const scale = Number(process.env.INDEX402_WAIT_SCALE);
    await sleep(e.waitMs != null ? e.waitMs * (Number.isFinite(scale) && scale > 0 ? scale : 1) : Math.min(2000, timeoutMs()));
    return askOnce(url, init);
  }
}

async function main() {
  const domain = process.env.INDEX402_DOMAIN || "agent402.tools";
  const api = (process.env.INDEX402_API || "https://402index.io/api/v1").replace(/\/+$/, "");
  const pricingUrl = process.env.PRICING_URL || `https://${domain}/api/pricing`;
  const token = process.env.INDEX402_TOKEN || "";
  const dry = process.env.DRY_RUN === "1";
  const stopWritesAt = Date.now() + runBudgetMs();
  if (!token && !dry) { console.error("INDEX402_TOKEN is not set (DRY_RUN=1 to plan without it)"); process.exit(1); }

  const pricing = await getJson(pricingUrl);
  const prices = livePrices(pricing);
  if (prices.size < 100) throw new Error(`pricing read looks incomplete (${prices.size} priced routes) - refusing to act on it`);

  const listings = [];
  for (let offset = 0; offset < 20_000; offset += 200) {
    if (Date.now() > stopWritesAt) throw new Error(`run budget of ${runBudgetMs()} ms spent while reading listings (offset ${offset}); nothing was written`);
    let page;
    try { page = (await getJson(`${api}/services?q=${encodeURIComponent(domain)}&limit=200&offset=${offset}`)).services || []; } catch (e) {
      if (!isIndexOutage(e)) throw e;
      console.error(`INDEX UNAVAILABLE ${e.message}`);
      console.error("The index did not answer the listing read; nothing was written. Recorded as its outage, not a failure of ours.");
      process.exit(4);
    }
    pushAll(listings, page);
    if (page.length < 200) break;
  }
  const { updates, unknown } = planUpdates(listings, prices, domain, quotedPaths(pricing));
  const live = liveRoutes(pricing);
  const { retired, unlisted, withdrawn, kept } = planRemovals(listings, live, domain);
  const removals = [...retired, ...unlisted, ...withdrawn];
  const removing = new Set(removals.map((r) => r.id));
  const fixes = planDescriptionFixes(listings, live, domain, new Set([...removing, ...kept.map((k) => k.id)]));
  console.log(`${listings.length} listings read, ${prices.size} live prices, ${updates.length} to correct, ${unknown.length} priced listing(s) on routes we no longer sell`);
  console.log(`${retired.length} listing(s) of retired routes, ${unlisted.length} of routes no longer listed and ${withdrawn.length} withdrawn to remove (${kept.length} imported by the index kept); ${fixes.length} description(s) to correct`);
  for (const l of unknown) if (!removing.has(l.id)) console.log(`  not sold: ${plain(l.protocol)} ${plain(l.url)} (listed $${plain(l.price_usd)})`);

  let failed = 0, unavailable = 0;
  for (const [i, u] of updates.entries()) {
    if (!dry && Date.now() > stopWritesAt) {
      const left = updates.length - i;
      failed += left;
      console.error(`  run budget of ${runBudgetMs()} ms spent: ${left} correction(s) left for the next run`);
      break;
    }
    console.log(`  ${dry ? "would set" : "set"} ${plain(u.protocol)} ${plain(u.url)}: $${u.from} -> $${u.to}`);
    if (dry) continue;
    try {
      await getJson(`${api}/services/${u.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, verification_token: token, price_usd: u.to }),
      });
      const after = await getJson(`${api}/services/${u.id}`);
      if (!holdsPrice(after, u.to)) { failed++; console.error(`  NOT HELD ${plain(u.url)}: set $${u.to}, the index reads $${plain(after?.price_usd)}`); }
    } catch (e) {
      if (isIndexOutage(e)) { unavailable++; console.error(`  INDEX UNAVAILABLE ${plain(u.url)} (${u.id}): ${e.message}`); }
      else { failed++; console.error(`  FAILED ${plain(u.url)}: ${e.message}`); }
    }
  }
  // Descriptions: the catalog's own text for a listing that states a chain count.
  for (const f of fixes) {
    if (!dry && Date.now() > stopWritesAt) { failed++; console.error(`  run budget of ${runBudgetMs()} ms spent: description of ${plain(f.url)} left for the next run`); continue; }
    console.log(`  ${dry ? "would describe" : "describe"} ${plain(f.protocol)} ${plain(f.url)} with the catalog's description${f.name ? ` and the name "${plain(f.name)}"` : ""}`);
    if (dry) continue;
    try {
      await getJson(`${api}/services/${f.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ domain, verification_token: token, description: f.description, ...(f.name ? { name: f.name } : {}) }),
      });
      const after = await getJson(`${api}/services/${f.id}`);
      if (after?.description !== f.description || (f.name && after?.name !== f.name)) { failed++; console.error(`  NOT HELD ${plain(f.url)}: the description set is not the one the index reads`); }
    } catch (e) {
      if (isIndexOutage(e)) { unavailable++; console.error(`  INDEX UNAVAILABLE ${plain(f.url)} (${f.id}): ${e.message}`); }
      else { failed++; console.error(`  FAILED ${plain(f.url)}: ${e.message}`); }
    }
  }

  // Removals: a plan unless INDEX402_REMOVE=1, bounded whole by INDEX402_REMOVE_MAX.
  const removeOn = process.env.INDEX402_REMOVE === "1" && !dry;
  for (const r of retired) console.log(`  ${removeOn ? "remove" : "would remove"} ${plain(r.protocol)} ${plain(r.url)}: retired${r.replacement ? ` (replaced by ${plain(r.replacement)})` : ""}`);
  for (const r of unlisted) console.log(`  ${removeOn ? "remove" : "would remove"} ${plain(r.protocol)} ${plain(r.url)}: no longer listed`);
  for (const r of withdrawn) console.log(`  ${removeOn ? "remove" : "would remove"} ${plain(r.protocol)} ${plain(r.url)}: withdrawn`);
  if (removals.length && !removeOn) console.log(`${removals.length} removal(s) planned, none made: INDEX402_REMOVE=1 (the workflow's remove input) makes them${dry ? ", outside a dry run" : ""}.`);
  if (removals.length && removeOn) {
    const max = removeMax();
    if (removals.length > max) {
      failed++;
      console.error(`  REFUSED: ${removals.length} removals is more than INDEX402_REMOVE_MAX (${max}); nothing was removed. Read the plan with a dry run and raise the bound for one run if it is right.`);
    } else {
      const asked = [];
      for (let i = 0; i < removals.length; i += 25) {
        if (Date.now() > stopWritesAt) { failed += removals.length - i; console.error(`  run budget of ${runBudgetMs()} ms spent: ${removals.length - i} removal(s) left for the next run`); break; }
        const ids = removals.slice(i, i + 25).map((r) => r.id);
        try {
          const out = await getJson(`${api}/services/bulk-delete`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            // `service_ids` is the name the live server reads (2026-12-17), `ids` the documented one.
            body: JSON.stringify({ service_ids: ids, ids, domain, verification_token: token }),
          });
          const skipped = new Set(Array.isArray(out?.skipped) ? out.skipped : []);
          for (const id of ids) { if (skipped.has(id)) { failed++; console.error(`  SKIPPED ${plain(id)}: the index did not remove it (${plain(JSON.stringify(out?.reasons?.[id] ?? out?.reasons ?? ""))})`); } else asked.push(id); }
        } catch (e) {
          if (isIndexOutage(e)) { unavailable++; console.error(`  INDEX UNAVAILABLE removing ${ids.length} listing(s): ${e.message}`); }
          else { failed++; console.error(`  FAILED removing ${ids.length} listing(s): ${e.message}`); }
        }
      }
      // Read back: a removed listing no longer appears in the domain's list.
      if (asked.length) {
        const still = new Set();
        try {
          for (let offset = 0; offset < 20_000; offset += 200) {
            const page = (await getJson(`${api}/services?q=${encodeURIComponent(domain)}&limit=200&offset=${offset}`)).services || [];
            for (const l of page) if (asked.includes(l.id)) still.add(l.id);
            if (page.length < 200) break;
          }
          for (const id of still) { failed++; console.error(`  NOT REMOVED ${plain(id)}: the index still lists it`); }
          console.log(`  ${asked.length - still.size} listing(s) removed`);
        } catch (e) {
          if (isIndexOutage(e)) { unavailable++; console.error(`  INDEX UNAVAILABLE reading the removals back: ${e.message}`); }
          else { failed++; console.error(`  FAILED reading the removals back: ${e.message}`); }
        }
      }
    }
  }

  if (unavailable) console.error(`${unavailable} write(s) the index could not take (no answer, 429 or 5xx, asked twice): left for the next run, recorded as its outage.`);
  const rewritten = process.env.INDEX402_FLAG_REWRITTEN === "1" ? rewrittenByImporter(updates) : [];
  for (const u of rewritten) console.error(`  REWRITTEN ${plain(u.url)}: the index's own source carries $${u.from}, the catalog price is $${u.to}`);
  if (rewritten.length) console.error(`${rewritten.length} imported listing(s) of a fixed-price route were off the catalog price on the daily run: most likely the importer's source still carries an old price for them (or the run after the last deploy did not complete). A paid call to the route through that source refreshes it (bazaar-keepalive.yml with slugs, stale_days=0 and max_price_usd and max_spend_usd at or above the route's price).`);
  // A copy that says more than the catalog price overcharges nobody: it opens
  // the issue (exit 3) only once written back for 7 days. One that says less
  // than a buyer pays opens it at once.
  let waits = false;
  const stateFile = process.env.INDEX402_WAIT_STATE || "";
  if (process.env.INDEX402_FLAG_REWRITTEN === "1" && stateFile) {
    const over = rewritten.filter((u) => u.from > u.to);
    const lag = lagWait(readState(stateFile)?.since, over.map((u) => u.url));
    writeState(stateFile, { since: lag.since });
    waits = rewritten.length > 0 && over.length === rewritten.length && !lag.due.length;
    if (process.env.GITHUB_STEP_SUMMARY && waits) appendFileSync(process.env.GITHUB_STEP_SUMMARY, forPublicText(waitingSummary(lag.waiting.map((w) => ({ ...w, text: `402 Index copy above the catalog price: ${plain(w.key)}` })))));
  }
  if (failed) process.exit(1);
  if (rewritten.length && !waits) process.exit(3);
  if (unavailable) process.exit(4);
  if (waits) process.exit(5);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedDirectly) main().catch((e) => { console.error(e.message); process.exit(1); });
