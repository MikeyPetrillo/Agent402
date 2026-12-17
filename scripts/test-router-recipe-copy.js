#!/usr/bin/env node
// No router recipe on a public page.
//
// Public copy says that seller verification exists, what it ranks by and
// where a seller reads its own verdict (GET /api/index?seller=<host>). It never
// prints the figures the router decides with: the settled-call and
// distinct-payer floors (Base and Tempo), the unproven tier's per-call
// ceilings, or its daily caps per seller and in all. Those stay in the
// router's own answers (/api/index verdicts, seller-trust, /api/mpp-leaderboard).
//
// The figures are read from the modules that define them, so a changed
// default moves the guard with it:
//   - src/base-unproven.js: the Base ceiling and daily caps, the other EVM
//     chains' ceiling;
//   - src/solana-buyer.js: the Solana ceiling (svmUnprovenAllowanceAtomic);
//   - src/tempo-buyer.js: the Tempo transfer and payer floors;
//   - src/server.js: SOR_MIN_SETTLED_TX and SOR_MIN_DISTINCT_PAYERS defaults
//     (read from the source: importing server.js boots the app).
//
// Eight checks:
//   1. every page module and every tracked markdown tree, as text: a sentence
//      that talks about routing and carries one of the figures fails;
//   2. no page module reads the figures' getters or the leaderboard's floor
//      fields (provenFloor, provenMinPayers), which would print them derived;
//   3. the pages that state the routing rule, rendered with the figures set to
//      odd values: none of those values reaches the page.
//   4. no public text or router answer says where an unproven seller sits in
//      the router's order;
//   5. the seller tools' descriptions, examples and live sentences quote no
//      floor, ceiling or cap (their numeric fields carry them);
//   6. DISPATCH_REASONS, DISPATCH_DETAILS and the lane terms state no figure,
//      count or order;
//   7. no page, markdown file or package description spells out the ranking
//      order (why.tiebreaks is the contract field that carries it);
//   8. /terms says only that the router chooses among the sellers listed.
// Controls: the scanner flags the copy this guard replaced, and passes the
// wording that replaced it.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
let passed = 0, failed = 0;
const ok = (cond, msg) => { if (cond) { passed++; console.log(`ok - ${msg}`); } else { failed++; console.log(`FAIL - ${msg}`); } };

// --- the figures, from their sources ------------------------------------------
const ENV_KEYS = ["SOR_BASE_UNPROVEN_MAX_USD", "SOR_BASE_UNPROVEN_SELLER_DAILY_USD", "SOR_BASE_UNPROVEN_DAILY_USD", "SOR_SVM_UNPROVEN_MAX_USD",
  "SOR_EVM_UNPROVEN_CHAINS", "SOR_EVM_UNPROVEN_MAX_USD", "SOR_TEMPO_MIN_SETTLED_TX", "SOR_TEMPO_MIN_DISTINCT_PAYERS", "SOR_MIN_DISTINCT_PAYERS", "SOR_MIN_SETTLED_TX"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of ENV_KEYS) delete process.env[k];

const bu = await import("../src/base-unproven.js");
const { svmUnprovenAllowanceAtomic } = await import("../src/solana-buyer.js");
const { tempoMinSettled, tempoMinPayers } = await import("../src/tempo-buyer.js");
const { usdFigure } = await import("../src/price-usd.js");
const serverSrc = serverSource();
const serverDefault = (name) => { const m = serverSrc.match(new RegExp(`const ${name} = Number\\(process\\.env\\.${name} \\|\\| "(\\d+)"\\)`)); return m ? Number(m[1]) : null; };
const MIN_SETTLED = serverDefault("SOR_MIN_SETTLED_TX");
const MIN_PAYERS = serverDefault("SOR_MIN_DISTINCT_PAYERS");
ok(Number.isFinite(MIN_SETTLED) && Number.isFinite(MIN_PAYERS), `the Base floors are read from src/server.js (${MIN_SETTLED} settled, ${MIN_PAYERS} payers)`);

const DOLLARS = [...new Set([bu.BASE_UNPROVEN_DEFAULT_USD, bu.BASE_UNPROVEN_SELLER_DAILY_DEFAULT_USD, bu.BASE_UNPROVEN_LANE_DAILY_DEFAULT_USD,
  bu.EVM_UNPROVEN_DEFAULT_USD, Number(svmUnprovenAllowanceAtomic()) / 1e6].filter((n) => Number(n) > 0))];
