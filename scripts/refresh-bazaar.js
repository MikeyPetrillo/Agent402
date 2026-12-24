// Refresh Bazaar metadata for Agent402 listings.
//
// Background: Coinbase's CDP Bazaar harvester captures per-resource metadata
// (description, serviceName, tags) when a payment is observed against that
// resource — it doesn't re-poll the 402 challenge on its own.
//
// Two modes:
//   MODE=stale   (default) — find listings whose serviceName drifted and
//                re-trigger the harvester so they pick up the current name.
//                Used by the daily refresh after renames.
//   MODE=missing — find routes in our catalog that aren't on Bazaar at all
//                and pay the minimum-cost call once each so the harvester
//                registers them. Used after large catalog additions.
//
// Stale mode steps:
//   1) Page Bazaar for our resources whose serviceName !== EXPECT_NAME
//   2) Look up each tool's example from /api/find
//   3) Pay once to make the harvester re-observe metadata
//
// Missing mode steps:
//   1) Fetch /api/pricing (our catalog) and the full Bazaar resource set, read
//      in full passes until two agree (a third on disagreement)
//   2) Diff: catalog ∖ Bazaar = routes absent from every pass
//   3) Pull examples from /openapi.json (full coverage, unlike /api/find)
//   4) Pay each from cheapest first, bounded by MAX_SPEND_USD
//   5) Re-verify the missing count
//
// Cost: stale mode is well under $1. Missing mode prints an estimate up
//   front and refuses to run if it exceeds MAX_SPEND_USD. The script is
//   idempotent — already-registered routes drop from the missing set on
//   re-run, so a timed-out run can be safely resumed.
//
// Run: BURNER_KEY=0x... node scripts/refresh-bazaar.js
//   or KEY_FILE=/tmp/agent-key node scripts/refresh-bazaar.js
// Optional env:
//   MODE              "stale" (default), "missing", "mcp" or "slugs" (below), or "sweep" (pay EVERY route
//                     priced <= MAX_PRICE_USD once — for settlement-driven
//                     registration on PAY_NETWORK, e.g. PayAI's Solana index)
//   PAY_NETWORK       "base" (default, BURNER_KEY) or "solana"
//                     (SOLANA_BURNER_KEY); both settle at the boot order's
//                     first facilitator, CDP on both chains (an untagged buy
//                     never reaches PayAI: scripts/registry-listing-pass.js
//                     settles there on purpose)
//   MAX_PRICE_USD     sweep-mode per-tool ceiling (default 0.05; the scheduled
//                     keep-alive passes its own, which admits priced routes
//                     that bill upstream credit per call)
//   SLUGS             comma-separated slug filter for missing-mode (register only these)
//   STALE_SLUGS       missing-mode: slugs (each also in SLUGS) bought though their
//                     card is listed, because what the card says is stale
//                     (scripts/lib/card-drift.js; the presence check writes it)
//   MISSING_CHAIN     missing-mode chain filter (alias or CAIP-2, e.g. "solana"),
//     or --chain       a route is missing when no Bazaar row for it carries an
//                     accept on that chain, and only routes sold on that chain
//                     count (identity-bound routes are EVM-only). The payment
//                     still goes over PAY_NETWORK: the harvester re-reads the
//                     live 402, with every accept, at any settlement it observes.
//   TARGET_URL        (default https://agent402.tools)
//   EXPECT_NAME       (default "Agent402.tools")
//   MAX_SPEND_USD     missing-mode cost ceiling (default 5)
//   DRY_RUN=1         list the work without paying
//
// MODE=slugs buys exactly the routes an explicit SLUGS list names, each once,
// listed or not, at any price (MAX_SPEND_USD still caps the run, and each
// signature is held to its route's, or its step's, list price): a slug not in
// the catalog, or an exempt kind with no cleanup rule (keepalive-plan.js
// CLEANUP_BUYS), refuses the whole run before anything is signed. A
// lasting-effect route is bought only through its cleanup rule; the memory
// writers and feedback through their cleanup sequence (one run of it covers
// every route of the sequence the list names). For a one-off refresh of
// named cards after a deploy.
//
// MODE=mcp buys MCP tool listings (scripts/lib/mcp-listings.js): the hosted
// connector's fixed-price flagship tools, each listed as an MCP tool beside its
// HTTP route. A listing is minted and refreshed only by a payment made through
// the connector's x402 MCP transport (the offer's resource is `${origin}/mcp`
// with an extension of type "mcp"), so this mode pays there, on Base, from the
// burner. It takes an explicit slug list and nothing else:
//   SLUGS             required; each entry names one of the MCP tool listings,
//                     by its catalog slug (pdf-to-markdown) or its dotted tool name
//                     (pdf.markdown), live in the catalog and not an exempt
//                     kind. Any other entry refuses the whole run; a listing
//                     named twice is bought once. No price, prefix, staleness
//                     or batch filter applies.
//   The offer must pay the server's published receiving address
//   (/.well-known/x402), hold exactly one plain exact USDC accept on Base at
//   the list price, and ask a validity window of ten minutes or less; the one
//   checked accept is the only one handed to the signer, and the signed
//   authorization is read back before it is sent. What may be signed is held
//   twice more: to the listing's list price while it is bought, and to the
//   listings' list prices together for the run.
//   DRY_RUN=1         prints each listing with its list price and the total,
//                     signs and sends nothing. With CHECK_OFFER=1 it also asks
//                     each tool for its offer (an unpaid call) and reports
//                     whether it is that tool's MCP listing offer.
//   LISTING_ORIGIN    the origin the offer's resource must name (default
//                     TARGET_URL).
// Each listing is bought exactly once: one offer read, one signature held to
// the listing's list price, one paid call. Nothing is retried, since a payment
// that was sent may still settle; a failed buy is named and the run exits 1.
//
// Exit codes: 0 = no work remaining OF OURS (includes "every buy settled, the
// Bazaar harvester just hasn't ingested them yet" — that lag is theirs, not a
// failure) · 1 = real work remaining: a buy failed, or a route was never paid
// for (spend/price cap, batch stride) · 2 = misconfigured.

import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { assertOwnPaidTarget, guardCappedSigning, capFromEnv, signedEvmValueOf, signedAtomicOf } from "./lib/buyer-guard.js";
import { knownAsset } from "../client/known-assets.js";
import { createHmac } from "node:crypto";
import { PUBLICNODE_RPCS } from "../src/rpc-terms.js";
// The keep-alive pays production from our own burner. It sends the signed
// X-Heartbeat-Token (when the job holds POW_SECRET) so every accounting
// surface books these settlements as ours, not as outside demand.
const heartbeatHeaders = () => {
  const secret = (process.env.POW_SECRET || "").trim();
  if (!secret) return {};
  const minute = Math.floor(Date.now() / 60_000);
  return { "X-Heartbeat-Token": createHmac("sha256", secret).update(`heartbeat:${minute}`).digest("base64url").slice(0, 32) };
};
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { chainOf, routeSellsOn, walkAgreed, BAZAAR_REGISTRY_URL } from "./listing-coverage.js";
import { requestExampleOf, multipartBodyFrom, MULTIPART_TYPE } from "../src/openapi-request.js";
import { usdMicros, passMicros, spendCapVerdict, fromInputOf, buyPriceUsd, cleanupBuyOf, exemptKind, isCreditsOnlyRow, batchSignCapMicros, stalestFirst, cleanupSequenceOf, sequenceMicros, cleanupContext, CLEANUP_STEPS, CLEANUP_SEQUENCES } from "./lib/keepalive-plan.js";
import { selectMcpListings, isMcpFeedRow, mcpOfferProblems, mcpListingSlugOf, publishedPayTo, usdText, MCP_LISTING_TOOLS } from "./lib/mcp-listings.js";
import { connectMcp, askMcpOffer, buyMcpListing } from "./lib/mcp-x402-client.js";
import { slowPreferOf, RESPOND_ASYNC } from "./lib/slow-route-buy.js";
import { wantsFreshPayment, receiptOfResponse } from "./lib/fresh-payment.js";
import { uptoClientOf, onlyPermitSponsoring, EIP2612_GAS_SPONSORING_KEY } from "../mcp/x402-schemes.js";
// viem + @x402/* are loaded lazily so DRY_RUN works without them installed.

