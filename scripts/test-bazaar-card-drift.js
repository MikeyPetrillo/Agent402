#!/usr/bin/env node
// The presence check's card reading (scripts/lib/card-drift.js, read by
// scripts/bazaar-presence.js): a listed card whose accepts say what the route
// no longer offers is a stale card. Its classes (an amount that is no price, a
// retired or unoffered network, an asset under its minimum price, upto on a
// fixed-price route) against a healthy card that is never flagged; the buy
// that takes stale cards in the room the missing routes leave, under the same
// caps, most urgent first, the rest queued for a later check; the one issue on
// an amount card still stale two checks after its buy; the failed-buy retry;
// the CLI's outputs; the workflow's wiring. Offline: a stubbed feed and an
// injected fetch. Nothing here pays.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { offerFromPricing, cardFindings, staleCardRoutes, routeMaxUsd, AMOUNT_BOUND, HARD_CEILING_BASE_UNITS, CLASS_RANK } from "./lib/card-drift.js";
import { decide, run, logLines, catalogRows, markBuyFailed, CARD_ISSUE_TITLE, STALE_CARD_PAGE_AFTER, DEFAULT_MAX_ROUTES } from "./bazaar-presence.js";
import { RETIRED_RAILS } from "../src/rails.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const DOLLAR_FIGURE = /\$\s?\d/;

const HOST = "agent402.tools";
const TARGET = `https://${HOST}`;
const BASE = "eip155:8453", SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", XLM = "stellar:pubnet", RH = "eip155:4663", OP = "eip155:10", ARB = "eip155:42161";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CASHCAT = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const SENTINEL = ((1n << 256n) - 1n).toString();
const row = (slug, price, extra = {}) => ({ slug, path: `/api/${slug}`, method: "POST", price, ...extra });
// The live offer as /api/pricing states it: no Optimism (retired), upto on
// Base for the marked routes, CASHCAT beside USDG from a minimum price.
const PRICING = {
  payment: {
    networks: ["base", "solana", "arbitrum", "stellar", "robinhood"],
    acceptKinds: { base: ["exact", "upto", "exact:GatewayWalletBatched", "batch-settlement"], arbitrum: ["exact"], robinhood: ["exact"], solana: ["exact"], stellar: ["exact"] },
    otherAssetsByNetwork: { robinhood: [{ symbol: "CASHCAT", asset: CASHCAT, decimals: 18, network: RH, minPriceUsd: 0.01 }] },
  },
  endpoints: [
    row("fixed-a", "$0.002"),
    row("fixed-b", "$0.003"),
    row("fixed-c", "$0.004"),
    row("fixed-d", "$0.005"),
    row("fixed-e", "$0.006"),
    row("healthy", "$0.002"),
    row("quoted-up", "$0.001", { quoted: true, upto: true, fromInput: { q: 1 }, quoteRange: { minUsd: 0.001, maxUsd: 0.5 } }),
    row("chat", "$0.003", { pricedByModel: true, upto: true, path: "/v1/chat/completions" }),
    row("premium-chat", "$0.5", { pricedByModel: true, upto: true, path: "/v1/premium/chat/completions" }),
    row("report", "$0.85"),
    row("memory-write", "$0.001"),
    row("cashcat-ok", "$0.05"),
  ],
};
const OFFER = offerFromPricing(PRICING);
const exact = (network, amount, extra = {}) => ({ scheme: "exact", network, amount: String(amount), asset: USDC_BASE, payTo: "0xabc", ...extra });
const card = (slug, accepts, method = "POST", path = `/api/${slug}`) => ({ resource: `${TARGET}${path}`, accepts, extensions: { bazaar: { info: { input: { method } } } } });
const rowOf = (slug) => PRICING.endpoints.find((r) => r.slug === slug);
const healthyAccepts = (units) => [exact(BASE, units), exact(ARB, units), exact(SOL, units), exact(XLM, units * 10), exact(RH, units)];