const COUNTS = [...new Set([MIN_SETTLED, MIN_PAYERS, tempoMinSettled(), tempoMinPayers()].filter((n) => Number.isFinite(n) && n > 0))];
ok(DOLLARS.length >= 4 && COUNTS.length >= 2, `figures read: ${DOLLARS.map((d) => usdFigure(d)).join(", ")}; counts ${COUNTS.join(", ")}`);
for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORDS = { 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 10: "ten", 20: "twenty", 25: "twenty-five", 50: "fifty", 100: "a hundred" };
const dollarRe = (n) => {
  const forms = new Set([usdFigure(n), `$${n}`, `$${Number(n).toFixed(2)}`, `$${Number(n).toFixed(3)}`]);
  if (n === 0.01) forms.add("one-cent").add("one cent");
  // The figure as a limit: "$0.05 a call", "$0.25 a day", "$0.01 or less",
  // "a $0.01 per-call ceiling", "capped at $0.05", "up to $0.05".
  const fig = `(?:${[...forms].map(esc).join("|")})(?![\\d])`;
  return new RegExp(`${fig}\\s*(?:a call|per call|a day|per day|or less|per-call|ceiling|cap\\b)|(?:capped at|ceiling of|cap of|up to|at most)\\s+${fig}`, "i");
};
const DOLLAR_RES = DOLLARS.map((n) => [usdFigure(n), dollarRe(n)]);
const COUNT_RES = COUNTS.map((n) => [String(n), new RegExp(`(?:\\b(?:${n}|${esc(WORDS[n] || String(n))})\\s+(?:[a-z-]+\\s+){0,3}(?:settled|inbound|distinct|outside|independent|payers?|buyers?|transfers?|settlements?|payments?)\\b|\\bof ${n}\\s+(?:transfers|payers|settled))`, "i")]);
// A count is a recipe in a sentence about who the router pays (or what a
// seller must show); a dollar figure is one in a sentence about the unproven
// tier, since the route-execute tiers' own prices are public catalog prices.
const ROUTER_CONTEXT = /\b(?:unproven|routable|routed|router|routing|settlement floor|transfer floor|settlement history|no history yet|proven seller|proven candidate|sellers?)\b/i;
const TIER_CONTEXT = /\b(?:unproven|settlement history|no history|history yet|settlement floor|below (?:it|the floor)|before that|per seller|a day in all)\b/i;