const TARGET = process.env.TARGET_URL || "https://agent402.tools";
const EXPECT_NAME = process.env.EXPECT_NAME || "Agent402.tools";
const KEY_FILE = process.env.KEY_FILE || "/tmp/agent-key";
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const MODE = (process.env.MODE || "stale").toLowerCase();
const MAX_SPEND_USD = Number(process.env.MAX_SPEND_USD || "5");
// Which chain the paid requests settle on. "base" (default) pays via the EVM
// BURNER_KEY, "solana" via SOLANA_BURNER_KEY. Both settle at CDP, first on
// every chain its /supported lists (src/payments.js), which is what the Bazaar
// harvester observes; every payment also makes harvesters re-observe the live
// 402 with the full multi-chain accepts. PayAI's registry sees only what PayAI
// settles, which scripts/registry-listing-pass.js asks for per request.
const PAY_NETWORK = (process.env.PAY_NETWORK || "base").toLowerCase();
// Sweep-mode price ceiling per tool: skip anything above it. Routes that bill
// real upstream credit per call sit on both sides of any ceiling, so the
// caller chooses how far up to buy (the scheduled keep-alive sets its own);
// what is skipped stays findable via the live 402.
const MAX_PRICE_USD = Number(process.env.MAX_PRICE_USD || (MODE === "sweep" ? "0.05" : "Infinity"));
// UPSTREAM_FREE_ONLY=1 sweeps only routes that cost us nothing per call at a
// third party, so the pass can run daily instead of weekly. The price ceiling
// is only a PROXY for upstream cost (a cheap paid-upstream call still bills us
// per call upstream); this is the real question, asked of the server. Memory tools are
// admitted by name: they are wallet-keyed rather than compute-payable, and the
// only resource they consume is our own Railway volume.
const UPSTREAM_FREE_ONLY = /^(1|true|yes)$/i.test(process.env.UPSTREAM_FREE_ONLY || "");
// The inverse, for the priced pass: skip what the daily zero-upstream pass has
// already settled today, so the weekly one is not re-buying 177 routes that are
// already well inside the 30-day window. Each skipped route is one fewer
// facilitator settlement against CDP's 1,000/month free tier.
const SKIP_UPSTREAM_FREE = /^(1|true|yes)$/i.test(process.env.SKIP_UPSTREAM_FREE || "");
// Floor, so the expensive tail can be swept on its own cadence without the
// cheap routes riding along.
const MIN_PRICE_USD = Number(process.env.MIN_PRICE_USD || "0");
// Group selector, so a natural family (the skill packs are all "skill-") can be
// given its own cadence without pasting sixty-odd slugs into a dispatch input.
const SLUG_PREFIX = (process.env.SLUG_PREFIX || "").trim();
// Only pay for what is about to be culled. A listing's 30-day clock is reset by
// ANY settlement, ours or a customer's, so a route that is actually selling
// needs nothing from us - and measured 2026-08-31, 371 of our 452 listings had
// exactly one payer (the burner) while 62 had a real outside buyer. Paying for
// all of them every day buys advertisement we already have. STALE_DAYS sweeps
// only listings whose lastCalledAt is older than N days, plus anything not
// listed at all. Unset = the old behaviour, sweep everything selected.
const STALE_DAYS = Number(process.env.STALE_DAYS || "0");
// A failed sweep buy fails the pass when its listing is this old or unlisted
// (AT_RISK_DAYS, default 20: a failure at the 21-day weekly pass is reported
// with one more pass left before the 30-day removal).
const AT_RISK_DAYS = Number(process.env.AT_RISK_DAYS || "20");
const UPSTREAM_FREE_EXTRA = new Set((process.env.UPSTREAM_FREE_EXTRA || "memory-").split(",").map((x) => x.trim()).filter(Boolean));
const costsNothingUpstream = (t) =>
  t.computePayable || [...UPSTREAM_FREE_EXTRA].some((p) => t.slug === p || t.slug.startsWith(p));
const SLUGS_FILTER = process.env.SLUGS ? new Set(process.env.SLUGS.split(",").map(s => s.trim())) : null;
// Listed routes whose card is stale (the presence check's stale_slugs): bought
// once like a missing route, and only when SLUGS names them too.
const STALE_SLUGS = new Set((process.env.STALE_SLUGS || "").split(",").map((x) => x.trim()).filter(Boolean));
// REQUIRE_SLUGS=1: a caller that passes a computed list (the tail pass, the
// deploy job's price-change buy) refuses to run on an empty one, which would
// otherwise mean "no filter" and sweep every route under the price ceiling.
const REQUIRE_SLUGS = /^(1|true|yes)$/i.test(process.env.REQUIRE_SLUGS || "");
// Missing-mode chain filter: `--chain solana` (or MISSING_CHAIN) counts a route
// as missing until a Bazaar row for it carries that chain's accept, so a row
// harvested before the chain was offered is refreshed, not just an absent row.
const MISSING_CHAIN = (() => {
  const i = process.argv.indexOf("--chain");
  const raw = (i > -1 && process.argv[i + 1]) || process.env.MISSING_CHAIN || "";
  if (!raw) return null;
  const c = chainOf(raw);
  if (!c) { console.error(`refresh-bazaar: unknown chain "${raw}"`); process.exit(2); }
  return c;
})();
// Deterministic batching for large sweeps: split the (sorted) work list into
// BATCH_COUNT interleaved groups and run only BATCH_INDEX. Lets a big settlement
// sweep run in several bounded passes (each ~1/COUNT of the routes + cost) so no
// single pass runs long enough to time out. Default = one batch (everything).
const BATCH_COUNT = Math.max(1, parseInt(process.env.BATCH_COUNT || "1", 10) || 1);
// Not clamped: a matrix job whose index is past BATCH_COUNT (a fixed matrix run
// with fewer batches) selects nothing, so it never repeats another job's buys.
export const batchIndexOf = (raw) => Math.max(0, parseInt(raw || "0", 10) || 0);
/** True when work-list position i belongs to batch idx of count. */
export const inBatch = (i, count, idx) => i % count === idx;
const BATCH_INDEX = batchIndexOf(process.env.BATCH_INDEX);
/** A batch count above the number of matrix jobs leaves the routes of the
 *  missing batches unbought; refuse it rather than end green. */
export const batchCountFits = (count, matrixSize) => !(matrixSize > 0) || count <= matrixSize;
const BATCH_MATRIX_SIZE = parseInt(process.env.BATCH_MATRIX_SIZE || "0", 10) || 0;
const BAZAAR_URL = BAZAAR_REGISTRY_URL;
const HOST = new URL(TARGET).host;

function priceToUsd(s) {
  return Number(String(s || "").replace(/[^\d.]/g, "")) || 0;
}

const pathOf = (it) => {
  try { return new URL(it.resource).pathname; } catch { return null; }
};

// Our rows from the feed. The feed indexes with a lag and a single walk can
// come back partially populated, so it is read in full passes until two agree
// (walkAgreed); a row seen in ANY pass counts as listed, so a route is treated
// as missing only when every pass lacks it.
async function readOurRows() {
  const feed = await walkAgreed(BAZAAR_URL, {
    isOurs: (it) => (it.resource || "").includes(HOST),
    keyOf: pathOf,
    log: (m) => console.log(m),
  });
  const counts = feed.passes.map((p) => `${p.total} rows / ${p.keys.size} ours`).join(", ");
  console.log(
    `Bazaar read in ${feed.passes.length} passes (${counts})` +
      (feed.agreed ? "; the last two agree." : "; passes disagree, so only routes absent from every pass count as missing.")
  );
  return feed;
}

/** path -> the serviceName the payment middleware lists that route under. */
export async function expectedServiceNamesByPath(endpoints) {
  const { catalogServiceNameFor } = await import("../src/payments.js");
  const list = (Array.isArray(endpoints) ? endpoints : []).filter((e) => e && typeof e.path === "string" && e.path);
  const nameFor = catalogServiceNameFor(list);
  return new Map(list.map((e) => [e.path, nameFor(e)]));
}

/** The feed rows stale mode reads: every row of ours but the MCP tool listings. */
export const staleCandidates = (items) => (items || []).filter((it) => !isMcpFeedRow(it));