// --- 1. the classes, against a healthy control --------------------------------
{
  ok(cardFindings(card("healthy", healthyAccepts(2000)), rowOf("healthy"), OFFER).length === 0, "control: a card that says only what the route offers (Stellar in 7 decimals) has no finding");
  const BNB = "eip155:56", usd1 = "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d";
  const withBnb = offerFromPricing({ ...PRICING, payment: { ...PRICING.payment, networks: [...PRICING.payment.networks, "bnb"] } });
  ok(cardFindings(card("healthy", [exact(BNB, "2000000000000000", { asset: usd1 })]), rowOf("healthy"), withBnb).length === 0, "control: $0.002 in BNB Chain's 18-decimal dollar token has no finding");
  ok(cardFindings(card("healthy", [exact(BNB, "2000000000000000000", { asset: usd1 })]), rowOf("healthy"), withBnb).some((f) => f.cls === "amount"), "$2 there on a $0.002 route is an amount finding");
  const s = cardFindings(card("fixed-a", [exact(BASE, 2000), exact(RH, SENTINEL, { asset: CASHCAT })]), rowOf("fixed-a"), OFFER);
  ok(s.some((f) => f.cls === "amount" && /hard ceiling/.test(f.why) && f.field === `accepts[${RH} exact].amount`), `the uint256 sentinel is an amount finding (${s.map((f) => f.why).join("; ")})`);
  ok(s.some((f) => f.cls === "asset" && /minimum price/.test(f.why)), "CASHCAT on a route under its minimum price is an asset finding");
  ok(cardFindings(card("cashcat-ok", [exact(RH, "30000000000000000000", { asset: CASHCAT })]), rowOf("cashcat-ok"), OFFER).length === 0, "control: CASHCAT above its minimum, at a large 18-decimal amount, is no finding (no dollar rate is assumed)");
  ok(BigInt(SENTINEL) > HARD_CEILING_BASE_UNITS && HARD_CEILING_BASE_UNITS >= 10n ** 24n, "the hard ceiling sits under the sentinel and far above any 18-decimal price");
  const op = cardFindings(card("fixed-b", [exact(BASE, 3000), exact(OP, 4000)]), rowOf("fixed-b"), OFFER);
  ok(RETIRED_RAILS.some((r) => r.caip2 === OP) && op.length === 1 && op[0].cls === "network" && /retired/.test(op[0].why), "an accept on a retired network (src/rails.js RETIRED_RAILS) is a network finding");
  const unoffered = cardFindings(card("fixed-b", [exact("eip155:137", 3000)]), rowOf("fixed-b"), OFFER);
  ok(unoffered.length === 1 && /not offered/.test(unoffered[0].why), "an accept on a network the catalog does not name is a network finding");
  const restricted = cardFindings(card("fixed-b", [exact(SOL, 3000)]), { ...rowOf("fixed-b"), networks: [BASE] }, OFFER);
  ok(restricted.length === 1 && /this route does not offer/.test(restricted[0].why), "an accept on a network a restricted route does not list is a network finding");
  const upto = cardFindings(card("fixed-c", [exact(BASE, 4000), { ...exact(BASE, 4000), scheme: "upto" }]), rowOf("fixed-c"), OFFER);
  ok(upto.length === 1 && upto[0].cls === "scheme" && /exact only/.test(upto[0].why), "upto on a fixed-price route is a scheme finding");
  ok(cardFindings(card("quoted-up", [exact(BASE, 1000), { ...exact(BASE, 1000), scheme: "upto" }]), rowOf("quoted-up"), OFFER).length === 0, "control: upto on a route the catalog marks is no finding");
  const noMarks = offerFromPricing({ ...PRICING, endpoints: PRICING.endpoints.map(({ upto: _u, ...r }) => r) });
  ok(cardFindings(card("fixed-c", [{ ...exact(BASE, 4000), scheme: "upto" }]), rowOf("fixed-c"), noMarks).length === 0, "control: a catalog that marks no route (an older server) judges upto by its network alone");
  ok(cardFindings(card("fixed-c", [{ ...exact(ARB, 4000), scheme: "upto" }]), rowOf("fixed-c"), noMarks).some((f) => /not offered on this network/.test(f.why)), "upto on a network that offers exact only is a scheme finding either way");
  // The amount bound: AMOUNT_BOUND times the most the route can ask on that network.
  const max = routeMaxUsd(rowOf("fixed-d"), OFFER) * AMOUNT_BOUND;
  ok(cardFindings(card("fixed-d", [exact(BASE, Math.round(max * 1e6) + 1)]), rowOf("fixed-d"), OFFER).some((f) => f.cls === "amount" && /bound/.test(f.why)), "an amount past the bound on the route's price is an amount finding");
  ok(cardFindings(card("fixed-d", [exact(BASE, Math.round(max * 1e6))]), rowOf("fixed-d"), OFFER).length === 0, "control: an amount at the bound is no finding");
  ok(cardFindings(card("quoted-up", [exact(BASE, 450000)]), rowOf("quoted-up"), OFFER).length === 0, "control: a quoted route's card holding a quote inside its range is no finding");
  ok(cardFindings(card("chat", [exact(BASE, 500000)]), rowOf("chat"), OFFER).length === 0, "control: a model-priced route may quote up to the dearest tier");
  ok(cardFindings(card("fixed-d", [exact(BASE, "12.5")]), rowOf("fixed-d"), OFFER).some((f) => f.cls === "amount"), "an amount that is not a whole number of base units is an amount finding");
  ok(cardFindings(card("fixed-d", [{ scheme: "exact", network: BASE }]), rowOf("fixed-d"), OFFER).length === 0, "control: an accept with no amount field is not judged on it");
  ok(CLASS_RANK.amount < CLASS_RANK.network && CLASS_RANK.network === CLASS_RANK.asset && CLASS_RANK.asset < CLASS_RANK.scheme, "amount ranks before asset and network, which rank before scheme");
}

