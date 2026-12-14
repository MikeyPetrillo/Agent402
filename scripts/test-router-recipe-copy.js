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
// Three checks:
//   1. every page module and every tracked markdown tree, as text: a sentence
//      that talks about routing and carries one of the figures fails;
//   2. no page module reads the figures' getters or the leaderboard's floor
//      fields (provenFloor, provenMinPayers), which would print them derived;
//   3. the pages that state the routing rule, rendered with the figures set to
//      odd values: none of those values reaches the page.
// Controls: the scanner flags the copy this guard replaced, and passes the
// wording that replaced it.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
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
const serverSrc = read("src/server.js");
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