async function loadStaleRoutes() {
  // serviceName is PER TOOL since 2026-08-31 ("Extract article", not
  // "Agent402.tools"), because 168 identical rows in a 14,000-row index answer
  // no query an agent would type. So "stale" can no longer mean "differs from
  // one constant" - that would flag every listing we have. It means the name
  // the Bazaar holds differs from the name the catalog declares for that route
  // right now. EXPECT_NAME stays as the fallback for routes the catalog no
  // longer carries.
  // The name the route lists under is the derived serviceName (cut to the
  // protocol's 32 characters, siblings kept apart), not the raw catalog name:
  // compared with the raw name, every name over 32 characters reads stale.
  let expected = new Map();
  try {
    const r = await fetch(`${TARGET}/api/pricing`);
    if (r.ok) expected = await expectedServiceNamesByPath((await r.json()).endpoints);
  } catch { /* fall back to the constant below */ }
  const feed = await readOurRows();
  const wantFor = (path) => expected.get(path) ?? EXPECT_NAME;
  // A path seen with the expected name in any pass is not stale: only a drift
  // every pass agrees on is paid for.
  const current = new Set();
  // An MCP tool listing (resource /mcp#<tool>) is not a catalog route: it has
  // no path of its own to compare or to pay, so it is never read as stale here.
  const httpRows = staleCandidates(feed.items);
  for (const it of httpRows) {
    const p = pathOf(it);
    if (p && it.serviceName === wantFor(p)) current.add(p);
  }
  const stale = new Map();
  for (const it of httpRows) {
    const p = pathOf(it);
    if (!p || current.has(p) || stale.has(p)) continue;
    stale.set(p, { slug: p.replace(/^\/api\//, ""), path: p, serviceName: it.serviceName || "(null)" });
  }
  console.log(`Scanned ${feed.total} Bazaar resources; ${stale.size} stale on ${HOST}.`);
  return [...stale.values()];
}

async function loadExample(slug) {
  // /api/find returns examples per slug; query by slug to get an exact match.
  const r = await fetch(`${TARGET}/api/find?q=${encodeURIComponent(slug)}`);
  if (!r.ok) return null;
  const j = await r.json();
  const hit = (j.results || []).find((x) => x.slug === slug);
  if (!hit) return null;
  return {
    method: hit.route.split(" ")[0],
    path: hit.route.split(" ")[1],
    example: hit.example || {},
    price: hit.price,
  };
}

// Missing-mode helpers ----------------------------------------------------

async function loadCatalog() {
  const r = await fetch(`${TARGET}/api/pricing`);
  if (!r.ok) throw new Error(`/api/pricing HTTP ${r.status}`);
  const j = await r.json();
  const tools = j.tools || j.endpoints || [];
  const rails = Array.isArray(j.payment?.networks) ? j.payment.networks : null;
  return tools.map((t) => ({
    slug: t.slug,
    method: (t.method || "GET").toUpperCase(),
    path: t.path,
    price: t.price,
    // What one buy may pay: the list price, or a quoted route's published
    // fromInput quote above it (keepalive-plan.js buyPriceUsd). The price
    // filters, the pass estimate and each signature's cap all read it.
    priceUsd: fromInputOf(t) ? buyPriceUsd(t) : priceToUsd(t.price),
    // A slow route (its row's async block) is paid with Prefer: respond-async
    // up front: sent bare, it signs a payment the 400 throws away, and the
    // signed-spend budget, which counts every signature, refuses the retry.
    prefer: slowPreferOf(t.async, { method: t.method }),
    asyncMaxSeconds: Number(t.async?.maxSeconds) || null,
    // The server's flags for an effect that outlives the answer (the sweep's
    // screen, sweepExemption, reads them with the slug).
    lastingEffect: t.lastingEffect === true,
    spendsOwnWallet: t.spendsOwnWallet === true,
    paysThirdPartySeller: t.paysThirdPartySeller === true,
    // Read by exemptKind: a credits-only route has no wallet payment to make.
    paymentMethods: t.paymentMethods,
    // Whether the route sells on the --chain filter (without one, on any chain).
    onChain: MISSING_CHAIN ? routeSellsOn(t, MISSING_CHAIN, rails) : !isCreditsOnlyRow(t),
    // The server's own PoW-eligibility flag. A tool is compute-payable only
    // when it makes NO external call - scripts/test-free-tier-egress.js drives
    // every one of them under an egress-recording preload and requires zero
    // attributed egress, refusing to report a clean run unless a planted
    // control proves the probe can still see a leak. So this is a MEASURED
    // "costs nothing upstream", not a hand-kept list that drifts.
    computePayable: t.computePayable === true,
    // A quoted route's published example can ask more than its list price,
    // which the buy never pays; its fromInput is quoted inside it.
    fromInput: fromInputOf(t),
    quoted: t.quoted === true,
    pricedByModel: t.pricedByModel === true,
  }));
}

// Paths with a Bazaar row in any pass of the feed read; under --chain, paths
// with a row whose accepts carry that chain (a row minted before the chain was
// offered does not count).
export function registeredPaths(items, chain = MISSING_CHAIN) {
  const reg = new Set();
  for (const it of items || []) {
    if (chain && !(it.accepts || []).some((a) => a && a.network === chain.caip2)) continue;
    const p = pathOf(it);
    if (p) reg.add(p);
  }
  return reg;
}

// path -> ms since CDP last observed a settlement for it, the freshest reading
// across passes. A path absent here is not listed at all, which is always worth
// a settlement.
export function freshnessOf(items, now = Date.now()) {
  const fresh = new Map();
  for (const it of items || []) {
    const t = Date.parse(it.quality?.lastCalledAt || "");
    const p = pathOf(it);
    if (!p || !Number.isFinite(t)) continue;
    const age = now - t;
    if (!fresh.has(p) || age < fresh.get(p)) fresh.set(p, age);
  }
  return fresh;
}

/** Map(`${METHOD} ${path}` -> example input) from an OpenAPI document. An
 *  operation whose published body is multipart/form-data is also listed in
 *  the map's `multipart` (key -> its text fields): it is paid with a file
 *  part, since a JSON body is refused 400 before any payment and the route
 *  would never settle. */
/** The body fields a request-priced route takes as the buyer's own spend
 *  ceiling: its 402 quotes at most that figure (decide-execute's maxBudgetUsd). */
export const SPEND_CEILING_FIELDS = Object.freeze(["maxBudgetUsd"]);

export function examplesFromSpec(spec) {
  const out = new Map();
  out.multipart = new Map();
  // key -> the spend-ceiling field its JSON body schema declares (SPEND_CEILING_FIELDS).
  out.ceilings = new Map();
  for (const [p, methods] of Object.entries(spec?.paths || {})) {
    for (const [m, op] of Object.entries(methods || {})) {
      const key = `${m.toUpperCase()} ${p}`;
      const props = op?.requestBody?.content?.["application/json"]?.schema?.properties || {};
      const ceiling = SPEND_CEILING_FIELDS.find((f) => props[f]?.type === "number");
      if (ceiling) out.ceilings.set(key, ceiling);
      const published = requestExampleOf(op);
      if (published?.contentType === MULTIPART_TYPE) {
        const fields = published.example && typeof published.example === "object" ? published.example : {};
        out.multipart.set(key, fields);
        out.set(key, fields);
        continue;
      }
      const body = op.requestBody?.content?.["application/json"]?.example;
      if (body && typeof body === "object") {
        out.set(key, body);
        continue;
      }
      const params = (op.parameters || []).filter((x) => x.example !== undefined);
      if (params.length) {
        const obj = {};
        for (const x of params) obj[x.name] = x.example;
        out.set(key, obj);
        continue;
      }
      out.set(key, {}); // no example - try an empty payload
    }
  }
  return out;
}

async function loadOpenapiExamples() {
  const r = await fetch(`${TARGET}/openapi.json`);
  if (!r.ok) throw new Error(`/openapi.json HTTP ${r.status}`);
  return examplesFromSpec(await r.json());
}

// The clip a multipart route is paid with: the target's own speech fixture,
// the one /api/transcribe's published example uses.
let audioClip = null;
async function speechClip() {
  if (!audioClip) {
    const r = await fetch(`${TARGET}/fixtures/sample-speech.wav`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`audio clip fetch HTTP ${r.status}`);
    audioClip = new Uint8Array(await r.arrayBuffer());
  }
  return audioClip;
}

/** The url and fetch init one sweep buy sends: query parameters for a GET, a
 *  file part for a multipart route, the JSON example otherwise. A quoted route
 *  with a fromInput (scripts/lib/keepalive-plan.js) sends that body instead of
 *  its example. */
export async function sweepRequest(t, examples, { target = TARGET, headers = {}, clip = speechClip } = {}) {
  const key = `${t.method} ${t.path}`;
  if (t.prefer) headers = { ...headers, Prefer: t.prefer };
  const from = fromInputOf(t);
  if (from && t.method !== "GET") return { url: `${target}${t.path}`, init: { method: t.method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(from) } };
  let example = from || examples.get(key) || {};
  // A request-priced route with no fromInput whose body takes the buyer's own
  // spend ceiling (decide-execute's maxBudgetUsd) is sent with that ceiling at
  // its list price, so its 402 quotes the list price and the per-signature
  // guard, which holds each signature to the list price, lets it through.
  const ceiling = t.quoted && !from && t.method !== "GET" ? examples.ceilings?.get(key) : null;
  if (ceiling && Number(t.priceUsd) > 0) example = { ...example, [ceiling]: Number(t.priceUsd) };
  if (t.method === "GET") return { url: `${target}${t.path}${Object.keys(example).length ? "?" + new URLSearchParams(example).toString() : ""}`, init: { method: "GET", headers: { ...headers } } };
  const fields = examples.multipart?.get(key);
  // No Content-Type on a multipart body: fetch writes it with the boundary.
  if (fields) return { url: `${target}${t.path}`, init: { method: t.method, headers: { ...headers }, body: multipartBodyFrom(fields, { bytes: await clip(), type: "audio/wav", filename: "sample-speech.wav" }) } };
  return { url: `${target}${t.path}`, init: { method: t.method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(example) } };
}

/** The sweep's failed buys that put a listing at risk: the route is not listed
 *  at all, or its last settlement is `atRiskDays` old or more (20: a weekly
 *  pass that fails at 21 days is reported then, with one more pass left
 *  before the 30-day removal). `failed` is a list of paths,
 *  `freshness` the map freshnessOf builds (empty when no feed was read: then
 *  nothing is known to be at risk). */
export function atRiskFailures(failed, freshness, atRiskDays = 20) {
  if (!freshness || freshness.size === 0) return [];
  return failed.filter((p) => { const age = freshness.get(p); return age === undefined || age >= atRiskDays * 86400000; });
}

/** The sweep's exit code: 1 on a wipeout (buys failed and none succeeded) and
 *  on any failed buy that leaves a listing at risk, 0 otherwise. */
export function sweepVerdict({ ok = 0, fail = 0, failedPaths = [] }, freshness, atRiskDays = 20) {
  const atRisk = atRiskFailures(failedPaths, freshness, atRiskDays);
  return { atRisk, exitCode: atRisk.length || (fail > 0 && ok === 0) ? 1 : 0 };
}

/** Why the scheduled sweep leaves a route out, or null when it may buy it.
 *  A route whose effect outlives the answer (keepalive-plan.js exemptKind:
 *  lasting-effect, the route-execute tiers) is left out, as the presence
 *  buys leave it out, unless it has a cleanup rule (CLEANUP_BUYS), which
 *  buyMissingRoute then holds the request and the answer to. */
export function sweepExemption(t) {
  const kind = exemptKind(t);
  if ((kind === "lasting-effect" || kind === "route-execute") && !cleanupBuyOf(t?.slug)) return kind;
  return null;
}

/** The routes a cleanup sequence buys together (keepalive-plan.js
 *  CLEANUP_SEQUENCES), collapsed to one buy each: the first of a sequence's
 *  routes leads it, carries the sequence's planned spend as its price (every
 *  step, leftover removal included, at its list price from the same catalog;
 *  unreadable = Infinity, which no cap admits) and the paths of the others,
 *  which its run refreshes too. Applied before the batch stride, so one
 *  sequence is bought by one job. Pure. */
export function collapseSequences(routes, catalog) {
  const bySlug = new Map(catalog.map((t) => [t.slug, t]));
  const out = [], lead = new Map();
  for (const t of routes) {
    const seq = cleanupSequenceOf(t.slug);
    if (!seq) { out.push(t); continue; }
    const have = lead.get(seq.name);
    if (have) { have.covers.push(t.path); continue; }
    const micros = sequenceMicros(seq, (s) => usdMicros(bySlug.get(s)?.priceUsd));
    const l = { ...t, sequence: seq.name, covers: [], priceUsd: micros === null ? Infinity : micros / 1e6 };
    lead.set(seq.name, l);
    out.push(l);
  }
  return out;
}

/** MODE=slugs: the routes an explicit SLUGS list names, each once, or the
 *  reasons the whole list is refused: a slug not in the catalog, or one no
 *  keep-alive buys (an exempt kind with no cleanup rule). Pure. */
export function explicitSelection(catalog, asked) {
  const bySlug = new Map(catalog.map((t) => [t.slug, t]));
  const routes = [], refused = [];
  for (const slug of [...new Set(asked)]) {
    const t = bySlug.get(slug);
    if (!t) { refused.push(`${slug}: not in the catalog`); continue; }
    const kind = exemptKind(t);
    if (kind && !cleanupBuyOf(slug)) { refused.push(`${slug}: ${kind}, with no cleanup rule`); continue; }
    routes.push(t);
  }
  return { routes, refused };
}

export async function runMissingMode({ sweep = false, explicit = false } = {}) {
  if (explicit) sweep = true;
  const needFeed = !explicit && (!sweep || STALE_DAYS > 0);
  const [catalog, feed, examples] = await Promise.all([
    loadCatalog(),
    needFeed ? readOurRows() : Promise.resolve(null),
    loadOpenapiExamples(),
  ]);
  const registered = sweep ? new Set() : registeredPaths(feed.items);
  const freshness = STALE_DAYS > 0 && feed ? freshnessOf(feed.items) : new Map();
  // A path we have never listed has no freshness reading, and that is exactly
  // the case that needs a settlement - so an unknown path is treated as stale,
  // never as fresh. Same rule as the rest of this repo: a missing measurement
  // is not a passing one.
  const isStale = (t) => {
    if (!(STALE_DAYS > 0) || explicit) return true;
    const age = freshness.get(t.path);
    return age === undefined || age >= STALE_DAYS * 86400000;
  };
  // sweep = pay EVERY affordable route once (settlement-driven registration on
  // the PAY_NETWORK chain + re-observe of the multi-chain accepts), cheapest
  // first so a timeout loses the least coverage. missing = only routes the
  // Bazaar has never seen, expensive first so skill packs register before a
  // timeout.
  let selected;
  if (explicit) {
    const asked = SLUGS_FILTER ? [...SLUGS_FILTER].filter(Boolean) : [];
    if (!asked.length) { console.error("refresh-bazaar: MODE=slugs needs an explicit SLUGS list. Nothing is bought without one."); return 2; }
    const sel = explicitSelection(catalog, asked);
    if (sel.refused.length) {
      for (const r of sel.refused) console.error(`  refused ${r}`);
      console.error("refresh-bazaar: refusing the whole list; nothing is bought.");
      return 2;
    }
    selected = sel.routes;
  }
  const missing = collapseSequences(selected || catalog
    .filter((t) => t.onChain)
    .filter((t) => sweep || !registered.has(t.path) || STALE_SLUGS.has(t.slug))
    .filter((t) => !SLUGS_FILTER || SLUGS_FILTER.has(t.slug))
    .filter((t) => t.priceUsd <= MAX_PRICE_USD)
    .filter((t) => !UPSTREAM_FREE_ONLY || costsNothingUpstream(t))
    .filter((t) => !SKIP_UPSTREAM_FREE || !costsNothingUpstream(t))
    .filter((t) => t.priceUsd > MIN_PRICE_USD)
    .filter((t) => !SLUG_PREFIX || t.slug.startsWith(SLUG_PREFIX))
    .filter((t) => isStale(t))
    .filter((t) => !sweep || !sweepExemption(t))
    .sort((a, b) => (sweep ? a.priceUsd - b.priceUsd : b.priceUsd - a.priceUsd)), catalog)
    // Batch stride (applied after sort so each batch is a price-balanced
    // slice; an explicit list is one batch).
    .filter((_, i) => explicit || inBatch(i, BATCH_COUNT, BATCH_INDEX));
  // A sweep batch buys its stalest listings first: if it runs out of time or
  // budget, what is left is the freshest, never a listing about to age out.
  if (sweep && freshness.size) missing.splice(0, missing.length, ...stalestFirst(missing, (t) => freshness.get(t.path)));
  const batchNote = BATCH_INDEX >= BATCH_COUNT ? " · job past the batch count, nothing selected"
    : BATCH_COUNT > 1 ? ` · batch ${BATCH_INDEX + 1}/${BATCH_COUNT}` : "";
  const chainNote = MISSING_CHAIN ? ` (rows carrying ${MISSING_CHAIN.name}, ${catalog.filter((t) => t.onChain).length} routes sold there)` : "";
  console.log(
    sweep
      ? `Catalog: ${catalog.length} · sweeping ${missing.length} routes under the price ceiling via ${PAY_NETWORK}${batchNote}`
      : `Catalog: ${catalog.length} · already on Bazaar: ${registered.size}${chainNote} · missing: ${missing.length}${STALE_SLUGS.size ? " (listed routes whose card is stale included)" : ""}${batchNote}`
  );
  if (!missing.length) {
    console.log("Nothing to register.");
    return 0;
  }

  // Counts only in these logs: a pass's totals and caps are not printed (the
  // run logs are public), only route counts and whether the cap held.
  const estCost = missing.reduce((s, t) => s + t.priceUsd, 0);
  if (estCost > MAX_SPEND_USD) {
    console.error(`The ${missing.length} routes' list prices together are over the MAX_SPEND_USD cap. Refusing to run. Raise MAX_SPEND_USD or filter the set.`);
    return 2;
  }
  console.log(`The ${missing.length} routes' list prices together are within the MAX_SPEND_USD cap.`);

  if (DRY_RUN) {
    console.log("DRY_RUN=1 — listing the work without paying:");
    for (const t of missing.slice(0, 20)) console.log(`  ${t.method} ${t.path}`);
    if (missing.length > 20) console.log(`  … and ${missing.length - 20} more`);
    return 0;
  }

  // The cap holds during the pass too, not only on the estimate, and it
  // counts what was SIGNED, not what answered 200: every signature (a retry's
  // included, since a buy reported failed may still have settled) adds its
  // authorization value, a signature that would take the signed total over
  // MAX_SPEND_USD is refused before it is made, and each signature is held to
  // the route's planned list price, so a 402 asking more (a deploy that raised
  // the price mid-pass) is refused rather than paid.
  // The in-pass budget is sized from this batch's own planned total with a
  // margin (batchSignCapMicros), so a retry's signature does not starve the
  // batch's last route, and it never passes MAX_SPEND_USD, the hard cap. The
  // scheduled pass's cap (bazaar-keepalive.yml) leaves room for that margin.
  const budget = signedSpendBudget(Math.min(usdMicros(MAX_SPEND_USD), batchSignCapMicros(missing.map((t) => ({ micros: usdMicros(t.priceUsd) })))) / 1e6);
  const payFetch = await buildPayFetch(budget);
  const bySlug = new Map(catalog.map((t) => [t.slug, t]));
  console.log(`Buying ${missing.length} routes …`);

  // `bought` records the paths whose settlement we actually observed, so the
  // post-check below can tell "the harvester hasn't ingested it yet" apart from
  // "this route never got paid for".
  const results = { ok: 0, fail: 0, errors: [], bought: new Set(), failedPaths: [] };
  for (let i = 0; i < missing.length; i++) {
    const t = missing[i];
    const key = `${t.method} ${t.path}`;
    if (!budget.fits(t.priceUsd)) {
      console.error(`  CAP ${key} not bought: what the pass has signed plus this route is over the MAX_SPEND_USD cap.`);
      results.fail++;
      results.errors.push(`${t.path}: spend cap`);
      results.failedPaths.push(t.path);
      continue;
    }
    budget.forRoute(t.priceUsd);
    await buyMissingRoute(t, { payFetch, examples, budget, results, bySlug, payer: payFetch.payer, headers: heartbeatHeaders(), progress: i % 50 === 0 || i === missing.length - 1 ? `[${i + 1}/${missing.length}] ` : null });
  }
  budget.forRoute(null);
  console.log(`\n${sweep ? "Sweep" : "Registration"} pass complete: ${results.ok} ok, ${results.fail} failed, ${budget.signatures} signature(s).`);

  if (sweep) {
    // Settlement-driven indexes have no public recount endpoint: success = the
    // settlements happened. Every failed buy is named. The pass fails on a
    // wipeout, and on a failed buy whose listing is at risk (not listed, or
    // last settled long enough ago that the next pass may come too late).
    if (results.failedPaths.length) console.warn(`Failed buys (${results.failedPaths.length}): ${results.failedPaths.join(", ")}`);
    const verdict = sweepVerdict(results, freshness, AT_RISK_DAYS);
    if (verdict.atRisk.length) console.error(`${verdict.atRisk.length} failed buy(s) leave a listing at risk of removal (not listed, or no settlement in ${AT_RISK_DAYS} days): ${verdict.atRisk.join(", ")}`);
    return verdict.exitCode;
  }

  // Bazaar harvester is not instant. Give it ~60s then re-verify.
  console.log("Waiting 60s for the Bazaar harvester to catch up …");
  await new Promise((r) => setTimeout(r, 60000));
  const afterReg = registeredPaths((await readOurRows()).items);
  const stillMissing = catalog.filter((t) => t.onChain && !afterReg.has(t.path));
  console.log(`After: ${afterReg.size} registered, ${stillMissing.length} still missing (harvester may continue to catch up).`);
  if (stillMissing.length === 0) return 0;

  const verdict = missingModeVerdict({
    failCount: results.fail,
    okCount: results.ok,
    stillMissingPaths: stillMissing.map((t) => t.path),
    boughtPaths: results.bought,
  });
  console[verdict.exitCode === 0 ? "log" : "error"](verdict.message);
  return verdict.exitCode;
}

/** The body a request init carries, parsed, or null (a GET, a multipart
 *  body, unparseable JSON). */
function jsonBodyOf(init) {
  if (typeof init?.body !== "string") return null;
  try { return JSON.parse(init.body); } catch { return null; }
}

/** One missing route's buy, up to three attempts: adds to `results` (ok,
 *  fail, errors, bought, failedPaths). A lasting-effect route with a cleanup
 *  rule (keepalive-plan.js CLEANUP_BUYS) is sent only when the rule passes
 *  its body, before anything is signed, and its 200 counts as bought but the
 *  run fails unless the answer confirms the effect ended (a session closed;
 *  a plan run complete on our own tools alone).
 *  Pure over the fetches and the clock it is given, so a test runs it with a
 *  stub payer. */
export async function buyMissingRoute(t, { payFetch, examples, budget, results, bySlug = new Map(), payer = null, target = TARGET, headers = {}, progress = null, buy = buyOnce, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, warn = console.warn } = {}) {
  const key = `${t.method} ${t.path}`;
  const cleanup = cleanupBuyOf(t.slug);
  const failed = (why) => { warn(`  FAIL ${key} → ${why}`); results.fail++; results.errors.push(`${t.path}: ${why}`); results.failedPaths.push(t.path); };
  // A sequence route: its sequence is paid step by step and refreshes every
  // route it covers; the run counts as bought only when it ended clean.
  if (cleanup?.sequence) {
    const seq = CLEANUP_SEQUENCES[cleanup.sequence];
    const covered = [t.path, ...(t.covers || [])];
    const run = seq ? await runCleanupSequence(seq, { bySlug, payFetch, budget, payer, headers, buy, target, log, warn }) : { ok: false, problems: ["no such sequence"] };
    for (const p of covered) {
      if (run.ok) { results.ok++; results.bought.add(p); continue; }
      results.fail++; results.errors.push(`${p}: cleanup sequence ${cleanup.sequence} did not end clean`); results.failedPaths.push(p);
    }
    if (run.ok) log(`  OK ${key}: the ${cleanup.sequence} sequence was bought and ended clean (${covered.length} route(s))`);
    else warn(`  FAIL ${key} → the ${cleanup.sequence} sequence did not end clean: ${run.problems.join("; ").slice(0, 600)}`);
    return;
  }
  // A cleanup rule with a body of its own sends that body, never the example.
  const requestOf = () => (cleanup?.body
    ? { url: `${target}${t.path}`, init: { method: t.method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(cleanup.body) } }
    : sweepRequest(t, examples, { target, headers }));
  if (cleanup) {
    const { init } = await requestOf();
    if (!cleanup.requestClean(jsonBodyOf(init))) { failed("not bought: its request is outside the route's cleanup rule (it could leave an effect behind)"); return; }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    budget.refused = null;
    try {
      const { url, init } = await requestOf();
      const res = await buy(payFetch, url, init, { maxSeconds: t.asyncMaxSeconds });
      if (res.status === 200) {
        results.ok++;
        results.bought.add(t.path);
        if (cleanup) {
          let answer = null;
          try { answer = res.job ? (res.job.result?.body ?? null) : await res.res?.json(); } catch { answer = null; }
          if (!cleanup.answerClean(answer)) { failed("bought, but the answer did not confirm the cleanup rule (an effect may outlive it)"); return; }
          log(`  OK ${key}: bought, and the answer confirmed its cleanup rule`);
          return;
        }
        if (progress !== null || res.job) log(`  ${progress || ""}OK ${key}${res.job ? " as a job" : ""}`);
        return;
      }
      if (retryable(res, attempt)) {
        warn(`  RETRY ${key} → HTTP ${res.status} (attempt ${attempt + 1}/3, waiting 5s)`);
        await sleep(5000);
        continue;
      }
      const body = res.text ?? (await res.res?.text().catch(() => "")) ?? "";
      warn(`  FAIL ${key} → HTTP ${res.status} ${res.note ? res.note + " " : ""}${body.slice(0, 120)}`);
      results.fail++;
      results.errors.push(`${t.path}: HTTP ${res.status}`);
      results.failedPaths.push(t.path);
      return;
    } catch (e) {
      // A signature our own caps refused is not retried: the next attempt
      // would meet the same 402 and the same cap.
      const capRefusal = budget.refused || /refused before sending|selected accept refused/.test(String(e?.message || ""));
      // No Permit2 allowance: every attempt would meet the same refusal.
      const why = String(e?.message || "");
      if (why.includes(PERMIT2_MISSING)) { failed(why.slice(why.indexOf(PERMIT2_MISSING)).slice(0, 200)); return; }
      if (attempt < 2 && !capRefusal) {
        warn(`  RETRY ${key} → ${(e.message || "").slice(0, 80)} (attempt ${attempt + 1}/3, waiting 5s)`);
        await sleep(5000);
        continue;
      }
      failed(capRefusal ? "refused by the spend cap or the route's planned price" : (e && e.message ? e.message : String(e)).slice(0, 160));
      return;
    }
  }
}

/** The settlement transaction a paid answer's receipt names, or null. */
export function receiptTxOf(res) {
  const h = res?.headers?.get?.("payment-response") || res?.headers?.get?.("x-payment-response");
  if (!h) return null;
  try {
    const tx = JSON.parse(Buffer.from(String(h), "base64").toString("utf8"))?.transaction;
    return typeof tx === "string" && tx.length > 0 && tx.length <= 200 ? tx : null;
  } catch { return null; }
}

/** One cleanup sequence (keepalive-plan.js CLEANUP_SEQUENCES), paid step by
 *  step. Each step's request is built from what the run learned, refused
 *  unsigned unless it passes the step's rule (CLEANUP_STEPS), and paid once
 *  (no retry: a write whose answer was lost is found by the final reads and
 *  removed), each signature held to that step's list price and to what is
 *  left of the pass's budget; its 200 must pass the step's answer rule. The
 *  writes are bound to the signed EIP-3009 payer, so a run with no EVM payer
 *  (PAY_NETWORK=solana) buys nothing. Resolves { ok, problems }. Pure over
 *  the fetch it is given, so a test runs it against a local paid boot. */
export async function runCleanupSequence(seq, { bySlug, payFetch, budget, payer, headers = {}, buy = buyOnce, target = TARGET, log = console.log, warn = console.warn } = {}) {
  const ctx = cleanupContext(payer);
  if (!ctx.payer || !/^0x[0-9a-f]{40}$/.test(ctx.payer)) return { ok: false, problems: ["no EVM payer: every write of the sequence is bound to the signed EIP-3009 payer, so nothing was bought"] };
  const call = async (name, c, arg) => {
    const rule = CLEANUP_STEPS[name];
    const row = rule ? bySlug.get(rule.slug) : null;
    if (!row) return { ok: false, why: "its route is not in the catalog" };
    const req = rule.request(c, arg);
    if (!req) return { ok: false, why: "nothing to send (an earlier answer was not read)" };
    const isGet = row.method === "GET";
    if (!rule.requestClean(req, c) || (isGet ? req.body !== undefined : req.query !== undefined && Object.keys(req.query).length > 0)) {
      return { ok: false, why: "refused before signing: the request is outside the step's rule" };
    }
    if (!budget.fits(row.priceUsd)) return { ok: false, why: "not bought: over the spend cap" };
    budget.forRoute(row.priceUsd);
    budget.refused = null;
    const url = `${target}${row.path}${isGet && Object.keys(req.query || {}).length ? "?" + new URLSearchParams(req.query).toString() : ""}`;
    const init = isGet ? { method: "GET", headers: { ...headers } } : { method: row.method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(req.body) };
    let res;
    try { res = await buy(payFetch, url, init, {}); } catch (e) {
      return { ok: false, why: budget.refused ? "refused by the spend cap or the step's list price" : String(e?.message || e).slice(0, 160) };
    }
    if (res.status !== 200) return { ok: false, why: `HTTP ${res.status}` };
    let answer = null;
    try { answer = await res.res?.json(); } catch { answer = null; }
    if (!rule.answerClean(answer, c, req)) return { ok: false, why: "the answer did not confirm the step's rule" };
    rule.learn?.(answer, c);
    return { ok: true, answer, tx: receiptTxOf(res.res) };
  };
  const problems = await seq.run(call, ctx);
  budget.forRoute(null);
  return { ok: problems.length === 0, problems };
}

/** Decide whether a `missing` pass actually left work undone.
 *
 *  Coinbase's harvester is asynchronous: it lists a route only after it
 *  observes the settlement, which routinely takes far longer than the 60s we
 *  wait. A 74-route pass on 2026-07-24 reported all 74 "still missing" here and
 *  every one of them listed within ~2.5h, unattended. Exiting non-zero in that
 *  case put a red X on a run where every single buy succeeded, which is exactly
 *  the kind of lying check that teaches people to ignore red.
 *
 *  So the verdict keys off work that is still OURS: a buy that failed, or a
 *  route we never paid for (spend cap, price cap, batch stride). If every route
 *  still unlisted is one we just watched settle, the pass did its job and the
 *  remainder is ingestion lag on their side.
 *
 *  Pure, so scripts/test-bazaar-verdict.js can pin it without paying anyone. */
export function missingModeVerdict({ failCount, okCount, stillMissingPaths, boughtPaths }) {
  const bought = boughtPaths instanceof Set ? boughtPaths : new Set(boughtPaths || []);
  const missing = stillMissingPaths || [];
  if (missing.length === 0) return { exitCode: 0, message: "All routes are listed on the Bazaar." };
  const unpaid = missing.filter((p) => !bought.has(p));
  if (failCount === 0 && unpaid.length === 0) {
    return {
      exitCode: 0,
      message:
        `All ${okCount} route(s) settled successfully; the ${missing.length} not yet listed are waiting on Coinbase's ` +
        `harvester, which is asynchronous and outside our control. Treating as success — re-count in a few hours to confirm ingestion.`,
    };
  }
  // A route left unpaid by our OWN caps is the caps working, not a failure.
  // This exited 1 whenever anything was left over, and something is always left
  // over - the spend cap, the price cap and the batch stride all exist to leave
  // routes for a later pass. Measured 2026-08-31: 4 of the last 7 red "Deploy to
  // Railway" runs were this job reporting "5 ok, 0 failed" and then exiting 1,
  // which trains everyone to ignore the deploy failure mail - and that mail is
  // how a REAL failure gets noticed.
  //
  // A failed BUY still fails the job; leftovers only report.
  if (failCount === 0) {
    return {
      exitCode: 0,
      message:
        `${okCount} route(s) settled successfully. ${unpaid.length} route(s) were left for a later pass by our own ` +
        `spend cap, price cap or batch stride - the caps doing their job, not a failure. The keep-alive sweeps ` +
        `whatever is still unlisted on its own schedule.`,
    };
  }
  return {
    exitCode: 1,
    message: `${failCount} buy(s) FAILED (plus ${unpaid.length} route(s) left unpaid by the caps, which is expected).`,
  };
}

/** Whether a buy loop sends the same paid call again after buyOnce's answer:
 *  a 402 that refused the payment uncharged and asks for a new one
 *  (wantsFreshPayment, scripts/lib/fresh-payment.js: never one that names a
 *  charge, a debt, a transfer or a receipt, or that cannot be read) or a 5xx
 *  from the route (an upstream flap), inside the three attempts, and never a failure that
 *  came through a job or that buyOnce explained in a note: the job already
 *  paid for the route, and a second try would open a second paid job for it.
 *  Both buy loops (the sweep and the paid refresh) decide through this one
 *  function; scripts/test-bazaar-verdict.js pins it. */
export function retryable(res, attempt) {
  return (wantsFreshPayment(res.status, res.text, receiptOfResponse(res.res)) || res.status >= 502) && attempt < 2 && !res.job && !res.note;
}

/** One paid call, as the sweep needs it: the route's own answer, or, for a
 *  slow route that refuses a synchronous paid call (400 respond_async_required,
 *  before any payment), the same call again with Prefer: respond-async and
 *  its job followed to the end. The job settles the payment only on its final
 *  200, so a succeeded job is a settlement like any other. Returns the final
 *  status and the body text when it was read. Pure over the fetches it is
 *  given, so scripts/test-bazaar-verdict.js can run it without paying.
 *  Measured 2026-11-03: the keep-alive's one stale route, decide-execute,
 *  answered 400 respond_async_required and the pass failed; the route would
 *  have aged out of the Bazaar after 30 days without a settlement. */
export async function buyOnce(payFetch, url, init, { plainFetch = fetch, target = TARGET, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, maxSeconds: routeMaxSeconds = null } = {}) {
  // A call sent with Prefer: respond-async up front (a route the catalog marks
  // slow) is one paid call: its 202 job is followed, and any other answer is
  // returned as is, never sent again bare.
  // A 402's body is read here, once: what it names decides a second payment.
  const answered = async (res) => (res.status === 402 ? { status: 402, res, text: await res.text().catch(() => "") } : { status: res.status, res });
  const upFront = Object.entries(init.headers || {}).some(([k, v]) => /^prefer$/i.test(k) && String(v).trim().toLowerCase() === RESPOND_ASYNC);
  let r2;
  let maxSeconds = Math.max(30, Number(routeMaxSeconds) || 180);
  if (upFront) {
    r2 = await payFetch(url, init);
    if (r2.status !== 202) return answered(r2);
  } else {
    const res = await payFetch(url, init);
    if (res.status !== 400) return answered(res);
    const text = await res.text().catch(() => "");
    let refusal = null;
    try { refusal = JSON.parse(text); } catch { refusal = null; }
    if (refusal?.error !== "respond_async_required") return { status: 400, text };
    maxSeconds = Math.max(30, Number(refusal.maxSeconds) || 180);
    r2 = await payFetch(url, { ...init, headers: { ...(init.headers || {}), Prefer: RESPOND_ASYNC } });
    if (r2.status !== 202) return { status: r2.status, text: await r2.text().catch(() => ""), note: "the async call did not answer 202" };
  }
  const job = await r2.json().catch(() => ({}));
  const statusUrl = job.statusUrl || r2.headers.get("location");
  if (!statusUrl) return { status: 502, text: "", note: "the 202 named no job" };
  const deadline = now() + (maxSeconds + 60) * 1000;
  let wait = Math.max(1, Number(r2.headers.get("retry-after")) || Number(job.pollIntervalSeconds) || 3);
  while (now() < deadline) {
    await sleep(wait * 1000);
    const g = await plainFetch(statusUrl.startsWith("http") ? statusUrl : `${target}${statusUrl}`);
    const d = await g.json().catch(() => ({}));
    if (d.state === "succeeded") return { status: Number(d.result?.httpStatus) || 200, text: "", job: d };
    // A failed job carries its answer as `error` (status and body), not `result`.
    if (d.state === "failed") return { status: Number(d.error?.httpStatus ?? d.result?.httpStatus) || 500, text: JSON.stringify(d.error?.body ?? d.message ?? d.stage ?? "").slice(0, 200), job: d, note: "the job failed" };
    wait = Math.max(1, Number(g.headers.get("retry-after")) || Number(d.pollIntervalSeconds) || wait);
  }
  return { status: 504, text: "", note: `the job did not finish within ${maxSeconds + 60} s` };
}

// The ceiling one signature may pay (REFRESH_MAX_ACCEPT_USD overrides): the
// per-tool list ceiling plus room for a per-chain settlement premium, never
// above the run's spend ceiling. The library's own spend control is off, so
// this cap is what bounds each signature (scripts/lib/buyer-guard.js).
function acceptCapUsd() {
  const fallback = Number.isFinite(MAX_PRICE_USD) && MAX_PRICE_USD > 0 ? Math.min(MAX_PRICE_USD + 0.05, MAX_SPEND_USD) : MAX_SPEND_USD;
  return capFromEnv("REFRESH_MAX_ACCEPT_USD", fallback, { script: "refresh-bazaar" });
}

/** The running total of what one pass has SIGNED, in micro-USD, against its
 *  cap. `signCapUsd(base)` is the most the next signature may authorize: the
 *  per-signature ceiling, the current route's planned list price, and what is
 *  left under the cap, whichever is least (0 refuses). `record` is called with
 *  every signature the guard let through, before it is sent. Exported for
 *  scripts/test-keepalive-plan.js. */
export function signedSpendBudget(capUsd) {
  const capMicros = usdMicros(capUsd);
  let signedMicros = 0, routeMicros = null, signatures = 0;
  return {
    refused: null,
    get signedMicros() { return signedMicros; },
    get signatures() { return signatures; },
    fits(priceUsd) { return capMicros > 0 && signedMicros + usdMicros(priceUsd) <= capMicros; },
    forRoute(priceUsd) { routeMicros = priceUsd == null ? null : usdMicros(priceUsd); },
    signCapUsd(baseUsd) {
      let m = Math.min(usdMicros(baseUsd), Math.max(0, capMicros - signedMicros));
      if (routeMicros !== null) m = Math.min(m, routeMicros);
      return m / 1e6;
    },
    record(micros) { signedMicros += micros; signatures++; },
  };
}

/** The micro-USD a payload just signed authorizes: the EVM authorization's
 *  value, else the selected accept's amount (a Solana payload carries no
 *  plaintext value; the guard priced the accept before signing). Unreadable
 *  counts as the whole accept cap, never as zero. */
function signedMicrosOf({ paymentRequired, selectedRequirements, paymentPayload }, fallbackMicros) {
  const net = selectedRequirements?.network;
  const raw = String(net || "").startsWith("eip155:") ? signedEvmValueOf(paymentPayload) : signedAtomicOf(paymentRequired?.x402Version, selectedRequirements);
  const dec = knownAsset(net, selectedRequirements?.asset)?.decimals;
  if (raw === null || typeof raw === "string" && !/^\d+$/.test(raw) || !Number.isInteger(dec)) return fallbackMicros;
  const atomic = BigInt(raw);
  const scale = 10n ** BigInt(Math.abs(dec - 6));
  const micros = dec >= 6 ? (atomic + scale - 1n) / scale : atomic * scale;
  return Number(micros);
}

/** The accept the buy signs among those the guard let through: an exact one
 *  when offered, else the first (an upto-only route). */
export function preferExactAccept(_version, accepts) {
  const list = Array.isArray(accepts) ? accepts : [];
  return list.find((a) => a?.scheme === "exact") || list[0];
}

// One pay-capable fetch for whichever chain PAY_NETWORK selects. With a
// `budget` (signedSpendBudget), every signature is capped by it and counted.
async function buildPayFetch(budget = null) {
  const { wrapFetchWithPayment } = await import("@x402/fetch");
  const client = await buildPayClient(budget);
  const f = wrapFetchWithPayment(fetch, client);
  // The EVM payer (lowercase), which the cleanup sequences' answers must name.
  f.payer = client.payerAddress || null;
  return f;
}

// x402 upto moves the buyer's USDC through the canonical Permit2 contract, so
// the paying wallet's Permit2 allowance on the token must cover the accept's
// amount. Before an upto signature the allowance is read (a view call,
// nothing sent):
//   - it covers the amount: the Permit2 authorization is signed alone;
//   - it is short and the 402 declares eip2612GasSponsoring on Base: the
//     package's sponsored-permit path signs it (mcp/x402-schemes.js
//     uptoClientOf: an EIP-2612 permit with Permit2 as its only spender,
//     submitted by the facilitator, which pays the gas), beside the Permit2
//     authorization for the accept's amount, the figure every cap holds;
//   - it is short with no such declaration: the buy is aborted unsigned and
//     its route fails with the reason;
//   - it could not be read (the RPC failed): the Permit2 authorization is
//     signed alone, as the package does, so an approved wallet still pays and
//     an unapproved one is refused by the seller, uncharged. Aborting here
//     turned an RPC failure into a failed buy for a wallet that was approved.
//     The line logged names the error's class or HTTP status, never its text
//     (an RPC library's text quotes the URL, which may hold a key).
// This script never sends the raw approve() transaction itself.
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const PERMIT2_MISSING = "Permit2 allowance missing for upto buys";
export const PERMIT2_NO_SPONSORING = `${PERMIT2_MISSING}: the 402 declares no ${EIP2612_GAS_SPONSORING_KEY} on Base, so a one-time approval is needed`;
const BASE_NETWORK = "eip155:8453";
const NONCES_ABI = [{ type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] }];
// The Base reads go to BASE_RPC_URL when set, else PublicNode's Base endpoint
// (src/rpc-terms.js: terms that permit this use). Never viem's chain default:
// that public endpoint is rate limited, and from the shared CI runners it
// answered the allowance read with a body that is not JSON on every pass of
// run 49297735752 ("could not be read (SyntaxError)"), so the guard never
// knew the burner's allowance.
export const BASE_READ_RPC_DEFAULT = PUBLICNODE_RPCS.base;
async function baseReadClient() {
  const { createPublicClient, http, getAddress } = await import("viem");
  const { base } = await import("viem/chains");
  const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || BASE_READ_RPC_DEFAULT, { timeout: 15_000 }) });
  return { client, addr: (a) => getAddress(String(a).toLowerCase()) };
}
export async function readPermit2AllowanceOnBase({ token, owner, spender = PERMIT2_ADDRESS }) {
  const { erc20Abi } = await import("viem");
  const { client, addr } = await baseReadClient();
  return client.readContract({ address: addr(token), abi: erc20Abi, functionName: "allowance", args: [addr(owner), addr(spender)] });
}
/** The token's EIP-2612 nonce for `owner` on Base (a view call). */
export async function readPermitNonceOnBase({ token, owner }) {
  const { client, addr } = await baseReadClient();
  return client.readContract({ address: addr(token), abi: NONCES_ABI, functionName: "nonces", args: [addr(owner)] });
}
/** True when the 402 offers to sponsor a Permit2 approval for this accept
 *  the way uptoClientOf answers it: eip2612GasSponsoring declared, the
 *  accept on Base, with the token's EIP-712 name and version. */
