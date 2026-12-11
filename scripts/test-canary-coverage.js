// Coverage lock for The 500's new tools (v2.0.0 overhaul) — offline, no server.
//
// scripts/test-all.js sweeps every catalog entry it finds in /openapi.json, so a
// tool is only ever silently untested if (a) it lost its discovery example (the
// sweep would call it with an empty body) or (b) its route sits in a skip set
// (BRAVE_ROUTES) that excludes it from the run entirely. This test pins both
// for the 30 tools built in the overhaul (plus evm-rpc from the same era):
//
//   1. each slug still exists in its kit export with a discovery example, so
//      the answers-own-example assertion is real;
//   2. no new-tool route is in test-all.js's BRAVE_ROUTES skip set, except the
//      single documented exception below;
//   3. the paid-canary legs stay honest: every leg is well-shaped, the
//      finance legs exist, and their display priceUsd matches the kit's
//      advertised price (guards the stale-price drift found in the audit).
//
// Run: node scripts/test-canary-coverage.js  (pure imports + source parsing)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CONTRACT_TOOLS } from "../src/tools/contract-kit.js";
const { costsOrStandIn } = await import("./lib/stand-in-costs.js");
const COSTS = costsOrStandIn("test-canary-coverage");
import { CRYPTO_TOOLS } from "../src/tools/crypto-kit.js";
import { FINANCE_TOOLS } from "../src/tools/finance-kit.js";
import { STT_TOOLS } from "../src/tools/stt-kit.js";
import { ENRICH_TOOLS } from "../src/tools/enrich-kit.js";
import { SEARCH_TOOLS } from "../src/tools/search.js";
import { X_DATA_TOOLS } from "../src/tools/x-data-kit.js";
import { WEB_TOOLS } from "../src/tools/web-kit.js";
import { IMAGE_TOOLS } from "../src/tools/image-kit.js";
import { KIT2 } from "../src/tools/kit2.js";
import { DATA_TOOLS } from "../src/tools/data-kit.js";
import { CHAIN_TOOLS } from "../src/tools/chain-kit.js";
import { TOOLS as CANARY_LEGS } from "./paid-canary.js";
import { STOCK_SLUGS } from "../src/tools/stock-provider.js";
import { STOCK_CORE_PACK_SLUGS } from "../src/skills.js";
import { KALSHI_SLUGS } from "../src/kalshi-switch.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The 30 tools of The 500 phase 2 (t1 contract ×7, t2 market feeds ×6,
// t3 enrich ×5, t4 web/content ×4, t5 media/format ×5, t6 locale/time ×3),
// plus evm-rpc (demand batch, same launch window). slug → hosting kit export.
const NEW_TOOLS = [
  ...["contract-source", "contract-abi", "solidity-scan", "calldata-decode", "selector-lookup", "tx-simulate", "address-label"].map((s) => [s, CONTRACT_TOOLS, "contract-kit"]),
  ...["stablecoin-peg"].map((s) => [s, CRYPTO_TOOLS, "crypto-kit"]),
  ...["lei-lookup", "wikidata-entity", "github-repo", "favicon-grab"].map((s) => [s, ENRICH_TOOLS, "enrich-kit"]),
  ...["search-videos"].map((s) => [s, SEARCH_TOOLS, "search-kit"]),
  ...["archive-snapshot", "feed-parse", "unshorten-url"].map((s) => [s, WEB_TOOLS, "web-kit"]),
  ...["image-exif", "image-dominant-color", "image-crop"].map((s) => [s, IMAGE_TOOLS, "image-kit"]),
  ...["srt-convert", "json-schema-infer", "ics-parse"].map((s) => [s, KIT2, "kit2"]),
  ...["public-holidays", "country-info"].map((s) => [s, DATA_TOOLS, "data-kit"]),
  ...["evm-rpc"].map((s) => [s, CHAIN_TOOLS, "chain-kit"]),
];

// The ONE documented sweep exception: search-videos sits in BRAVE_ROUTES
// (skipped unless BRAVE_LIVE_TEST=1 — a Brave-subscription budget decision).
// Its input validation runs on every CI pass via scripts/test-search-kit.js;
// the live answers-own-example path is opt-in there too. Any OTHER new tool
// landing in a skip set fails this test.
const DOCUMENTED_SKIPS = new Set(["/api/search-videos"]);