// --- 2. which routes are stale ----------------------------------------------------
const CARDS = {
  "fixed-a": card("fixed-a", [exact(BASE, 2000), exact(RH, SENTINEL, { asset: CASHCAT })]),
  "fixed-b": card("fixed-b", [exact(BASE, 3000), exact(OP, 4000)]),
  "fixed-c": card("fixed-c", [exact(BASE, 4000), { ...exact(BASE, 4000), scheme: "upto" }]),
  "fixed-d": card("fixed-d", healthyAccepts(5000)),
  "fixed-e": card("fixed-e", [exact(BASE, 6000), exact(OP, 7000)]),
  healthy: card("healthy", healthyAccepts(2000)),
  "quoted-up": card("quoted-up", [exact(BASE, 1000)]),
  chat: card("chat", [exact(BASE, 3000)], "POST", "/v1/chat/completions"),
  "premium-chat": card("premium-chat", [exact(BASE, 500000)], "POST", "/v1/premium/chat/completions"),
  report: card("report", [exact(BASE, 850000), exact(RH, SENTINEL, { asset: CASHCAT })]),
  "memory-write": card("memory-write", [exact(BASE, 1000), exact(OP, 2000)]),
  "cashcat-ok": card("cashcat-ok", [exact(BASE, 50000)]),
};
const passOf = (cards) => {
  const items = Object.values(cards);
  return { keys: new Set(items.map((i) => new URL(i.resource).pathname)), items };
};
const reading = (cards = CARDS, cards2 = cards, pricing = PRICING) => ({ pricing, passes: [passOf(cards), passOf(cards2)] });
{
  const st = staleCardRoutes(catalogRows(PRICING), reading().passes, OFFER);
  const slugs = st.map((m) => m.slug);
  ok(JSON.stringify(slugs) === JSON.stringify(["fixed-a", "report", "fixed-b", "fixed-e", "memory-write", "fixed-c"]), `stale routes, most urgent class first (${slugs.join(", ")})`);
  ok(!slugs.includes("healthy") && !slugs.includes("fixed-d") && !slugs.includes("quoted-up") && !slugs.includes("cashcat-ok"), "control: healthy cards are not stale");
  const fresh = staleCardRoutes(catalogRows(PRICING), reading(CARDS, { ...CARDS, "fixed-b": card("fixed-b", [exact(BASE, 3000)]) }).passes, OFFER);
  ok(!fresh.some((m) => m.slug === "fixed-b"), "a pass that read a fresh card clears the route (every pass holding it must read it stale)");
  const shared = { endpoints: [row("mem-read", "$0.001", { method: "GET", path: "/api/mem" }), row("mem-write", "$0.001", { path: "/api/mem" })], payment: PRICING.payment };
  const sc = staleCardRoutes(catalogRows(shared), [passOf({ x: card("mem-write", [exact(OP, 1000)], "POST", "/api/mem") })], offerFromPricing(shared));
  ok(sc.length === 1 && sc[0].slug === "mem-write", "a path two methods share is matched by the card's method");
  ok(staleCardRoutes(catalogRows(PRICING), [passOf({ m: { resource: `${TARGET}/mcp#macro.series`, accepts: [exact(OP, 1)] } })], OFFER).length === 0, "an MCP tool listing is not judged here");
}