export function sponsoredPermitOffered(paymentRequired, r) {
  return Boolean(onlyPermitSponsoring(paymentRequired?.extensions) && r?.network === BASE_NETWORK && r?.extra?.name && r?.extra?.version);
}
/** The class of a read error, never its text: an HTTP status, or the error's name. */
export function readErrorClass(e) {
  // viem wraps the transport's error (HttpRequestError, with its status) in
  // a contract error: the status is read down the cause chain.
  for (let c = e, i = 0; c && i < 6; c = c.cause, i++) {
    const status = Number(c?.status);
    if (Number.isInteger(status) && status > 0) return `HTTP ${status}`;
  }
  return /^[A-Za-z]{1,40}$/.test(String(e?.name || "")) ? e.name : "read error";
}
export function guardPermit2Allowance(client, { owner, readAllowance = readPermit2AllowanceOnBase, log = console.error }) {
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: r }) => {
    if (r?.scheme !== "upto") return undefined;
    const need = String(r.amount ?? "");
    if (!/^\d+$/.test(need)) return { abort: true, reason: "upto accept with no readable amount; nothing signed" };
    let have;
    try { have = BigInt(await readAllowance({ token: r.asset, owner, spender: PERMIT2_ADDRESS, network: r.network })); }
    catch (e) {
      log(`  the Permit2 allowance could not be read (${readErrorClass(e)}); signing the Permit2 authorization alone, no permit`);
      return undefined;
    }
    if (have >= BigInt(need)) return undefined;
    if (sponsoredPermitOffered(paymentRequired, r)) return undefined;
    return { abort: true, reason: PERMIT2_NO_SPONSORING };
  });
  return client;
}