// --- parse test-all.js's skip/lenient sets from source (strip // comments
// first: NETWORK's inline comments contain quoted words that are not routes).
const testAllSrc = readFileSync(join(ROOT, "scripts", "test-all.js"), "utf8").replace(/\/\/[^\n]*/g, "");
function extractSet(name) {
  const m = testAllSrc.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
  if (!m) return null;
  return new Set([...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
}
const BRAVE_ROUTES = extractSet("BRAVE_ROUTES");
const NETWORK = extractSet("NETWORK");
ok(BRAVE_ROUTES && BRAVE_ROUTES.size > 0, "parsed BRAVE_ROUTES skip set out of test-all.js");
ok(NETWORK && NETWORK.size > 50, "parsed NETWORK lenient set out of test-all.js");

// --- 1 + 2: every new tool is defined, example-backed, and actually swept ---
for (const [slug, kitTools, kitName] of NEW_TOOLS) {
  const t = kitTools.find((x) => x.slug === slug);
  ok(!!t, `${slug} is defined in ${kitName}`);
  if (!t) continue;
  ok(!!(t.discovery && (t.discovery.input || t.discovery.example)), `${slug} has a discovery example (answers-own-example is real)`);
  const path = (t.route || "").split(" ").pop();
  ok(path.startsWith("/"), `${slug} route parses to a path (${t.route})`);
  const skipped = BRAVE_ROUTES?.has(path);
  if (DOCUMENTED_SKIPS.has(path)) {
    ok(skipped, `${slug} documented exception still matches reality (in BRAVE_ROUTES; validation covered by test-search-kit.js)`);
    console.warn(`      NOTE: ${slug} is NOT swept by test-all.js in default CI (BRAVE_LIVE_TEST!=1) — known, documented skip`);
  } else {
    ok(!skipped, `${slug} is swept by test-all.js (not in a skip set) [${NETWORK?.has(path) ? "lenient/NETWORK" : "strict"}]`);
  }
}

// --- 3: paid-canary legs stay honest ---
const advertised = (kitTools, slug) => {
  const t = kitTools.find((x) => x.slug === slug);
  return t ? Number(String(t.price).replace(/[^0-9.]/g, "")) : NaN;
};
for (const leg of CANARY_LEGS) {
  const okShape = typeof leg.kit === "string" && typeof leg.path === "string" && leg.path.startsWith("/")
    && ["GET", "POST"].includes(leg.method) && typeof leg.priceUsd === "number" && typeof leg.check === "function";
  if (!okShape) { fail++; console.error(`FAIL - malformed canary leg: ${JSON.stringify({ kit: leg.kit, path: leg.path })}`); }
}
pass++; console.log(`ok - all ${CANARY_LEGS.length} canary legs are well-shaped (kit/path/method/priceUsd/check)`);

const legFor = (route) => CANARY_LEGS.find((l) => l.path === route || l.path.startsWith(`${route}?`));
const xt = legFor("/api/x-tweet");
ok(!!xt && xt.method === "POST" && xt.body?.id === "20", "canary has an x-tweet leg (POST, post 20) - the X bearer + prepaid balance are proven daily on prod, not by the first buyer");
if (xt) ok(Number.isInteger(xt.weekday) && xt.weekday >= 0 && xt.weekday <= 6, "x-tweet leg is weekly (weekday 0-6): it draws the prepaid X balance the announce posts share");
// The leg's check must accept the answer the tool documents (no author is
// read, so no username): a check that wants a field the tool does not return
// fails every paid canary run.
if (xt) {
  const doc = X_DATA_TOOLS.find((t) => t.slug === "x-tweet")?.discovery?.output?.example;
  ok(xt.check(doc) === true, `x-tweet leg check accepts the kit's documented answer (${xt.check(doc)})`);
}
if (xt) ok(xt.priceUsd === advertised(X_DATA_TOOLS, "x-tweet"), `x-tweet leg priceUsd (${xt?.priceUsd}) matches the kit's advertised price ($${advertised(X_DATA_TOOLS, "x-tweet")})`);
const sq = legFor("/api/stock-quote");
ok(!!sq && sq.whenListed === true, "canary has a stock-quote leg, bought only while prod lists the route (listed only with an active stock provider)");
// Every leg on a route listed only with an active stock provider (a stock
// tool, or a pack whose stock step is its answer) buys only while listed: a
// production with no provider answers those routes 503, and an unlisted leg
// would fail every canary run.
{
  // The Kalshi tools follow the same rule (KALSHI_TOOLS, src/kalshi-switch.js).
  const stockOnly = new Set([...[...STOCK_SLUGS].map((s) => `/api/${s}`), ...[...STOCK_CORE_PACK_SLUGS].map((s) => `/api/skill/${s}`), ...[...KALSHI_SLUGS].map((s) => `/api/${s}`)]);
  const unguarded = CANARY_LEGS.filter((l) => stockOnly.has(String(l.path).split("?")[0]) && l.whenListed !== true).map((l) => l.path);
  ok(STOCK_CORE_PACK_SLUGS.size > 0 && unguarded.length === 0, `every canary leg on a stock-only route is whenListed (${unguarded.join(", ") || "none unguarded"})`);
}
if (sq) ok(sq.priceUsd === advertised(FINANCE_TOOLS, "stock-quote"), `stock-quote leg priceUsd (${sq?.priceUsd}) matches the kit's advertised price ($${advertised(FINANCE_TOOLS, "stock-quote")}) — no stale display price`);
const tr = CANARY_LEGS.find((l) => l.kit === "transcribe");
const STT_EXAMPLE_URL = STT_TOOLS.find((t) => t.slug === "transcribe")?.discovery?.input?.url;
const trExample = STT_EXAMPLE_URL;
ok(!!tr && tr.priceUsd === advertised(STT_TOOLS, "transcribe") && tr.body?.url === trExample, `transcribe leg exists at the kit's advertised price and buys the tool's own documented example, a spoken clip (got ${tr ? `$${tr.priceUsd} ${tr.body?.url}` : "no leg"})`);

// The Ox Alpha preview route is retired (410, src/retired-tools.js): the canary
// buys nothing there.
ok(!legFor("/v1/ox/chat/completions"), "no canary leg on the retired preview chat route");

// The render leg is the only one that exercises the secretless browser/media
// worker (F02/F04/F06) on the paid path — lock it so it can't silently drop.
// Its advertised price ($0.02) lives in src/server.js's catalog (not a *_TOOLS
// export this test imports), so the price is pinned as a literal here.
const rn = legFor("/api/render");
ok(!!rn, "canary has a render leg (exercises the secretless browser/media worker)");
if (rn) {
  ok(rn.method === "POST" && !!rn.body?.url, "render leg POSTs a { url } body to /api/render");
  ok(rn.priceUsd === 0.02, `render leg priceUsd (${rn?.priceUsd}) matches the advertised $0.02`);
  ok(rn.check({ rendered: true, title: "Example Domain", markdown: "# Example Domain\nThis domain is for use in illustrative examples." }) === true, "render leg check accepts the documented happy-path shape");
  ok(typeof rn.check({ rendered: false }) === "string", "render leg check rejects a non-rendered response");
  ok(typeof rn.check({ rendered: true, title: "Something Else", markdown: "x" }) === "string", "render leg check rejects an unexpected page (title mismatch)");
}

// The seller-dossier leg is the prod-side "non-empty for a real origin"
// assertion a board-backed tool needs (demand-radar sold an empty radar for
// six weeks because a keyless boot excused the empty shape). Its check must
// refuse the honest-unindexed shape and a hollow indexed one.
const sd = legFor("/api/seller-dossier");
ok(!!sd, "canary has a seller-dossier leg (proves the assembled answer on prod, where the index is warm)");
if (sd) {
  ok(sd.method === "POST" && typeof sd.body?.origin === "string" && sd.body.origin.includes("."), "seller-dossier leg POSTs a real { origin }");
  ok(sd.priceUsd === 0.05, `seller-dossier leg priceUsd (${sd?.priceUsd}) matches the advertised $0.05`);
  ok(sd.check({ listed: true, catalog: { paidToolCount: 3 }, flags: [], settlementEvidence: { base: { callsSettled: 12 }, bazaar: { observed: false } } }) === true, "seller-dossier check accepts an indexed dossier with evidence");
  ok(typeof sd.check({ listed: false, reason: "not in our index", flags: ["x"] }) === "string", "seller-dossier check refuses the unindexed shape (a cold index on prod would be a real defect)");
  ok(typeof sd.check({ listed: true, catalog: { paidToolCount: 0 }, flags: [], settlementEvidence: { base: { callsSettled: 1 } } }) === "string", "seller-dossier check refuses an indexed dossier with no priced catalog");
  ok(typeof sd.check({ listed: true, catalog: { paidToolCount: 3 }, flags: [], settlementEvidence: { base: { observed: false }, bazaar: { observed: false } } }) === "string", "seller-dossier check refuses a dossier with no observed settlement source");
}

// The metered leg proves the per-request exact quote end to end. Its priceUsd
// must equal what the kit quotes for ITS OWN body: the leg's display price is
// then the same number the 402 will carry, and a change to the quote
// arithmetic or the floor fails here instead of drifting silently.
{
  const { meteredQuoteUsd, TIERS } = await import("../src/tools/llm-gateway-kit.js");
  const leg = CANARY_LEGS.find((l) => l.kit === "llm-metered");
  ok(!!leg && leg.path === "/v1/metered/chat/completions", "canary has an llm-metered leg on the metered tier");
  if (leg) {
    const q = meteredQuoteUsd(leg.body);
    ok(!q.invalid && q.usd === leg.priceUsd, "llm-metered leg priceUsd equals the kit's quote for its own body");
    COSTS.rate("the metered leg quotes above the floor", () => ok(leg.priceUsd > TIERS["v1-chat-metered"].price, "the leg's body quotes ABOVE the floor, so a quote collapsing to the floor is visible as a price change"));
  }
  const { meteredMessagesQuoteUsd } = await import("../src/tools/llm-messages-kit.js");
  const mleg = CANARY_LEGS.find((l) => l.kit === "llm-metered-messages");
  ok(!!mleg && mleg.path === "/v1/metered/messages", "canary has an llm-metered-messages leg on the metered Messages route");
  if (mleg) {
    const q = meteredMessagesQuoteUsd(mleg.body);
    COSTS.rate("the metered Messages leg quotes above the floor", () => ok(!q.invalid && q.usd === mleg.priceUsd && mleg.priceUsd > TIERS["v1-chat-metered"].price, "llm-metered-messages leg priceUsd equals the Messages quote for its body and sits above the floor"));
  }
  const { meteredResponsesQuoteUsd } = await import("../src/tools/llm-responses-kit.js");
  const rleg = CANARY_LEGS.find((l) => l.kit === "llm-metered-responses");
  ok(!!rleg && rleg.path === "/v1/metered/responses", "canary has an llm-metered-responses leg on the metered Responses route");
  if (rleg) {
    const q = meteredResponsesQuoteUsd(rleg.body);
    COSTS.rate("the metered Responses leg quotes above the floor", () => ok(!q.invalid && q.usd === rleg.priceUsd && rleg.priceUsd > TIERS["v1-chat-metered"].price, "llm-metered-responses leg priceUsd equals the Responses quote for its body and sits above the floor"));
  }
}

// The MPP dual-stack legs prove the native Payment wire (WWW-Authenticate /
// Authorization: Payment via mppx), not the x402 PAYMENT-SIGNATURE path every
// other leg already covers. They used to console.warn and exit 0, so a dead
// shim or missing MPP_SECRET_KEY could sit green forever — same class as the
// Stellar rail before railFail(). Lock both the presence of the native buy
// AND that failures go through railFail().
{
  const canarySrc = readFileSync(join(ROOT, "scripts", "paid-canary.js"), "utf8");
  ok(/import\(["']mppx\/client["']\)/.test(canarySrc) && /import\(["']mppx["']\)/.test(canarySrc),
    "paid-canary imports mppx for a stock MPP client buy");
  ok(/WWW-Authenticate/.test(canarySrc) && /Authorization:\s*credential|Authorization:\s*celoCred/.test(canarySrc),
    "MPP legs drive the native WWW-Authenticate → Authorization: Payment wire");
  ok(/Payment-Receipt|payment-receipt/.test(canarySrc),
    "MPP legs assert the settled Payment-Receipt header");
  // The Algorand leg is QUOTA-AWARE (2026-09-22). The facilitator meters
  // sponsored sub-cent settlements per payTo per month; when the month's
  // allowance is spent the $0.001 leg fails every day until the reset and
  // says nothing true about the rail. It reads the live quota, proves the
  // rail at $0.01 when exhausted, says so, and still pages when that fails.
  ok(/sponsorship\/status\?wallet=\$\{payTo\}/.test(canarySrc), "the Algorand leg reads the facilitator's live sub-cent quota for our payTo");
  ok(/const exhausted = subcentWithdrawn \|\| \(!!quota && !quotaNotThisMonth && Number\(quota\.usedMonth\) >= Number\(quota\.quota\) && Number\(quota\.suBalance \|\| 0\) <= 0\)/.test(canarySrc), "...and treats the month as exhausted when used >= quota with no purchased SUs, or when the server itself has withdrawn Algorand from sub-cent routes");
  // The status row carries no month field: a row last written in an EARLIER
  // UTC month is last month's count, and taken at its word on the 1st it
  // routes the leg around a reset that never gets a sub-cent settle to happen
  // on; a row whose updatedTs is not a readable time cannot name its month
  // either. The leg applies the server's own rule (one definition), and says
  // so loudly when a pause outlives the reset instead of "resets on the 1st".
  ok(/import \{ isSponsorshipRowEvidence, sponsorshipRowMonth, sponsorshipRowUpdatedAt \} from "\.\.\/src\/avm-sponsorship\.js"/.test(canarySrc) && /const quotaNotThisMonth = !!quota && !isSponsorshipRowEvidence\(quota\)/.test(canarySrc),
    "a status row from an earlier UTC month, or with an unreadable updatedTs, is not read as this month's exhaustion (the server's own rule, imported)");
  ok(/const pauseOutlivedReset = exhausted && \(dayOfMonth === 2 \|\| dayOfMonth === 3 \|\| \(subcentWithdrawn && quotaMonth === "earlier-month"\)\)/.test(canarySrc) && /if \(pauseOutlivedReset\) console\.warn\(`\\nWARN  algorand leg: the sub-cent pause is \$\{resetNote\}/.test(canarySrc),
    "a pause still up on the 2nd or 3rd of the month (or held while the facilitator's row is last month's) is WARNed");
  ok(/noteRail\("algorand", true, exhausted \? `settled at \$0\.01; sub-cent sponsored quota exhausted this month \(\$\{quotaText\}\), \$\{resetNote\}`/.test(canarySrc),
    "...and the /status detail carries the same words instead of 'resets on the 1st'");
  // While the allowance is spent the server withdraws Algorand from sub-cent
  // 402s (src/avm-sponsorship.js), so the payTo must come from a one-cent route
  // or the leg reads nothing, takes the $0.001 path and pages on a rail that
  // is fine.
  ok(/const centAccept = await avmAccept\("\/api\/solidity-scan"\)/.test(canarySrc) && /const subcentAccept = centAccept \? await avmAccept\("\/api\/hash"\) : null/.test(canarySrc),
    "the Algorand payTo is read from the one-cent route, and the sub-cent route's offer beside it");
  // ...but a sub-cent 402 without Algorand counts as the server's own
  // exhausted verdict ONLY when GET /api/rails says the server withdrew it.
  // Anything else is the rail dropping out of the sub-cent offer, and pages.
  ok(/import \{ subcentAcceptVerdict \} from "\.\/avm-canary-classify\.js"/.test(canarySrc)
    && /rails = await \(await synthFetch\(`\$\{TARGET\}\/api\/rails`/.test(canarySrc)
    && /const offerVerdict = subcentAcceptVerdict\(\{ centAccept, subcentAccept, rails \}\)/.test(canarySrc)
    && /subcentWithdrawn = offerVerdict === "withdrawn"/.test(canarySrc)
    && /if \(offerVerdict === "missing"\) subcentMissing = /.test(canarySrc)
    && /if \(subcentMissing\) \{ railFail\("algorand", subcentMissing\); return; \}/.test(canarySrc),
    "a missing sub-cent Algorand accept is excused only when /api/rails reports the pause; otherwise railFail");
  {
    const { subcentAcceptVerdict } = await import("./avm-canary-classify.js");
    const acc = { network: "algorand:x", payTo: "P" };
    const paused = { restrictions: [{ network: "algorand", status: "paused" }] };
    ok(subcentAcceptVerdict({ centAccept: acc, subcentAccept: acc, rails: null }) === "offered", "sub-cent route offers Algorand: offered");
    ok(subcentAcceptVerdict({ centAccept: acc, subcentAccept: null, rails: paused }) === "withdrawn", "missing on the sub-cent route with /api/rails reporting the pause: withdrawn (excused)");
    ok(subcentAcceptVerdict({ centAccept: acc, subcentAccept: null, rails: { restrictions: [] } }) === "missing", "missing with /api/rails reporting NO pause: a rail failure");
    ok(subcentAcceptVerdict({ centAccept: acc, subcentAccept: null, rails: null }) === "missing", "missing with /api/rails unreadable: a rail failure, never excused");
    ok(subcentAcceptVerdict({ centAccept: acc, subcentAccept: null, rails: { restrictions: [{ network: "algorand", status: "open" }] } }) === "missing", "missing with a non-paused Algorand row: a rail failure");
    ok(subcentAcceptVerdict({ centAccept: null, subcentAccept: null, rails: paused }) === "no-rail", "no Algorand on the one-cent route either: nothing to compare");
  }
  ok(/exhausted\s*\?\s*\{ path: "\/api\/solidity-scan", usd: "0\.01"/.test(canarySrc), "when exhausted it proves the rail at $0.01 on the one pure-CPU tool at that price");
  ok(/: \{ path: "\/api\/hash", usd: "0\.001"/.test(canarySrc), "...and otherwise keeps the $0.001 sub-cent buy, which is the path real buyers take");
  ok(/sub-cent sponsored quota exhausted this month/.test(canarySrc), "the exhaustion is SAID, in the log and on the /status detail - re-routing must never hide it");
  ok(/railFail\(\s*["']algorand["']/.test(canarySrc), "a refusal of whichever buy it made still pages through railFail");
  ok(/railFail\(\s*["']mpp["']/.test(canarySrc),
    "Base MPP failures go through railFail (not WARN-only) so a dead shim fails the run");
  ok(/railFail\(\s*["']mpp-celo["']/.test(canarySrc),
    "Celo MPP failures go through railFail so a dropped challenge network fails the run");
  // Mutation lock: a WARN-only MPP block must not count as covered.
  const mppBlock = canarySrc.slice(canarySrc.indexOf("MPP dual-stack"), canarySrc.indexOf("Pinned EVM legs"));
  ok(mppBlock.length > 500, "located the MPP dual-stack block for scoped assertions");
  ok(!/console\.warn\(`\\nWARN  mpp/.test(mppBlock),
    "MPP block has no WARN-only failure paths left (those hid the Stellar-class green)");

  // Tempo is MPP's OWN native method, architecturally distinct from mpp/
  // mpp-celo above: it settles via Tempo's own relay, never @x402/express,
  // so it's the ONLY proof this repo has that the real relay wire format
  // works (the offline test suite proves our own logic against injected
  // stubs, by design). Same rigor as the evm-translated legs: real
  // railFail (not WARN-only), assert the receipt, assert it's a genuinely
  // separate try/catch so a Tempo failure can never be misattributed to
  // the "mpp" rail key.
  ok(/tempo:\s*mppTempo/.test(canarySrc),
    "paid-canary destructures mppx/client's tempo method for the native Tempo relay buy");
  ok(/railFail\(\s*["']mpp-tempo["']/.test(canarySrc),
    "Tempo failures go through railFail (not WARN-only) so a dead relay integration fails the run");
  ok(/mpp-tempo[\s\S]{0,400}Payment-Receipt/i.test(canarySrc),
    "the Tempo leg asserts the settled Payment-Receipt header, same as every other MPP leg");
  const tempoBlock = canarySrc.slice(canarySrc.indexOf("Tempo — MPP's OWN native method"), canarySrc.indexOf("Pinned EVM legs"));
  ok(tempoBlock.length > 500, "located the Tempo leg block for scoped assertions");
  ok(!/railFail\(\s*["']mpp["']/.test(tempoBlock),
    "the Tempo leg's own catch block never attributes a failure to the mpp key (own try/catch, own rail identity)");

  // Metered-upto: the settle-ACTUAL path. A leg that pays exact by accident
  // still gets a 200, so the pin is on the three things that distinguish it:
  // the outgoing credential's scheme, X-Metered-Usd under the quote, railFail.
  ok(/railFail\(\s*["']metered-upto["']/.test(canarySrc),
    "metered-upto failures go through railFail so a broken upto path fails the run");
  ok(/UptoEvmScheme/.test(canarySrc) && /sentScheme !== "upto"/.test(canarySrc),
    "the metered-upto leg registers the upto scheme AND asserts the credential it sent was upto");
  ok(/x-metered-usd/.test(canarySrc) && /metered >= quotedUsd/.test(canarySrc),
    "the metered-upto leg asserts X-Metered-Usd is strictly under the quote");
}

// --- the canary must actually RUN on the days it claims to ------------------
//
// A daily proof that buying works proves nothing if it silently skips a day,
// and the gap is invisible: a missing run looks exactly like a quiet day on the
// revenue page. Measured deliveries of the single 13:17 cron arrived at 15:27
// and 15:21 (two hours late), one arrived at 14:39 and was CANCELLED, and one
// never arrived at all - which is how 2026-08-02 ended up with no canary rows
// on any chain and read as "sei is missing".
{
  const wf = readFileSync(new URL("../.github/workflows/paid-canary.yml", import.meta.url), "utf8");
  const crons = [...wf.matchAll(/^\s*-\s*cron:\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  ok(crons.length >= 2,
    `more than one scheduled attempt, so a missed or cancelled delivery cannot cost a day (${crons.length}: ${crons.join(", ")})`);

  // The redundancy must be free, and the guard must be at JOB level. A
  // step-level condition would have to be repeated on every step, and the one
  // that got forgotten would spend ~$1.50 of real USDC anyway.
  ok(/\n\s{2}gate:/.test(wf), "a gate JOB decides whether this attempt spends anything");
  const canaryIf = wf.split("\n").find((l) => l.includes("if:") && l.includes("needs.gate.outputs.skip")) || "";
  ok(/needs:\s*gate/.test(wf) && canaryIf !== "",
    "the buying job is gated at JOB level, not per step");

  // Fail toward RUNNING, asserted STRUCTURALLY rather than by polarity.
  //
  // The previous version checked only that the comparison reads `!= 'true'`
  // rather than `== 'false'`. That says nothing about a gate that FAILED: a
  // job-level `if` with no status check function still carries the implicit
  // success() on `needs`, so a failed gate SKIPS the canary. The assertion
  // passed for weeks against exactly that code, claiming a property it had no
  // way to see. What actually makes the claim true is a status function
  // overriding the implicit check.
  ok(/!=\s*'true'/.test(canaryIf) && !/==\s*'false'/.test(canaryIf),
    "the gate's skip is opt-IN: an empty or missing output leaves the canary running");
  ok(/!\s*cancelled\(\)|always\(\)/.test(canaryIf),
    `a FAILED gate cannot silently disable the canary - the if carries a status function (got: ${canaryIf.trim()})`);

  // The gate must ask PRODUCTION when a canary last BOUGHT, never GitHub when
  // this workflow last concluded green. A run whose gate skips the buy also
  // concludes green, so keying on run history makes every skip refresh the
  // window the next gate reads, and the gate ratchets itself permanently shut.
  // Measured: shipped 2026-08-02, and not one scheduled run bought afterwards.
  const gateJob = wf.slice(wf.indexOf("\n  gate:"), wf.indexOf("\n  canary:"));
  ok(/\/api\/status/.test(gateJob) && !/gh run list/.test(gateJob),
    "the gate keys on a real settlement observation, not on this workflow's own run history");
  const jqReads = gateJob.split("\n").filter((l) => l.includes("jq -r"));
  ok(jqReads.length > 0 && jqReads.every((l) => /\|\|\s*echo\s+none/.test(l)),
    `every jq read in the gate falls back instead of failing the step (jq exits non-zero on a non-JSON body) (${jqReads.length} read${jqReads.length === 1 ? "" : "s"})`);

  // A rail row never observed (a switched /status row whose leg has not
  // recorded yet, a leg that skips) must not make every attempt buy: the
  // gate's stale-rail read leaves it out, and a rail observed and not
  // operational still buys. Run against the gate's own jq expression.
  {
    const line = gateJob.split("\n").find((l) => l.includes("STALE_RAILS=$(")) || "";
    const expr = (/jq -r '([^']+)'/.exec(line) || [])[1];
    ok(!!expr && /never observed/.test(expr), "the gate's stale-rail read leaves never-observed rails out");
    const { spawnSync } = await import("node:child_process");
    const jq = spawnSync("jq", ["--version"], { encoding: "utf8" });
    if (jq.status === 0 && expr) {
      const run = (rails) => spawnSync("jq", ["-r", expr], { input: JSON.stringify({ railComponents: rails }), encoding: "utf8" }).stdout.trim();
      const never = { key: "rail_lightning", current: { state: "unknown", reason: "never observed" } };
      const stale = { key: "rail_celo", current: { state: "unknown", reason: "no recent observation" } };
      const behind = { key: "rail_celo", current: { state: "unknown", reason: "behind its peers" } };
      const down = { key: "rail_stellar", current: { state: "outage" } };
      const up = { key: "rail_base", current: { state: "operational" } };
      ok(run([never, up]) === "", "a never-observed rail alone does not make the attempt buy");
      ok(run([never, stale, up]) === "rail_celo" && run([behind, up]) === "rail_celo" && run([down, up]) === "rail_stellar",
        "control: a stale, behind-its-peers or failed rail still makes the attempt buy");
    } else ok(!process.env.CI, "jq is on the runner to drive the gate's expression (skipped only off CI)");
  }
  // Rail-driven buys are bounded, driven through the real /status snapshot
  // (src/status.js statusSnapshot) and the gate's own jq and case lines: a
  // switched row whose leg skipped (behind its peers, no recent observation)
  // never makes an attempt buy, a failing rail the last purchase already
  // measured buys once per window rather than on every attempt, and each row
  // that does make an attempt buy turns on the leg that measures it (Celo's
  // two rows turn the Celo legs on).
  {
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync: rf, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const S = await import("../src/status.js");
    const lines = gateJob.split("\n");
    const line = lines.find((l) => l.includes("STALE_RAILS=$(")) || "";
    const expr = (/jq -r '([^']+)'/.exec(line) || [])[1];
    const caseLine = (lines.find((l) => /case ",\$STALE_RAILS," in/.test(l)) || "").trim();
    const switchedKeys = S.SWITCHED_RAIL_COMPONENTS.map((c) => c.key);
    const named = [...new Set([...(String(expr).matchAll(/"(rail_[a-z0-9-]+)"/g))].map((m) => m[1]))];
    ok(named.length === switchedKeys.length && switchedKeys.every((k) => named.includes(k)), `the gate's switched-row list is the /status switched rows (${named.join(",")} vs ${switchedKeys.join(",")})`);
    const jq = spawnSync("jq", ["--version"], { encoding: "utf8" });
    const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
    if (jq.status === 0 && bash.status === 0 && expr && caseLine) {
      const now = Date.now(), H = 3_600_000;
      const gate = (extra, { settleH = 1 } = {}) => {
        const base = ["settlement", "rail_base", "rail_celo"].filter((c) => !extra.some((r) => r.component === c)).map((component) => ({ component, ts: now - settleH * H, ok: true }));
        const all = [...base, ...extra];
        const latest = new Map();
        for (const r of all) if (!latest.has(r.component) || latest.get(r.component).ts < r.ts) latest.set(r.component, r);
        const store = { probeRows: () => [], probeCounts: () => ({}), latestByComponent: () => [...latest.values()], latestBySource: () => [], earliestObservation: () => null, totalObservations: () => all.length, statusPersistent: () => true };
        const snap = S.statusSnapshot({ nowMs: now, store, cashcatOn: false, switchedOn: switchedKeys });
        const stale = spawnSync("jq", ["-r", expr], { input: JSON.stringify(snap), encoding: "utf8" }).stdout.trim();
        const dir = mkdtempSync(join(tmpdir(), "canary-gate-"));
        const out = join(dir, "out");
        spawnSync("bash", ["-c", `: > "$GITHUB_OUTPUT"; ${caseLine}`], { env: { PATH: process.env.PATH, STALE_RAILS: stale, GITHUB_OUTPUT: out }, encoding: "utf8" });
        return { stale, buys: stale !== "", celo: /celo_stale=true/.test(rf(out, "utf8")) };
      };
      const lnMeasured = gate([{ component: "rail_lightning", ts: now - 1 * H, ok: false, detail: "the canary wallet could not pay" }]);
      ok(!lnMeasured.buys, `a failed Lightning reading the latest purchase made does not make the next attempt buy (${lnMeasured.stale || "no rails"})`);
      const lnSkipping = gate([{ component: "rail_lightning", ts: now - 10 * H, ok: true }]);
      ok(!lnSkipping.buys, `a Lightning row behind its peers (its leg skipping) does not make an attempt buy (${lnSkipping.stale || "no rails"})`);
      const lnGone = gate([{ component: "rail_lightning", ts: now - 30 * H, ok: true }]);
      ok(!lnGone.buys, `a Lightning row with no recent observation does not make an attempt buy (${lnGone.stale || "no rails"})`);
      const mppCelo = gate([{ component: "rail_mpp-celo", ts: now - 6 * H, ok: false, detail: "did NOT settle" }]);
      ok(mppCelo.buys && mppCelo.stale === "rail_mpp-celo" && mppCelo.celo, `a failing MPP Celo row the last purchase did not measure buys with the Celo legs on (${mppCelo.stale}, celo ${mppCelo.celo})`);
      for (const key of ["rail_lightning", "rail_mpp", "rail_mpp-session"]) {
        const g = gate([{ component: key, ts: now - 6 * H, ok: false, detail: "failed" }]);
        ok(g.buys && g.stale === key && !g.celo, `a failing ${key} row the last purchase did not measure buys, and its leg runs on every attempt (Celo legs stay off)`);
      }
      const core = gate([{ component: "rail_stellar", ts: now - 6 * H, ok: false, detail: "failed" }]);
      ok(core.buys && core.stale === "rail_stellar" && !core.celo, `control: a failing core chain rail the last purchase did not measure buys (${core.stale})`);
      const coreMeasured = gate([{ component: "rail_stellar", ts: now - 1 * H, ok: false, detail: "failed" }]);
      ok(!coreMeasured.buys, `a failing core chain rail the latest purchase measured waits for the window (${coreMeasured.stale || "no rails"})`);
      const celoStale = gate([{ component: "rail_celo", ts: now - 30 * H, ok: true }]);
      ok(celoStale.buys && celoStale.celo, `control: a stale Celo rail buys with the Celo legs on (${celoStale.stale})`);
      const old = gate([{ component: "rail_lightning", ts: now - 20 * H, ok: false, detail: "failed" }], { settleH: 20 });
      ok(old.buys && old.stale === "rail_lightning", `past the 18h window a failing rail still names itself (${old.stale})`);
      // The whole gate step, run as the workflow runs it (curl stubbed to the
      // snapshot): a skipped attempt says why on the run page (the step
      // summary), with the purchase's age, so a day of skipped paid legs reads
      // as the intended cadence without opening the log; a buying attempt
      // writes no such line.
      {
        const { load } = await import("js-yaml");
        const run = load(wf).jobs?.gate?.steps?.[0]?.run || "";
        const step = (settleH, extra = []) => {
          const base = ["settlement", "rail_base", "rail_celo"].filter((c) => !extra.some((r) => r.component === c)).map((component) => ({ component, ts: now - settleH * H, ok: true }));
          const all = [...base, ...extra];
          const store = { probeRows: () => [], probeCounts: () => ({}), latestByComponent: () => all, latestBySource: () => [], earliestObservation: () => null, totalObservations: () => all.length, statusPersistent: () => true };
          const snap = S.statusSnapshot({ nowMs: now, store, cashcatOn: false, switchedOn: switchedKeys });
          const dir = mkdtempSync(join(tmpdir(), "canary-gate-step-"));
          writeFileSync(join(dir, "snap.json"), JSON.stringify(snap));
          writeFileSync(join(dir, "curl"), `#!/bin/sh\ncat "${join(dir, "snap.json")}"\n`, { mode: 0o755 });
          const r = spawnSync("bash", ["-e", "-c", run], { env: { PATH: `${dir}:${process.env.PATH}`, TARGET_URL: "https://stub.invalid", GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary") }, encoding: "utf8" });
          const read = (f) => { try { return rf(join(dir, f), "utf8"); } catch { return ""; } };
          return { code: r.status, log: r.stdout, out: read("out"), summary: read("summary") };
        };
        const skip = step(5);
        ok(skip.code === 0 && /skip=true/.test(skip.out) && /skipping this redundant attempt/.test(skip.log), `a purchase 5 h old skips the attempt (exit ${skip.code}: ${skip.log.trim().split("\n").pop()})`);
        ok(/^### Paid legs skipped: the intended cadence$/m.test(skip.summary) && /settled 5 h ago/.test(skip.summary) && /The first attempt past 18 h buys\./.test(skip.summary), `the skipped attempt's run page says why, with the purchase's age (${skip.summary.replace(/\n/g, " ").slice(0, 160)})`);
        const buy = step(20);
        ok(buy.code === 0 && !/skip=true/.test(buy.out) && buy.summary === "" && /will buy/.test(buy.log), `control: a purchase 20 h old buys and writes no skip summary (${buy.log.trim().split("\n").pop()})`);
      }
    } else ok(!process.env.CI, "jq and bash are on the runner to drive the gate (skipped only off CI)");
  }
  // The Lightning leg runs in a JOB of its own (lightning-leg), on a runner of
  // its own: the wallet SDK it loads is outside code, and a step can rewrite
  // the workspace, node_modules, $GITHUB_ENV or $GITHUB_PATH for every later
  // step of its job, so no step of that job may hold another secret and the
  // buy job never installs the SDK or holds the leg's seed. The heartbeat
  // tokens are made from POW_SECRET in a job that installs nothing
  // (lightning-tokens) and reach the leg sealed. Parsed, not pattern-read.
  {
    const { load } = await import("js-yaml");
    const jobs = load(wf).jobs || {};
    const L = jobs["lightning-leg"] || {}, T = jobs["lightning-tokens"] || {}, C = jobs.canary || {};
    const text = (v) => JSON.stringify(v ?? null);
    // Every secret a job's definition names: `value` when the job holds the
    // secret itself, `bool` when only `secrets.X != ''` (a boolean) reaches it.
    const secretRefs = (job) => {
      const t = text(job), out = { value: new Set(), bool: new Set() };
      for (const m of t.matchAll(/secrets\.([A-Za-z0-9_]+)(\s*!=\s*'')?/g)) out[m[2] ? "bool" : "value"].add(m[1]);
      return out;
    };
    const INSTALL = /\b(npm|npx|pnpm|yarn|bun|pip3?|corepack|curl|wget|gh)\b/;
    const installLines = (job) => (job.steps || []).flatMap((st) => String(st.run || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && INSTALL.test(l)));
    const actions = (job) => (job.steps || []).filter((st) => st.uses).map((st) => String(st.uses).split("@")[0]);
    const checkoutsClean = (job) => (job.steps || []).filter((st) => /^actions\/checkout@/.test(String(st.uses || ""))).every((st) => st.with?.["persist-credentials"] === false);
    const GATED = /^\$\{\{\s*!cancelled\(\)\s*&&\s*needs\.gate\.outputs\.skip\s*!=\s*'true'\s*\}\}$/;
    const needsOf = (job) => [].concat(job.needs || []);

    const lRefs = secretRefs(L);
    ok(Array.isArray(L.steps) && [...lRefs.value].join(",") === "LIGHTNING_CANARY_MNEMONIC" && [...lRefs.bool].join(",") === "BURNER_KEY",
      `the lightning-leg job holds the leg's seed and no other secret; BURNER_KEY reaches it as a boolean only (value: ${[...lRefs.value].join(",")}; boolean: ${[...lRefs.bool].join(",")})`);
    ok(!/github\.token|GH_TOKEN|GITHUB_TOKEN/.test(text(L)) && text(L.permissions) === text({ contents: "read" }) && checkoutsClean(L),
      "the lightning-leg job reads the repo only: no workflow token in scope, contents read, checkout keeps no credentials");
    const lInstalls = installLines(L);
    ok(lInstalls.length === 2 && lInstalls[0] === "npm ci --ignore-scripts --no-audit --no-fund" && lInstalls[1] === "(cd services/lightning-wallet && npm ci --ignore-scripts --no-audit --no-fund)"
      && actions(L).join(",") === "actions/checkout,actions/setup-node",
      `the lightning-leg job installs from the committed locks alone (the repo's, for the MPP wire, and the wallet service's, for the SDK), lifecycle scripts off, and runs no other action (${lInstalls.join(" | ")})`);
    const legStep = (L.steps || []).find((st) => /canary-lightning-child\.js/.test(String(st.run || ""))) || {};
    const legEnv = legStep.env || {};
    ok(Object.keys(legEnv).sort().join(",") === "CANARY_CONFIGURED,LIGHTNING_CANARY_MNEMONIC,LIGHTNING_CANARY_NETWORK,LIGHTNING_HEARTBEAT_SEALED,LIGHTNING_LEG_TARGET"
      && /^\$\{\{\s*secrets\.LIGHTNING_CANARY_MNEMONIC\s*\}\}$/.test(String(legEnv.LIGHTNING_CANARY_MNEMONIC || ""))
      && /^\$\{\{\s*needs\.lightning-tokens\.outputs\.sealed\s*\}\}$/.test(String(legEnv.LIGHTNING_HEARTBEAT_SEALED || "")),
      `the leg's step env holds the seed, the network, the target, the sealed tokens and a boolean (${Object.keys(legEnv).join(",")})`);
    ok(!/secrets\.|\$\{\{/.test(String(legStep.run || "")) && /\$RUNNER_TEMP\/lightning-leg-result\.txt/.test(String(legStep.run || "")) && /canary-lightning-result\.js unseal /.test(String(legStep.run || "")),
      "the leg's script names no secret and no expression, opens the sealed tokens and writes its result under the runner's temp directory");
    const handStep = (L.steps || []).find((st) => st.id === "result") || {};
    ok(/^\$\{\{\s*steps\.result\.outputs\.result\s*\}\}$/.test(String(L.outputs?.result || "")) && handStep.if === "always()" && /lightning-leg-result\.txt/.test(String(handStep.run || "")) && !handStep.env,
      "the lightning-leg job hands its result line to the buy job as a job output, whatever the leg's step did");

    const tRefs = secretRefs(T);
    ok(Array.isArray(T.steps) && installLines(T).length === 0 && actions(T).join(",") === "actions/checkout,actions/setup-node" && checkoutsClean(T)
      && (T.steps || []).filter((st) => st.run).every((st) => /^node scripts\/canary-lightning-result\.js seal "\$GITHUB_OUTPUT"$/.test(String(st.run).trim())),
      "the lightning-tokens job installs nothing and runs only the built-ins-only sealing script");
    ok([...tRefs.value].sort().join(",") === "LIGHTNING_CANARY_MNEMONIC,POW_SECRET" && tRefs.bool.size === 0 && text(T.permissions) === text({ contents: "read" }) && !/github\.token|GH_TOKEN/.test(text(T))
      && /^\$\{\{\s*steps\.seal\.outputs\.sealed\s*\}\}$/.test(String(T.outputs?.sealed || "")),
      `the lightning-tokens job holds POW_SECRET and the seal's key alone, and hands over only the sealed tokens (${[...tRefs.value].join(",")})`);

    // Nothing else holds the seed, installs the SDK or runs the leg.
    const others = Object.entries(jobs).filter(([id]) => id !== "lightning-leg" && id !== "lightning-tokens");
    ok(others.every(([, job]) => !/LIGHTNING_CANARY_MNEMONIC|lightning-wallet|canary-lightning-child|canary-lightning-leg|spark-sdk/.test(text(job))),
      `no other job holds the Lightning seed, installs the wallet SDK or runs the leg (${others.map(([id]) => id).join(",")})`);
    ok(Object.entries(jobs).every(([id, job]) => id === "lightning-tokens" || !/secrets\.POW_SECRET/.test(text(job)) || id === "canary"),
      "POW_SECRET is held by the tokens job and the buy job only");

    // The wiring: each new job runs exactly when the buy runs, and a failed or
    // skipped Lightning job never stops the buy.
    ok(needsOf(T).join(",") === "gate" && GATED.test(String(T.if || "")) && needsOf(L).sort().join(",") === "gate,lightning-tokens" && GATED.test(String(L.if || "")),
      "the tokens and Lightning jobs follow the gate exactly as the buy job does, and run when an earlier job failed");
    ok(needsOf(C).sort().join(",") === "gate,lightning-leg" && GATED.test(String(C.if || "")),
      `the buy job waits for the Lightning job and runs whatever it concluded (needs ${needsOf(C).join(",")}; if ${C.if})`);
    ok([T, L, C, jobs.gate].every((job) => Number.isFinite(job?.["timeout-minutes"]) && job["timeout-minutes"] > 0) && Number(legStep["timeout-minutes"]) > 0,
      "every job, and the leg's step, carries timeout-minutes");

    // The buy job: reads the handed-over line into the file the canary reads.
    const steps = C.steps || [];
    const resAt = steps.findIndex((st) => /^\$\{\{\s*needs\.lightning-leg\.outputs\.result\s*\}\}$/.test(String((st.env || {}).LIGHTNING_LEG_RESULT || "")));
    const buyAt = steps.findIndex((st) => st.id === "canary");
    const resStep = steps[resAt] || {}, buy = steps[buyAt] || {};
    ok(resAt >= 0 && resAt < buyAt && Object.keys(resStep.env || {}).join(",") === "LIGHTNING_LEG_RESULT" && /> "\$RUNNER_TEMP\/lightning-leg-result\.txt"/.test(String(resStep.run || "")) && !/\$\{\{/.test(String(resStep.run || "")),
      "a step of the buy job before the buy writes the Lightning job's result line to the runner's temp directory, through env, never an inline expression");
    const buyEnv = buy.env || {};
    ok(/^\$\{\{\s*runner\.temp\s*\}\}\/lightning-leg-result\.txt$/.test(String(buyEnv.LIGHTNING_LEG_RESULT_FILE || "")),
      "the buy step reads the leg's result from that file");
    const install = String((steps.find((st) => /^Install x402 client/.test(st.name || "")) || {}).run || "");
    ok(install && !/lightning-wallet/.test(install.replace(/^\s*#.*$/gm, "")), "the buy job's install never installs the Lightning wallet SDK");
    const jobEnv = C.env || {};
    ok(Object.values(jobEnv).every((v) => !/secrets\./.test(String(v)) && !/github\.token/.test(String(v))) && !("GH_TOKEN" in jobEnv),
      `the canary job's env (in every step's environment) holds no secret and no token (${Object.keys(jobEnv).join(",")})`);
    // The issues are filed by the page job, which installs nothing: the buy
    // job never holds the workflow token (scripts/test-ci-secretless-install.js).
    const P = jobs.page || {};
    const pageSteps = P.steps || [];
    const issuesAt = pageSteps.findIndex((st) => /^Alert on failure/.test(st.name || ""));
    ok(buyAt >= 0 && !steps.some((st) => "GH_TOKEN" in (st.env || {})) && needsOf(P).join(",") === "canary" && issuesAt >= 0 && /github\.token/.test(String((pageSteps[issuesAt].env || {}).GH_TOKEN || "")) && !pageSteps.some((st) => /npm |npx /.test(String(st.run || ""))) && P.permissions?.issues === "write", "GH_TOKEN is on the page job's step that files issues, after the buy job; the buy job holds no token");
  }

  // A human asking for a buy - usually right after a deploy - must never be
  // suppressed by the freshness window.
  ok(/if:\s*github\.event_name\s*==\s*'schedule'/.test(wf),
    "the freshness skip applies to SCHEDULED runs only; a manual dispatch always buys");

  // 2026-08-10: a rail-only fail (tools settled) must not paint /status as a
  // buying outage. Exit 5 → partial-rail → settlement ok=true + rail detail;
  // alert title is rail-scoped, not "Scheduled check needs review: paid-canary".
  ok(/CODE.*=.*"5".*partial-rail|result=partial-rail/.test(wf.replace(/\s+/g, " ")),
    "exit 5 maps to result=partial-rail (tools settled, rail leg failed)");
  ok(/partial-rail\)[\s\S]*?OK=true/.test(wf) && /rail fail:/.test(wf),
    "partial-rail records settlement ok=true with a rail-named detail (underfunded doctrine)");
  ok(/RTITLE="Scheduled check needs review: paid-canary-rail"/.test(wf),
    "partial-rail pages a rail-scoped issue title, not the buying-broken title alone");
  // The buying-broken detail must stay on the fail branch only — not on partial-rail.
  const partialBlock = wf.match(/partial-rail\)[\s\S]*?;;/);
  ok(partialBlock && !/could not complete a real USDC purchase/.test(partialBlock[0]),
    "partial-rail detail must not claim buying could not complete a USDC purchase");
}

// The supply-chain leg (and its consecutive-failure paging rule) left with the
// five retired explorer tools on 2026-09-22. Nothing may bring the leg or its
// status row back half-wired: a leg with no catalog route buys a 410 daily.
{
  const canarySrc2 = readFileSync(join(ROOT, "scripts", "paid-canary.js"), "utf8");
  ok(!/"supply-chain"|\/api\/address-profile/.test(canarySrc2), "the canary carries no supply-chain leg for the retired address-profile route");
  const statusSrc = readFileSync(join(ROOT, "src", "status.js"), "utf8");
  ok(!/rail_supply-chain/.test(statusSrc), "status.js carries no rail_supply-chain component for a leg that no longer runs");
}

// The daily Algorand leg signs the sweep's 1000-round window (2026-09-22): ten
// rounds left ~20 s at our own validity guard and the leg flapped on latency.
{
  const psrc = readFileSync(new URL("../scripts/paid-canary.js", import.meta.url), "utf8");
  const leg = psrc.slice(psrc.indexOf("ALGORAND_ALGOD_URL"), psrc.indexOf("ALGORAND_ALGOD_URL") + 1600);
  ok(/setDefaultValidityWindow\(1000\)/.test(leg), "the daily Algorand leg signs a 1000-round validity window");
  ok(/new ExactAvmScheme\(signer, \{ algorandClient \}\)/.test(leg), "...through the algokit client that carries it");
  ok(/res\.status === 422[\s\S]{0,400}railFail\("algorand"/.test(psrc), "a 422 from our own validity guard pages instead of warning");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