// --- 3. the buy: room left by the missing routes, same caps, a rolling queue ----------
{
  const d = decide({ reading: reading(), prev: { missing: {} }, maxRoutes: 3, maxSpendUsd: 2 });
  ok(d.buy.map((m) => m.slug).join() === "fixed-a,fixed-b,fixed-e", `three of the stale routes at or under the ceiling are bought, amount first (${d.buy.map((m) => m.slug).join()})`);
  ok(d.aboveBuy.map((m) => m.slug).join() === "report", "a stale route above the ceiling rides the buy above it");
  ok(d.stale.find((m) => m.slug === "memory-write")?.why === "lasting-effect" && !d.buy.some((m) => m.slug === "memory-write"), "an exempt kind is named and never bought");
  ok(d.state.stale["POST /api/fixed-c"].note === "queued" && d.state.stale["POST /api/fixed-a"].note === "bought", "the rest waits: its state says queued");
  ok(d.state.lastBuy.low.includes("POST /api/fixed-a") && d.state.lastBuy.above.includes("POST /api/report"), "each buy step's handed keys include its stale routes");
  ok(Object.keys(d.state.missing).length === 0, "a stale route is never written as missing");
  const d2 = decide({ reading: reading(), prev: d.state, maxRoutes: 3, maxSpendUsd: 2 });
  ok(d2.buy.map((m) => m.slug).join() === "fixed-c", `the next check buys what waited, never a route already bought this episode (${d2.buy.map((m) => m.slug).join()})`);
  // Missing routes come first; the stale ones fill what is left.
  const withMissing = reading(Object.fromEntries(Object.entries(CARDS).filter(([k]) => k !== "fixed-d" && k !== "healthy")));
  const m = decide({ reading: withMissing, prev: { missing: {} }, maxRoutes: 3, maxSpendUsd: 2 });
  ok(m.buy.map((x) => x.slug).join() === "fixed-d,healthy,fixed-a" || m.buy.map((x) => x.slug).join() === "healthy,fixed-d,fixed-a", `the missing routes are bought first and a stale card takes the room left (${m.buy.map((x) => x.slug).join()})`);
  ok(m.staleBuy.map((x) => x.slug).join() === "fixed-a,report", "the stale part is the amount class first");
  // Over the route cap on missing routes alone: the missing rule refuses the whole buy, and no stale card is bought.
  const refused = decide({ reading: withMissing, prev: { missing: {} }, maxRoutes: 1, maxSpendUsd: 2 });
  ok(refused.refused && refused.buy.length === 0 && refused.state.stale["POST /api/fixed-a"].note === "queued", "when the missing buy is refused under its caps, no stale card is bought and it waits");
  // The spend cap: a stale route that does not fit waits, a cheaper one after it may fit.
  const cap = decide({ reading: reading(), prev: { missing: {} }, maxRoutes: 10, maxSpendUsd: 0.006 });
  ok(cap.buy.map((x) => x.slug).join() === "fixed-a,fixed-b" && cap.state.stale["POST /api/fixed-e"].note === "queued" && cap.state.stale["POST /api/fixed-c"].note === "queued", `under the spend cap only what fits is bought, in order, and the rest waits (${cap.buy.map((x) => x.slug).join()})`);
  const held = decide({ reading: reading(), prev: { missing: {} }, hold: true });
  ok(held.buy.length === 0 && held.aboveBuy.length === 0 && held.state.stale["POST /api/fixed-a"].note === "queued", "a held check buys no stale card and remembers none as bought");
  ok(decide({ reading: reading(), prev: { missing: {} } }).buy.length <= DEFAULT_MAX_ROUTES, "the default route cap holds the combined buy");
  // A route missing from the feed is the missing rule's, never a stale card.
  const gone = decide({ reading: reading(Object.fromEntries(Object.entries(CARDS).filter(([k]) => k !== "fixed-a"))), prev: { missing: {} } });
  ok(!gone.stale.some((x) => x.slug === "fixed-a") && gone.buy.some((x) => x.slug === "fixed-a"), "a route absent from the feed is bought as missing, not as stale");
  // Unreadable: the stale state is kept as it was.
  const un = decide({ reading: null, prev: d.state });
  ok(JSON.stringify(un.state.stale) === JSON.stringify(d.state.stale) && un.cardAction === "none", "an unreadable check keeps the stale state and does nothing about the issue");
}