/** The signer the upto scheme signs with: the account's own signatures, and
 *  token reads answered by the same injectable readers the guard uses (Base
 *  only), so the allowance uptoClientOf reads is the one the guard read. */
export function uptoSignerOf(account, { readAllowance = readPermit2AllowanceOnBase, readNonce = readPermitNonceOnBase } = {}) {
  return {
    address: account.address,
    signTypedData: (msg) => account.signTypedData(msg),
    readContract: async ({ address, functionName, args }) => {
      if (functionName === "allowance") return readAllowance({ token: address, owner: args[0], spender: args[1], network: BASE_NETWORK });
      if (functionName === "nonces") return readNonce({ token: address, owner: args[0] });
      throw new Error(`refresh-bazaar reads no ${String(functionName).slice(0, 40)}`);
    },
  };
}

// The capped x402 client behind it (MODE=mcp signs with it directly).
export async function buildPayClient(budget = null, { key = null, readAllowance = readPermit2AllowanceOnBase, readNonce = readPermitNonceOnBase } = {}) {
  assertOwnPaidTarget(TARGET, "refresh-bazaar");
  const { x402Client } = await import("@x402/core/client");
  // Exact first: a route that offers exact beside upto (a metered route lists
  // upto first) is paid exact as before; a route that offers only upto
  // (room-types-batch, which settles what its run spent) is paid upto.
  const client = disableVendorSpendControls(new x402Client(preferExactAccept));
  const baseUsd = acceptCapUsd();
  const maxUsd = budget ? () => budget.signCapUsd(baseUsd) : baseUsd;
  // Only a refusal by amount marks the attempt (the guard also logs the
  // accepts on chains this pass does not pay on, which is no refusal). Under a
  // budget the guard's cap is what is left of it, so the line carries no
  // amount: only that the accept was over the cap.
  const log = (m) => {
    const s = String(m);
    if (budget && /over the cap|no positive cap/.test(s)) {
      budget.refused = s;
      return console.error(s.replace(/: (?:\d+ base units over the cap|no positive cap)[\s\S]*$/, ": over the cap"));
    }
    console.error(s);
  };
  const countSigned = () => {
    if (!budget) return;
    client.onAfterPaymentCreation(async (ctx) => { budget.record(signedMicrosOf(ctx, usdMicros(baseUsd))); });
  };
  if (PAY_NETWORK === "solana") {
    const raw = (process.env.SOLANA_BURNER_KEY || "").trim();
    if (!raw) {
      console.error("refresh-bazaar: PAY_NETWORK=solana requires SOLANA_BURNER_KEY (base58 64-byte secret or JSON byte array)");
      process.exit(2);
    }
    const kit = await import("@solana/kit");
    const bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : new Uint8Array(kit.getBase58Encoder().encode(raw));
    const signer = await kit.createKeyPairSignerFromBytes(bytes);
    const { registerExactSvmScheme } = await import("@x402/svm/exact/client");
    registerExactSvmScheme(client, { signer });
    guardCappedSigning(client, { maxUsd, networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], log });
    countSigned();
    console.log(`Paying via Solana from ${signer.address} …`);
  } else {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
    const { UptoEvmScheme } = await import("@x402/evm/upto/client");
    const account = privateKeyToAccount(key || loadKey());
    client.payerAddress = account.address.toLowerCase();
    registerExactEvmScheme(client, { signer: account });
    // x402 upto on Base (a Permit2 signature): its signed maximum is held by
    // the same guard as an exact signature, to the route's planned list price
    // and what is left of the pass's cap, and the budget counts that maximum.
    // Registered under the same network key as exact ("eip155:*"): a key of
    // its own (eip155:8453) would be read first and hide exact on Base. The
    // guard holds both schemes to Base. The scheme client is the package's
    // (uptoClientOf): it answers a declared eip2612GasSponsoring with a
    // permit only when the allowance it reads is short, never the raw
    // approve() transaction.
    client.register("eip155:*", uptoClientOf(UptoEvmScheme, uptoSignerOf(account, { readAllowance, readNonce }), { rpcUrl: null }));
    guardCappedSigning(client, { maxUsd, networks: ["eip155:8453"], schemes: ["exact", "upto"], log });
    guardPermit2Allowance(client, { owner: account.address, readAllowance });
    countSigned();
    console.log(`Paying via Base from ${account.address} …`);
  }
  return client;
}