// Markdown wraps a paragraph over lines (a block quote too), so its lines are
// joined; a JS module's lines are separate strings and stay apart.
function sentencesOf(text, { markdown = true } = {}) {
  const joined = markdown
    ? text.replace(/\n\s*>\s?/g, " ").replace(/([^\n])\n(?!\n|\s*[-*|#]|\s*\d+\.)/g, "$1 ")
    : text;
  return joined.split(/(?<=[.!?])\s+(?=[A-Z`(])|\n+/);
}
/** The routing sentences in `text` that carry a figure, as [figure, sentence]. */
function recipeHits(text, opts) {
  const hits = [];
  for (const s of sentencesOf(text, opts)) {
    const res = [...(TIER_CONTEXT.test(s) && ROUTER_CONTEXT.test(s) ? DOLLAR_RES : []), ...(ROUTER_CONTEXT.test(s) ? COUNT_RES : [])];
    for (const [fig, re] of res) if (re.test(s)) { hits.push([fig, s.trim().slice(0, 220)]); break; }
  }
  return hits;
}

// --- controls: the copy this guard replaced fails, its replacement passes ----
{
  const was = [
    "Sellers are routable on proven on-chain settlement, with one exception: a seller with no settlement history yet is tried only after every proven candidate, capped at $0.05 a call on Base (at most $0.25 a day per seller, $5.00 a day in all) and $0.01 a call on Solana, and flagged unproven on the receipt.",
    "> routes show settled payments from several independent buyers; calls priced at\n> $0.05 or less on Base (up to $0.25 a day per seller and $5.00 a day in all) or\n> $0.01 or less on Solana can be tried before that, marked unproven on the\n> buyer's receipt.",
    `an inbound transfer is the same proxy the router requires before it spends (routable = at least ${tempoMinSettled()} inbound transfers in the window from at least ${tempoMinPayers()} distinct payers other than the recipient, plus a tempo/charge offer on the live challenge).`,
    `The router pays a Base seller once its wallet shows ${MIN_SETTLED} settled calls.`,
    "an MPP seller on Tempo needs three distinct outside payers as well as its transfer count, the same bar as Base.",
  ];
  for (const t of was) ok(recipeHits(t).length > 0, `control: the scanner flags "${t.replace(/\s+/g, " ").slice(0, 70)}..."`);
  const now = [
    "Sellers are routable on proven on-chain settlement, with one exception: on Base and Solana, a seller with no settlement history yet is tried only after every proven candidate, under a small per-call ceiling, and flagged unproven on the receipt.",
    "The router sends buyers to a seller once its routes show settled payments from independent buyers; a low-priced call can be tried before that, under a small cap and marked unproven on the buyer's receipt.",
    "routable = verified inbound transfers from outside payers, plus a tempo/charge offer on the live challenge",
    "Image OCR costs $0.004 a call and returns text.",
  ];
  for (const t of now) ok(recipeHits(t).length === 0, `control: the scanner passes "${t.slice(0, 70)}..."`);
}

// --- 1. page modules and markdown trees, as text -------------------------------
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
// Internal instruction and private-rule files are not public pages.
const NOT_PUBLIC_MD = [/^\.claude\//, /^CLAUDE\.md$/, /^\.github\//];
const markdown = tracked.filter((f) => f.endsWith(".md") && !NOT_PUBLIC_MD.some((re) => re.test(f)));
// A page module renders HTML. The router's own modules answer API calls and
// tool requests (their figures are the verdicts sellers read), so src/tools/
// and the app itself (src/server.js, the router configuration) are not pages.
const NOT_PAGE = new Set(["src/server.js"]);
const srcJs = tracked.filter((f) => /^src\/.*\.js$/.test(f) && !f.startsWith("src/tools/") && !NOT_PAGE.has(f));
const pageModules = srcJs.filter((f) => /<(?:p|h2|li|td|article)\b/.test(read(f)));
// The modules that word the routing rule for pages, whether or not they hold HTML.
const COPY_MODULES = ["src/routing-proof.js", "src/sell.js", "src/changelog.js", "src/route-order.js"];
const scanned = [...new Set([...pageModules, ...COPY_MODULES, ...markdown])];
ok(pageModules.includes("src/mpp-market-page.js") && pageModules.includes("src/sell.js") && markdown.includes("README.md") && markdown.some((f) => f.startsWith("wiki/")),
   `the scan reaches the page modules (${pageModules.length}) and the markdown trees (${markdown.length}), the MPP marketplace, /sell, the README and the wiki among them`);
const textHits = [];
for (const f of scanned) for (const [fig, s] of recipeHits(read(f), { markdown: f.endsWith(".md") })) textHits.push(`${f}: ${fig} in "${s}"`);
ok(textHits.length === 0, `no page or markdown sentence about routing prints a router figure${textHits.length ? `:\n  ${textHits.join("\n  ")}` : ""}`);

// --- 2. no page module reads the figures to print them --------------------------
const GETTERS = /\b(?:provenFloor|provenMinPayers|baseUnprovenAllowanceUsd|baseUnprovenSellerDailyUsd|baseUnprovenLaneDailyUsd|svmUnprovenAllowanceAtomic|evmUnprovenAllowanceByChain|unprovenAllowanceUsdFor|unprovenAllowanceAtomicFor|tempoMinSettled|tempoMinPayers|SOR_MIN_SETTLED_TX|SOR_MIN_DISTINCT_PAYERS|BASE_UNPROVEN_\w+|EVM_UNPROVEN_DEFAULT_USD)\b/;
// routing-proof.js reads the tiers' switches (on or off) to choose the
// absolute or the exception; its rendered sentence is held to no figure below.
const READS_SWITCHES_ONLY = new Set(["src/routing-proof.js"]);
const getterHits = [...new Set([...pageModules, ...COPY_MODULES])].filter((f) => !READS_SWITCHES_ONLY.has(f)).filter((f) => GETTERS.test(read(f).replace(/^\s*(?:\/\/|\*).*$/gm, "")));
ok(getterHits.length === 0, `no page module reads the router's floors, ceilings or caps${getterHits.length ? `: ${getterHits.join(", ")}` : ""}`);
ok(GETTERS.test("const floor = lb?.provenFloor;"), "control: the getter scan flags the floor field the MPP page used to print");

// --- 3. rendered with odd figures, none of them reaches a page -----------------
{
  const ODD = { SOR_BASE_UNPROVEN_MAX_USD: "0.07", SOR_BASE_UNPROVEN_SELLER_DAILY_USD: "0.33", SOR_BASE_UNPROVEN_DAILY_USD: "7.7", SOR_SVM_UNPROVEN_MAX_USD: "0.09", SOR_EVM_UNPROVEN_CHAINS: "celo,polygon", SOR_EVM_UNPROVEN_MAX_USD: "0.06" };
  const before = Object.fromEntries(Object.keys(ODD).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ODD);
  const oddFig = /\$0\.07|\$0\.33|\$7\.7|\$0\.09|\$0\.06/;
  const { routingProofSentence } = await import("../src/routing-proof.js");
  const sentence = routingProofSentence();
  ok(/one exception/.test(sentence) && !oddFig.test(sentence) && recipeHits(sentence).length === 0, `routingProofSentence() names the exception and none of its figures (${sentence})`);
  const { sellPage } = await import("../src/sell.js");
  const sell = sellPage("https://x.test");
  ok(sell.includes(sentence) && !oddFig.test(sell), "/sell quotes the sentence and prints none of the tier's figures");
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }

  const { mppMarketPage } = await import("../src/mpp-market-page.js");
  const floor = 97, payers = 13;
  const row = (i, transfers, evidencePayers) => ({ rank: i, recipient: "0x" + String(i).repeat(40), sellers: [{ name: `S${i}`, origin: `https://s${i}.example`, url: `https://s${i}.example` }], intents: ["charge"], self: false, transfers, payers: evidencePayers, evidencePayers, volumeUsdc: 1, proven: false, routable: false });
  const lb = { generatedAt: new Date().toISOString(), window: { approxHours: 24, source: "tempo-api" }, provenFloor: floor, provenMinPayers: payers, rows: [row(1, 40, 2), row(2, 140, 5)] };
  const html = mppMarketPage("https://x.test", { generatedAt: new Date().toISOString(), sellers: [] }, lb);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  ok(/MPP leaderboard/.test(text) && !new RegExp(`\\b(?:${floor}|${payers})\\b`).test(text), "/mpp-marketplace rendered with a floor of 97 transfers and 13 payers prints neither figure");
}

// --- 4. no ordering wording: the router's order is part of its recipe ----------
// Public text says the router chooses among the sellers listed for a task and
// that an unproven seller is bounded and flagged; it never says where an
// unproven seller sits in the order. Read on every page module, copy module,
// markdown tree and the modules that write the router's answers (tool
// descriptions, examples, verdict reasons), comment and log lines aside.
const ORDER = /\b(?:(?:only )?after every proven|proven (?:sellers?|candidates?|deliverers?|ones?) first|tried after (?:every |the |all )?proven|ahead of (?:every |any |the )?unproven|before (?:any|every) unproven)\b/i;
const ANSWER_MODULES = [...tracked.filter((f) => /^src\/tools\/.*\.js$/.test(f)), "src/dispatch-eligibility.js", "src/router-lanes.js", "src/x402-buyer.js", "src/base-unproven.js"];
const codeText = (src) => src.split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l) && !/console\.(?:log|warn|error)\(/.test(l)).join("\n");
{
  ok(ORDER.test("a seller with no settlement history yet is tried only after every proven candidate, under a small per-call ceiling")
     && ORDER.test("buys the result from the best-matching external seller, proven sellers first, and sells it to you")
     && ORDER.test("1. **Proven deliverers first.**"), "control: the order scan flags the ordering wording it replaced");
  ok(!ORDER.test("a seller with no settlement history yet can also be paid, under a small per-call ceiling, and is flagged unproven on the receipt.")
     && !ORDER.test("tried once its /supported lists the chain, and only after every earlier settler refused before broadcasting"), "control: the order scan passes the new wording and a facilitator's settle order");
  const orderHits = [];
  for (const f of [...new Set([...scanned, ...ANSWER_MODULES])]) {
    const text = f.endsWith(".js") ? codeText(read(f)) : read(f);
    for (const s of sentencesOf(text, { markdown: f.endsWith(".md") })) if (ORDER.test(s)) orderHits.push(`${f}: "${s.trim().slice(0, 200)}"`);
  }
  ok(orderHits.length === 0, `no public text or router answer says where an unproven seller sits in the router's order${orderHits.length ? `:\n  ${orderHits.join("\n  ")}` : ""}`);
}

// --- 5. the seller tools' examples and answers: no figure in their text -------
// A seller tool answer carries the gate as numbers in its own fields (the
// seller's own verdict); its sentences (blockers, notes, flags, caveats, the
// description and the published example) never quote a floor, ceiling or cap.
const COUNT_RES_ANY = COUNTS.map((n) => [String(n), new RegExp(`\\b(?:${n}|${esc(WORDS[n] || String(n))})\\s+(?:[a-z-]+\\s+){0,3}(?:settled|inbound|distinct|outside|independent|payers?|buyers?|transfers?|settlements?)\\b`, "i")]);
const figureIn = (s, oddRe = null) => {
  for (const [fig, re] of [...DOLLAR_RES, ...COUNT_RES_ANY]) if (re.test(s)) return fig;
  if (oddRe && oddRe.test(s)) return String(s.match(oddRe)[0]);
  return ORDER.test(s) ? "order" : null;
};
const stringsOf = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) stringsOf(x, out);
  return out;
};
{
  ok(figureIn("fewer than 50 settled calls observed on-chain".replace("50", String(MIN_SETTLED))) !== null
     && figureIn("On Base the router may still pay the seller, never past its daily cap per seller ($0.05 per call, at most $0.25 a day per seller, $5.00 a day in all).") !== null,
     "control: the example scan flags the old blocker and the old lane note with its figures");
  const stub = () => null;
  const { EXEC_TIERS } = await import("../src/tools/route-execute.js");
  const { buildSellerTrustTool, assessSeller } = await import("../src/tools/seller-trust.js");
  const { buildSellerDossierTool } = await import("../src/tools/seller-dossier.js");
  const trust = buildSellerTrustTool({ getSellerDetail: stub, getSettledCalls: stub, getGateEvidence: stub, getPayToEvidence: stub, getToolVerdicts: stub, execTiers: EXEC_TIERS });
  const dossier = buildSellerDossierTool({ getSellerDetail: stub, getSellerEntry: stub, getDispatchRow: stub, getToolVerdicts: stub, execTiers: EXEC_TIERS });
  const exampleHits = [];
  for (const tool of [trust, dossier]) for (const s of stringsOf([tool.description, tool.discovery])) { const fig = figureIn(s); if (fig) exampleHits.push(`${tool.slug}: ${fig} in "${s.slice(0, 160)}"`); }
  ok(trust.slug === "seller-trust" && dossier.slug === "seller-dossier" && exampleHits.length === 0,
     `seller-trust and seller-dossier: no description or example sentence quotes a router figure or order${exampleHits.length ? `:\n  ${exampleHits.join("\n  ")}` : ""}`);
  // A live answer, with an odd floor and cap: the blockers name the field that
  // holds the figure and never the figure.
  const live = assessSeller({ origin: "https://seller.example", detail: { tools: [{ priceUsd: 0.5, networks: ["eip155:8453"] }] }, settledCalls: 4, sorThreshold: 97, sorCap: 0.0123, requireNetwork: "eip155:8453" });
  const liveText = stringsOf(live.blockers || []).join(" | ");
  ok(live.blockers?.length >= 1 && !/\b97\b|0\.0123/.test(liveText), `a live seller-trust blocker quotes neither the floor (97) nor the cap ($0.0123) (${liveText})`);
  const { routerLanes } = await import("../src/router-lanes.js");
  const lanes = routerLanes({ toolVerdicts: [{ price: 0.01, routerDispatchReason: "settlement_required", routerDispatchByChain: { base: { eligible: false, reason: "settlement_required", unprovenTier: true } } }], unprovenMaxUsd: 0.07, unprovenSellerDailyMaxUsd: 0.33, unprovenLaneDailyMaxUsd: 7.7, execTiers: EXEC_TIERS });
  ok(lanes.unproven.maxUsd === 0.07 && !/0\.07|0\.33|7\.7/.test(lanes.unproven.note), `the unproven lane's note quotes none of its ceiling or caps; maxUsd carries the ceiling (${lanes.unproven.note})`);
}

// --- 6. the verdict reasons a buyer or seller reads: no figure, no count ------
// DISPATCH_REASONS and DISPATCH_DETAILS are served on every /api/index and
// /api/route row, quoted by the seller tools and by /sell. The codes are the
// contract; the sentences state no figure, count or order.
{
  const { DISPATCH_REASONS, DISPATCH_DETAILS, unprovenLaneTerms, dispatchLegend } = await import("../src/dispatch-eligibility.js");
  const TOKENS = /\bx402\b|\b402\b|\b5xx\b|\bEIP-712\b|\bEIP-3009\b|\bCAIP-2\b|\beip155\b|\bv2\b/gi;
  const COUNT_WORD = /\b(?:once|twice|thrice|two|three|four|five|six|seven|eight|nine|ten|twenty|fifty|hundred)\b|\benough (?:distinct|settled|outside|payers?|buyers?|calls?|transfers?)\b/i;
  const reasonFigure = (s) => { const t = String(s).replace(TOKENS, ""); const m = t.match(/\d+(?:\.\d+)?/) || t.match(COUNT_WORD); return m ? m[0] : ORDER.test(t) ? "order" : null; };
  const OLD = [
    "twice within the memo window, this router paid this seller on this chain for two different requests and the call did not deliver",
    "on Base the router pays sellers with on-chain settlement history above the floor from enough distinct payers; a seller below it is tried only under the small unproven ceiling when its verdict carries unprovenTier",
    "on Base the router may still pay the seller, but only after every proven seller for the task, only at the wallet its own live 402 names",
  ];
  ok(OLD.every((s) => reasonFigure(s) !== null), "control: the reason scan flags the old delivery_failing, settlement_required and lane sentences");
  ok(reasonFigure("the seller's USDC accept on this chain advertises an EIP-712 domain name that is not the token's own; a 5xx answer carrying no settle receipt") === null, "control: the reason scan passes protocol names (x402, EIP-712, 5xx)");
  const reasonHits = Object.entries({ ...DISPATCH_REASONS, ...DISPATCH_DETAILS, unprovenLaneTerms: unprovenLaneTerms({ sellerDailyUsd: 0.33, laneDailyUsd: 7.7 }) })
    .map(([k, s]) => [k, reasonFigure(s)]).filter(([, f]) => f).map(([k, f]) => `${k}: ${f}`);
  ok(Object.keys(DISPATCH_REASONS).length >= 15 && reasonHits.length === 0, `no verdict reason states a figure, a count or an order${reasonHits.length ? `: ${reasonHits.join("; ")}` : ""}`);
  const legend = dispatchLegend();
  const legendRouter = Object.entries(legend).filter(([k]) => /^(?:routerDispatch|executeVia)/.test(k)).flatMap(([k, v]) => stringsOf(v).map((s) => [k, s]));
  const legendHits = legendRouter.filter(([, s]) => ORDER.test(s) || /\b(?:twice|two different requests)\b/i.test(s)).map(([k]) => k);
  ok(legendRouter.length >= 5 && legendHits.length === 0, `the router fields' legend states no order and no strike count${legendHits.length ? `: ${legendHits.join(", ")}` : ""}`);
}

// --- 7. no ranking order in page prose ---------------------------------------
// The order /api/route compares candidates in is a contract field
// (why.tiebreaks, src/route-order.js), never page prose: a page, a markdown
// file, a package's tool description or the connector says only that the
// router chooses among the sellers listed for the task (routerChoiceSentence).
const OLD_RANKING = [
  "Candidates are shortlisted by how well they match the task, then ordered by crawl health, by how many distinct buyers pay the seller, by price, by a discovery listing's curated flag and by slug length, shorter first; a judgment model can then pick the one that does the job from that shortlist, or decline them all.",
  "Routes a task across every x402 seller in the ecosystem (not just Agent402), ranked by health then price.",
  "Ranked by match score; ties break on health, then buyer count, then price.",
  "Filters out unhealthy sellers, tiebreaks on health then price.",
  "at equal match score, healthier sellers rank first, then sellers more distinct buyers pay, then the cheaper one",
  "ranked by match score, then health, then how many distinct buyers pay the seller, then price, then the curated flag",
  "Healthier sellers also break ties at equal match score and price, so flaky-but-cheap sellers lose to reliable ones.",
  "How the router ranks sellers. When a route buys from an outside seller for you, the router ranks the sellers that offer the task.",
  // /marketplace and the wiki's architecture page, as they read before the 2.28.5 gate.
  "Candidates are ranked by how well they match, then crawl health, buyers and price; a model can make the final pick (the full rule).",
  "Rolling health feeds the Smart Order Router, which breaks ties on health rather than price alone and routes around sellers that are down.",
  "the Smart Order Router (`POST /api/route`) skips sellers whose recent history shows errors, and breaks ties on health, then how many distinct buyers pay the seller, then price, then the curated flag (each result lists the order in `why.tiebreaks`).",
];
const RANKING = /\bthen ordered by\b|\bshortlisted by\b|\branks? the sellers\b|\bproven (?:sellers? )?first\b|\branked by (?:match|health|price)|\branked by how well\b[^.;]{0,30}, then\b|\bbreaks? ties?\b|\bmatch score, then\b|\bat equal match score\b|\bties? breaks? on\b|\btiebreaks? on\b|\bhealth(?:ier)?\b[^.;]{0,30}\bthen\b[^.;]{0,40}\b(?:price|cheap(?:er|est)?)\b|\b(?:in|by) the order above\b/i;
{
  ok(OLD_RANKING.every((t) => RANKING.test(t)), "control: the ranking scan flags every form of the ranking sentence it replaced");
  const { routerChoiceSentence } = await import("../src/routing-proof.js");
  ok(!RANKING.test(routerChoiceSentence()) && !RANKING.test("Default - include everything (local + crawled remotes), pick the cheapest healthy match") && !RANKING.test("sellers whose last few crawls errored are excluded from the router"),
     `control: the ranking scan passes the replacement sentence and unordered words (${routerChoiceSentence()})`);
  const PACKAGE_COPY = tracked.filter((f) => /^(?:adapters\/[^/]+\/index\.js|mcp\/index\.js|client\/index\.js|src\/mcp-http\.js|src\/seo\.js|src\/front-door-copy\.js)$/.test(f));
  const rankHits = [];
  for (const f of [...new Set([...scanned, ...PACKAGE_COPY])]) {
    const text = f.endsWith(".js") ? codeText(read(f)) : read(f);
    for (const s of sentencesOf(text, { markdown: f.endsWith(".md") })) if (RANKING.test(s)) rankHits.push(`${f}: "${s.trim().slice(0, 200)}"`);
  }
  ok(PACKAGE_COPY.some((f) => f.startsWith("adapters/")) && rankHits.length === 0, `no page, markdown file or package description spells out the router's ranking order${rankHits.length ? `:\n  ${rankHits.join("\n  ")}` : ""}`);
}

// --- 8. /terms: the router chooses among listed sellers, nothing more ---------
{
  ok(RANKING.test(OLD_RANKING.at(-1) + " " + OLD_RANKING[0]), "control: the terms scan flags the old ranking paragraph");
  const ODD = { SOR_BASE_UNPROVEN_MAX_USD: "0.07", SOR_BASE_UNPROVEN_SELLER_DAILY_USD: "0.33", SOR_BASE_UNPROVEN_DAILY_USD: "7.7", SOR_SVM_UNPROVEN_MAX_USD: "0.09" };
  const before = Object.fromEntries(Object.keys(ODD).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ODD);
  const { termsPage } = await import("../src/terms.js");
  const text = termsPage("https://x.test").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, " ");
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  ok(/the router chooses among the sellers listed for the task/.test(text), "/terms says the router chooses among the sellers listed for the task");
  const termsHits = [RANKING.test(text) && "ranking order", ORDER.test(text) && "unproven order", /\$0\.07|\$0\.33|\$7\.7|\$0\.09/.test(text) && "an odd tier figure", recipeHits(text, { markdown: false }).map(([f]) => f).join(",")].filter(Boolean);
  ok(termsHits.length === 0, `/terms states no ranking order, unproven order or router figure${termsHits.length ? `: ${termsHits.join("; ")}` : ""}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