// --- 4. paging, the failed-buy retry -----------------------------------------------
{
  const opts = { maxRoutes: 10, maxSpendUsd: 2 };
  const c1 = decide({ reading: reading(), prev: { missing: {} }, ...opts });
  ok(c1.cardAction === "none" && c1.state.stale["POST /api/fixed-a"].note === "bought", "check 1: the amount card is bought, nothing pages");
  const c2 = decide({ reading: reading(), prev: c1.state, ...opts });
  ok(c2.cardAction === "none" && c2.state.stale["POST /api/fixed-a"].after === 1 && !c2.buy.some((m) => m.slug === "fixed-a"), "check 2: still stale one check after the buy, not bought again, no page");
  const c3 = decide({ reading: reading(), prev: c2.state, ...opts });
  ok(STALE_CARD_PAGE_AFTER === 2 && c3.cardAction === "open" && c3.cardPaging.map((m) => m.slug).sort().join() === "fixed-a,report", `check 3: an amount card still stale two checks after its buy pages (${c3.cardPaging.map((m) => m.slug).join()})`);
  ok(!c3.cardPaging.some((m) => m.cls !== "amount"), "control: a stale network or scheme card never pages");
  ok(decide({ reading: reading(), prev: c2.state, cardOpenIssue: true, ...opts }).cardAction === "none", "an open issue is not opened again");
  const fixedCards = { ...CARDS, "fixed-a": card("fixed-a", [exact(BASE, 2000)]), report: card("report", [exact(BASE, 850000)]) };
  const c4 = decide({ reading: reading(fixedCards), prev: c3.state, cardOpenIssue: true, ...opts });
  ok(c4.cardAction === "close" && !c4.state.stale["POST /api/fixed-a"], "the issue closes once no amount card is stale, and the episode ends");
  ok(decide({ reading: reading(), prev: null, cardOpenIssue: true, ...opts }).cardAction === "none", "lost state with an amount card stale never closes the issue");
  // A failed buy step: the next check sends it once more, then never again.
  const { state: failed, marked } = markBuyFailed(JSON.parse(JSON.stringify(c1.state)), ["low"]);
  ok(marked.includes("POST /api/fixed-a") && failed.stale["POST /api/fixed-a"].note === "buy-failed", "a failed route buy marks its stale routes");
  const r1 = decide({ reading: reading(), prev: failed, ...opts });
  ok(r1.buy.some((m) => m.slug === "fixed-a") && r1.state.stale["POST /api/fixed-a"].note === "bought-retry", "the next check sends it once more");
  const { state: failed2 } = markBuyFailed(JSON.parse(JSON.stringify(r1.state)), ["low"]);
  const r2 = decide({ reading: reading(), prev: failed2, ...opts });
  ok(!r2.buy.some((m) => m.slug === "fixed-a") && r2.state.stale["POST /api/fixed-a"].note === "retry-failed", "a retry that fails is not sent again");
  // The log: every stale route by path and field, never an amount or a figure.
  const lines = logLines(c3);
  ok(lines.some((l) => /stale card \[amount\] POST \/api\/fixed-a: accepts\[eip155:4663 exact\]\.amount \(above the hard ceiling\)/.test(l) && /pages$/.test(l)), "the log names the route, the stale field and that it pages");
  ok(!lines.some((l) => DOLLAR_FIGURE.test(l) || l.includes(SENTINEL) || /\b\d{4,}\b(?![:\]])/.test(l.replace(/eip155:\d+|solana:\w+/g, ""))), "no log line carries a figure or an amount");
}