/** MODE=mcp: buy the named MCP tool listings through the connector's x402
 *  transport, once each. Returns the exit code. Every dependency is
 *  injectable so scripts/test-mcp-listing-tools.js runs it against a local
 *  server. */
export async function runMcpMode({
  env = process.env, target = TARGET, log = console.log, err = console.error,
  fetchJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(30_000) }); if (!r.ok) throw new Error(`${new URL(url).pathname} HTTP ${r.status}`); return r.json(); },
  connect = connectMcp, payClient = buildPayClient,
} = {}) {
  const dryRun = env.DRY_RUN === "1" || env.DRY_RUN === "true";
  const origin = String(env.LISTING_ORIGIN || target).replace(/\/+$/, "");
  // A listing is named by its catalog slug or its dotted tool name; anything
  // else stays as typed and is refused below with the rest of the list.
  const asked = String(env.SLUGS || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => mcpListingSlugOf(x) || x);
  if (!asked.length) {
    err(`refresh-bazaar: MODE=mcp needs an explicit SLUGS list (the MCP tool listings are: ${Object.entries(MCP_LISTING_TOOLS).map(([slug, tool]) => `${slug} or ${tool}`).join(", ")}). Nothing is bought without one.`);
    return 2;
  }
  if ((env.PAY_NETWORK || "base").toLowerCase() !== "base") {
    err("refresh-bazaar: MODE=mcp pays on Base only.");
    return 2;
  }
  let pricing, spec;
  try {
    [pricing, spec] = await Promise.all([fetchJson(`${target}/api/pricing`), fetchJson(`${target}/openapi.json`)]);
  } catch (e) {
    err(`refresh-bazaar: could not read the catalog (${String(e?.message || e).slice(0, 120)}). Nothing bought.`);
    return 2;
  }
  const sel = selectMcpListings(pricing, asked);
  if (sel.refused.length) {
    for (const r of sel.refused) err(`  refused ${JSON.stringify(r.slug)}: ${r.why}`);
    err(`  a listing is named by its catalog slug or its tool name: ${Object.entries(MCP_LISTING_TOOLS).map(([slug, tool]) => `${slug} (${tool})`).join(", ")}`);
    err(`refresh-bazaar: ${sel.refused.length} of the ${sel.asked.length} slugs asked cannot be bought as an MCP tool listing. Refusing the whole run; nothing bought.`);
    return 2;
  }
  const routes = sel.routes;
  const cap = env.MAX_SPEND_USD === undefined || env.MAX_SPEND_USD === "" ? MAX_SPEND_USD : env.MAX_SPEND_USD;
  const verdict = spendCapVerdict(routes, cap);
  if (!verdict.ok) {
    err(`The ${routes.length} listings' list prices together are over the MAX_SPEND_USD cap (${verdict.reason}). Refusing to run; nothing bought.`);
    return 2;
  }
  const examples = examplesFromSpec(spec);
  const argsOf = (r) => examples.get(`${r.method} ${r.path}`) || {};
  // The receiving address every offer is held to: the server's published one
  // (its service manifest), read before a key is loaded. No address, no buy.
  const readPayTo = async () => {
    let payTo = null;
    try { payTo = publishedPayTo(await fetchJson(`${target}/.well-known/x402`)); } catch { payTo = null; }
    if (!payTo) err("refresh-bazaar: the server's published receiving address could not be read (/.well-known/x402). Nothing signed, nothing bought.");
    return payTo;
  };
  log(`MCP tool listings to buy through ${target}/mcp (x402 MCP transport, Base, one buy each): ${routes.length}`);
  // A dry run names each price and the total (the catalog's own list prices);
  // a paying run's log carries tool names and counts only.
  for (const r of routes) log(`  ${r.toolName} (${r.slug})${dryRun ? ` ${usdText(r.micros)}` : ""}`);
  if (dryRun) {
    log(`Total: ${routes.length} listing${routes.length === 1 ? "" : "s"}, ${usdText(passMicros(routes))}`);
    log("DRY_RUN=1: nothing signed, nothing sent.");
    if (!(env.CHECK_OFFER === "1" || env.CHECK_OFFER === "true")) return 0;
    let bad = 0;
    const payTo = await readPayTo();
    if (!payTo) return 2;
    const mcp = await connect(target, { headers: heartbeatHeaders });
    try {
      for (const r of routes) {
        let why = null;
        try {
          const a = await askMcpOffer(mcp.callTool, r.toolName, argsOf(r));
          const problems = a.offer ? mcpOfferProblems(a.offer, { toolName: r.toolName, origin, micros: r.micros, payTo }) : [a.why];
          if (problems.length) why = problems.join("; ");
        } catch (e) { why = `the offer could not be read (${String(e?.message || e).slice(0, 120)})`; }
        if (why) bad++;
        log(`  offer ${r.toolName}: ${why ? `NOT the MCP listing offer: ${why}` : "the MCP listing offer, at the list price"}`);
      }
    } finally { await mcp.close(); }
    return bad ? 1 : 0;
  }
  log("The listings' list prices together are within the MAX_SPEND_USD cap.");
  // The pass can sign the listings' list prices together and no more: each
  // signature is held to its listing's price, and the total to their sum.
  const payTo = await readPayTo();
  if (!payTo) return 2;
  const budget = signedSpendBudget(Math.min(usdMicros(cap), passMicros(routes)) / 1e6);
  const client = await payClient(budget);
  const mcp = await connect(target, { headers: heartbeatHeaders });
  let okCount = 0, failed = [], finished = false;
  try {
    ({ okCount, failed } = await buyMcpListings({ routes, budget, callTool: mcp.callTool, signPayment: (offer) => client.createPaymentPayload(offer), argsOf, origin, payTo, log, err }));
    finished = true;
  } finally {
    await mcp.close();
    // What this run bought and what it did not, as catalog slugs, for the
    // workflow's issue step (it closes only when the failed ones are bought).
    // A loop that did not finish counts every listing as not bought.
    if (env.GITHUB_OUTPUT) {
      const slugOf = new Map(routes.map((r) => [r.toolName, r.slug]));
      const failedSlugs = finished ? failed.map((t) => slugOf.get(t)) : routes.map((r) => r.slug);
      try { appendFileSync(env.GITHUB_OUTPUT, `bought=${routes.map((r) => r.slug).filter((x) => !failedSlugs.includes(x)).join(",")}\nfailed=${failedSlugs.join(",")}\n`); } catch { /* the exit code still says it */ }
    }
  }
  log(`\nMCP listing pass complete: ${okCount} ok, ${failed.length} failed, ${budget.signatures} signature(s).`);
  if (failed.length) err(`Failed buys (${failed.length}): ${failed.join(", ")}`);
  return failed.length ? 1 : 0;
}

/** The buy loop of MODE=mcp: each listing once, under two holds on what may
 *  be signed. The run total: `budget` is capped at the listings' list prices
 *  together, a listing that no longer fits under it is not asked for, and no
 *  signature may authorize more than what is left of it. The per-listing
 *  hold: while a listing is bought, a signature may authorize its list price
 *  and no more (budget.forRoute), whatever the offer asks. Returns
 *  { okCount, failed }. Exported for scripts/test-mcp-listing-tools.js. */
export async function buyMcpListings({ routes, budget, callTool, signPayment, argsOf = () => ({}), origin, payTo, buy = buyMcpListing, log = console.log, err = console.error }) {
  const failed = [];
  let okCount = 0;
  try {
    for (const r of routes) {
      if (!budget.fits(r.micros / 1e6)) { failed.push(r.toolName); err(`  CAP ${r.toolName} not bought: what the run has signed plus this listing is over its cap.`); continue; }
      budget.forRoute(r.micros / 1e6);
      const out = await buy({ callTool, signPayment, route: r, args: argsOf(r), origin, payTo });
      if (out.ok) { okCount++; log(`  OK ${r.toolName}`); }
      else { failed.push(r.toolName); err(`  FAIL ${r.toolName}: ${out.why}`); }
    }
  } finally {
    // Nothing is signable once the loop ends: a zero hold, not a lifted one.
    budget.forRoute(0);
  }
  return { okCount, failed };
}