// --- 5. run(): the outputs the workflow reads ---------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "bazaar-card-drift-"));
  const page = (cards) => { const items = Object.values(cards); return { items, pagination: { total: items.length } }; };
  const fetchJson = async (url) => (url.endsWith("/api/pricing") ? PRICING : page(CARDS));
  const env = { TARGET_URL: TARGET, STATE_FILE: join(dir, "s.json"), OUT_DIR: join(dir, "out"), GITHUB_OUTPUT: join(dir, "o.out") };
  const lines = [];
  const code = await run({ env, log: (m) => lines.push(String(m)), fetchJson, validate: async () => ({ ok: false }) });
  const out = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, "utf8") : "";
  ok(code === 0 && /^stale_slugs=fixed-a,fixed-b,fixed-e,fixed-c,report$/m.test(out) && /^slugs=fixed-a,fixed-b,fixed-e,fixed-c$/m.test(out) && /^above_slugs=report$/m.test(out), `run(): the stale routes go to the buy lists and to stale_slugs= (${out.split("\n").filter((l) => /slugs=/.test(l)).join(" ")})`);
  ok(/^card_action=none$/m.test(out) && lines.includes("Stale card issue: none."), "run(): the card issue's action is written and logged");
  ok(!lines.some((l) => DOLLAR_FIGURE.test(l) || l.includes(SENTINEL)), "run(): no log line carries a figure or the amount");
  ok(JSON.parse(readFileSync(env.STATE_FILE, "utf8")).stale?.["POST /api/fixed-a"]?.note === "bought", "run(): the stale state is saved");
}

// --- 6. the buy takes a listed stale route; the workflow's wiring ------------------
{
  const rb = read("scripts/refresh-bazaar.js");
  ok(/\.filter\(\(t\) => sweep \|\| !registered\.has\(t\.path\) \|\| STALE_SLUGS\.has\(t\.slug\)\)/.test(rb) && /const STALE_SLUGS = new Set\(\(process\.env\.STALE_SLUGS/.test(rb), "refresh-bazaar.js MODE=missing buys a listed route named in STALE_SLUGS");
  ok(/\.filter\(\(t\) => !SLUGS_FILTER \|\| SLUGS_FILTER\.has\(t\.slug\)\)/.test(rb), "and still only what SLUGS names");
  const wf = load(read(".github/workflows/bazaar-presence.yml"));
  const job = wf.jobs.presence;
  const step = (id) => job.steps.find((s) => s.id === id) || {};
  for (const id of ["buy", "buy_above"]) ok(/^\$\{\{\s*steps\.check\.outputs\.stale_slugs\s*\}\}$/.test(step(id).env?.STALE_SLUGS || ""), `${id} takes the check's stale_slugs`);
  ok(!step("buy_mcp").env?.STALE_SLUGS, "the MCP listing buy does not");
  ok(job.env.CARD_TITLE === CARD_ISSUE_TITLE && wf.jobs.page.env.CARD_TITLE === CARD_ISSUE_TITLE && /^Scheduled check needs review: [a-z-]+$/.test(CARD_ISSUE_TITLE), "the card issue has its own neutral title");
  const check = step("check").run || "";
  ok(/select\(\.title == env\.CARD_TITLE\)/.test(check) && /CARD_OPEN_ISSUE="\$CARD_OPEN"/.test(check) && /card_open=\$CARD_OPEN/.test(check), "the check looks the card issue up by exact title and passes its number");
  ok(job.outputs.card_action === "${{ steps.check.outputs.card_action }}" && job.outputs.card_open === "${{ steps.check.outputs.card_open }}", "the card issue's action and number reach the page job");
  const pageStep = wf.jobs.page.steps.find((s) => /CARD_TITLE/.test(s.run || "")) || {};
  ok(/node scripts\/check-issue\.js --title "\$CARD_TITLE" ;;/.test(pageStep.run || "") && !/--body-file/.test(pageStep.run || "") && /always\(\)/.test(pageStep.if || ""), "the page job files it through the opener with the fixed neutral text");
  const close = (pageStep.run || "").match(/--comment "([^"]*)"/)?.[1] || "";
  ok(close && !/\d/.test(close.replace(/\$RUN_URL/g, "")) && /Run: \$RUN_URL$/.test(close), `its close comment carries no figure (${close})`);
  ok(/node scripts\/test-bazaar-card-drift\.js/.test(read("scripts/ci/lanes/test-unit-c2.sh")), "this suite runs in the lane beside the presence suite");
}

console.log(`\ntest-bazaar-card-drift: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