function loadKey() {
  const pk = (process.env.BURNER_KEY || "").trim() || (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8").trim() : "");
  if (!pk) {
    console.error("refresh-bazaar: no BURNER_KEY / KEY_FILE — set one to run paid refresh");
    process.exit(2);
  }
  return pk;
}

async function main() {
  if (!batchCountFits(BATCH_COUNT, BATCH_MATRIX_SIZE)) {
    console.error(`BATCH_COUNT ${BATCH_COUNT} is above the ${BATCH_MATRIX_SIZE} matrix jobs: routes in the missing batches would not be bought. Use ${BATCH_MATRIX_SIZE} or fewer.`);
    process.exit(2);
  }
  if (MODE === "mcp") {
    process.exit(await runMcpMode());
  }
  if (REQUIRE_SLUGS && !(SLUGS_FILTER && [...SLUGS_FILTER].some(Boolean))) {
    console.error("refresh-bazaar: REQUIRE_SLUGS is set and SLUGS is empty; refusing to sweep every route.");
    process.exit(2);
  }
  if (MODE === "missing") {
    process.exit(await runMissingMode());
  }
  if (MODE === "sweep") {
    process.exit(await runMissingMode({ sweep: true }));
  }
  if (MODE === "slugs") {
    process.exit(await runMissingMode({ explicit: true }));
  }
  if (MODE !== "stale") {
    console.error(`Unknown MODE="${MODE}". Use "stale", "missing", "sweep", "slugs", or "mcp".`);
    process.exit(2);
  }
  const stale = await loadStaleRoutes();
  if (!stale.length) {
    console.log(`No stale Agent402 Bazaar listings — all serviceNames already "${EXPECT_NAME}". Nothing to do.`);
    process.exit(0);
  }
  console.log(`Will refresh ${stale.length} routes:`);
  stale.forEach((s) => console.log(`  ${s.path} (currently "${s.serviceName}")`));

  if (DRY_RUN) {
    console.log("DRY_RUN=1 — skipping paid requests.");
    process.exit(0);
  }

  const { privateKeyToAccount } = await import("viem/accounts");
  const { x402Client } = await import("@x402/core/client");
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
  const { wrapFetchWithPayment } = await import("@x402/fetch");

  assertOwnPaidTarget(TARGET, "refresh-bazaar");
  const account = privateKeyToAccount(loadKey());
  const client = disableVendorSpendControls(new x402Client());
  registerExactEvmScheme(client, { signer: account });
  guardCappedSigning(client, { maxUsd: acceptCapUsd(), networks: ["eip155:8453"] });
  const payFetch = wrapFetchWithPayment(fetch, client);

  console.log(`Paying from ${account.address} …`);
  const results = { ok: 0, fail: 0, skipped: 0, errors: [] };
  for (const route of stale) {
    const meta = await loadExample(route.slug);
    if (!meta) {
      console.warn(`  SKIP ${route.path} — no example in /api/find for slug "${route.slug}"`);
      results.skipped++;
      continue;
    }
    const method = meta.method;
    const isGet = method === "GET";
    const url = isGet
      ? `${TARGET}${meta.path}?${new URLSearchParams(meta.example).toString()}`
      : `${TARGET}${meta.path}`;
    let lastStatus = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await buyOnce(payFetch, url, {
          method,
          headers: { ...heartbeatHeaders(), ...(isGet ? {} : { "Content-Type": "application/json" }) },
          body: isGet ? undefined : JSON.stringify(meta.example),
        });
        lastStatus = res.status;
        if (res.status === 200) {
          console.log(`  OK   ${method} ${meta.path} (${meta.price})${res.job ? " as a job" : ""}`);
          results.ok++;
          break;
        }
        if (retryable(res, attempt)) {
          console.warn(`  RETRY ${method} ${meta.path} → HTTP ${res.status} (attempt ${attempt + 1}/3, waiting 5s)`);
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        const body = res.text ?? (await res.res?.text().catch(() => "")) ?? "";
        console.warn(`  FAIL ${method} ${meta.path} → HTTP ${res.status} ${res.note ? res.note + " " : ""}${body.slice(0, 120)}`);
        results.fail++;
        results.errors.push(`${meta.path}: HTTP ${res.status}`);
        break;
      } catch (e) {
        if (attempt < 2) {
          console.warn(`  RETRY ${method} ${meta.path} → ${(e.message || "").slice(0, 80)} (attempt ${attempt + 1}/3, waiting 5s)`);
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        const msg = (e && e.message ? e.message : String(e)).slice(0, 160);
        console.warn(`  FAIL ${method} ${meta.path} → ${msg}`);
        results.fail++;
        results.errors.push(`${meta.path}: ${msg}`);
        break;
      }
    }
  }
  console.log(`\nPaid refresh complete: ${results.ok} ok, ${results.fail} failed, ${results.skipped} skipped`);

  // Bazaar harvester is not instant; give it a moment, then re-verify.
  console.log("Waiting 30s for the Bazaar harvester to catch up …");
  await new Promise((r) => setTimeout(r, 30000));
  const after = await loadStaleRoutes();
  if (!after.length) {
    console.log(`All Agent402 listings now show serviceName="${EXPECT_NAME}". Done.`);
    process.exit(0);
  }
  console.log(`Still stale: ${after.length} routes. They may catch up over the next few minutes; re-run to verify.`);
  after.forEach((s) => console.log(`  ${s.path} (still "${s.serviceName}")`));
  process.exit(1);
}

// Same main-guard convention as deploy-quiet-gate.js / sync-count.js, so
// scripts/test-bazaar-verdict.js can import missingModeVerdict without the
// script running (and paying for) anything.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error("refresh-bazaar: unhandled error", e);
    process.exit(1);
  });
}
