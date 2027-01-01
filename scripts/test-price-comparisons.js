#!/usr/bin/env node
// A price comparison in public tool text is proved from the live catalog, or
// it is not printed.
//
// 2026-12-31: the multi-search description promised "a 20% volume discount
// vs. individual searches". The sum behind it was done at an old single
// price; the single price fell, the sentence stayed, and five searches bought
// one at a time cost about half of the bundle. The same review found three
// more of the class (screenshot calling render cheaper, tts-lite "a fraction
// of the price" of a tier it only undercuts at length, a "from" price no
// request can pay), and writing this guard found two more (evm-rpc saying six
// named reads cost less when three do, ticker-pack "cheaper than buying the
// parts separately" after its parts were repriced under it). Each was true
// the day it was written. Nothing recomputed it.
//
// What is held, on a booted free-mode server with the switched tool families
// listed, so every description a buyer can be shown is read:
//
//   1. Every sentence of every tool description (/api/pricing), every tool
//      page summary (the text only /tools/<slug> shows), every category-page
//      tool line (src/tool-lines.js) and every /api/find steering phrase
//      (src/find-phrases.js) that uses a comparison word (COMPARISON: discount,
//      cheap, cheaper, cheapest, lower-priced, a fraction of, a quarter of,
//      half the, N% off, save with a money object, costs less, for less, less
//      than, under the ... price or quote) is on the table below. A row is
//      either a PROOF, a function over the live catalog prices that must
//      hold, or names why the words are not about our price (`notOurPrice`:
//      the tool's own subject is a discount rate, a gas fee, a floor price).
//      A sentence with a comparison word and no row fails the run.
//   2. Every row still matches a live sentence, so the table cannot keep a
//      proof for words that were rewritten.
//   3. Site copy the same rule covers, by page (PAGES): the skill pack bundle
//      discount on /skills and on each pack page.
//   4. The "from" price of a route quoted per request is one a served request
//      pays. A row whose list price is a floor no request reaches publishes
//      the quote of its smallest real body (fromInputQuoteUsd), every label
//      reads it (src/quoted-from.js leastServedUsdOf), and LEAST_QUOTE holds
//      that figure to the least quote over every length the tool serves. A
//      new row that publishes one without a proof here fails.
//
// Adding a comparison: write the sentence, add its row with a proof that
// reads the prices it compares from `cat`, and never type a price in a proof.
//
//   node scripts/test-price-comparisons.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { stripTags, decodeEntities } from "./lib/html-text.js";
import { PAGE_SUMMARY } from "./lib/description-limits.js";
import { derivedPackPrice, packPartsUsd, PACK_DISCOUNT } from "./pack-prices.js";
import { TOOL_LINES } from "../src/tool-lines.js";
import { toolLine } from "../src/pages.js";
import { FIND_PHRASES } from "../src/find-phrases.js";
import { fromPriceLabel, callPriceLabel, leastServedUsdOf, fromUsdOf } from "../src/quoted-from.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; if (process.env.VERBOSE) console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- the words ---------------------------------------------------------------
// "save" counts with a money object only ("save 20%", "saves fees"): a tool
// that saves a file or a note is not comparing prices.
export const COMPARISON = /\b(?:discount(?:s|ed)?|cheap(?:er|est|ly)?|lower[- ]priced?|lower[- ]cost|a fraction of|a quarter of|a third of|half the|\d+(?:\.\d+)?% off|sav(?:e|es|ing)\b[^.;]{0,24}(?:\$|%|\bmoney\b|\bcosts?\b|\bfees?\b|\bprices?\b)|costs? less|for less(?=\s*(?:[.;,:)]|$))|less than|under the [^.;]{0,40}\b(?:price|quote|cost)s?)\b/gi;
export const comparisonWords = (text) => [...String(text || "").matchAll(COMPARISON)].map((m) => m[0]);
/** Each comparison word with where it sits in the text. */
const comparisonSpans = (text) => [...String(text || "").matchAll(COMPARISON)].map((m) => ({ word: m[0], at: m.index, end: m.index + m[0].length }));
/** Whether a row's words cover a span of the unit: one of their occurrences overlaps it. */
function covers(unit, says, span) {
  for (let i = unit.indexOf(says); i !== -1; i = unit.indexOf(says, i + 1)) if (i < span.end && i + says.length > span.at) return true;
  return false;
}
/** A description's sentences: split after a period, question mark or
 *  exclamation mark followed by a capital, a bracket or a quote. */
export const sentencesOf = (text) => String(text || "").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+(?=[A-Z("[])/).filter(Boolean);

// --- the catalog a proof reads ------------------------------------------------
const usdOfPrice = (p) => Number(String(p ?? "").replace(/[^0-9.]/g, ""));
const milli = (usd) => Math.round(usd * 1000);
export function catalogReader(rows) {
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const row = (slug) => { const r = bySlug.get(slug); if (!r) throw new Error(`"${slug}" is not in the catalog`); return r; };
  /** The list price in USD. */
  const usd = (slug) => { const n = usdOfPrice(row(slug).price); if (!(n > 0)) throw new Error(`"${slug}" has no price`); return n; };
  /** The least a served request pays (the list price of a fixed-price tool). */
  const least = (slug) => leastServedUsdOf(row(slug));
  const prices = rows.map((r) => usdOfPrice(r.price)).filter((n) => n > 0).sort((a, b) => a - b);
  return { row, usd, least, rows, has: (slug) => bySlug.has(slug), minUsd: prices[0], medianUsd: prices[Math.floor(prices.length / 2)] };
}
// A proof returns true, or a string that says what did not hold.
const holds = (c, why) => (c ? true : why);
const all = (...checks) => checks.find((c) => c !== true) ?? true;
const under = (cat, a, b) => holds(milli(cat.usd(a)) < milli(cat.usd(b)), `${a} ($${cat.usd(a)}) is not under ${b} ($${cat.usd(b)})`);
/** "cheap" with no other tool named: at or under the catalog's median list price. */
const cheap = (slug) => (cat) => holds(milli(cat.usd(slug)) <= milli(cat.medianUsd), `${slug} ($${cat.usd(slug)}) is above the catalog's median list price ($${cat.medianUsd})`);
/** "cheapest" among named tools: nothing in the family is served for less. */
const cheapestOf = (slug, family) => (cat) => all(...family.map((other) => holds(milli(cat.least(slug)) <= milli(cat.least(other)), `${other} ($${cat.least(other)}) is served for less than ${slug} ($${cat.least(slug)})`)));
/** The step tools a skill pack's description lists: "runs N underlying tools (a, b, c)". */
const packToolsOf = (description) => (/underlying tools? \(([^)]+)\)/.exec(String(description || ""))?.[1] || "").split(",").map((s) => s.trim()).filter(Boolean);

const FINANCE_TERM = "a discount rate or a bond's discount is the tool's own finance subject, not our price";
const GAS = "the cheapest gas or network is what the tool measures, not our price";

// --- the table ------------------------------------------------------------------
// kind: description | pageSummary | line | phrase. `says` is the part of the
// sentence the row covers: a comparison word is answered for by a row whose
// words overlap it in that sentence.
export const COMPARISONS = [
  // The comparisons the 2026-12-31 review read and found true.
  { kind: "description", slug: "render", says: "Try the cheaper extract first", proof: (cat) => under(cat, "extract", "render") },
  { kind: "description", slug: "search-lite", says: "for a lower-priced first look", proof: (cat) => under(cat, "search-lite", "search") },
  { kind: "description", slug: "v1-images-fast", says: "a quarter of the flagship /v1/images/generations price",
    proof: (cat) => { const flagship = cat.rows.find((r) => r.path === "/v1/images/generations"); return all(holds(!!flagship, "no route at /v1/images/generations"), holds(flagship && milli(cat.usd("v1-images-fast")) * 4 === milli(usdOfPrice(flagship.price)), `v1-images-fast ($${cat.usd("v1-images-fast")}) is not a quarter of ${flagship?.slug} (${flagship?.price})`)); } },
  // The sentence the same review wrote for tts-lite: the lite price is under
  // the /api/tts quote at every length a request is served at. The least such
  // quote is the figure LEAST_QUOTE below holds to every length (and
  // scripts/test-tts-quote.js walks each length against the kit).
  { kind: "description", slug: "tts-lite", says: "under the /api/tts quote at every length",
    proof: (cat) => all(holds(typeof cat.row("tts-lite").quoted === "undefined", "tts-lite is no longer a flat price"), holds(milli(cat.usd("tts-lite")) < milli(cat.least("tts")), `the least /api/tts quote ($${cat.least("tts")}) is not above the tts-lite price ($${cat.usd("tts-lite")})`), holds(cat.row("tts-lite").description.includes(`at a flat ${cat.row("tts-lite").price} a call`), "the sentence does not state the tool's own list price")) },
  // Found by this guard's first run.
  { kind: "description", slug: "block-number", says: "The cheapest possible on-chain read", proof: (cat) => holds(milli(cat.usd("block-number")) === milli(cat.minUsd), `block-number ($${cat.usd("block-number")}) is above the catalog's lowest list price ($${cat.minUsd})`) },
  { kind: "description", slug: "keywords", says: "Cheap, deterministic signal", proof: cheap("keywords") },
  { kind: "description", slug: "token-balances", says: "is a single cheap call", proof: cheap("token-balances") },
  // One indexed query against scanning logs: at or under one event-logs call, the tool a scan would repeat.
  { kind: "description", slug: "asset-transfers", says: "the cheap way to ask", proof: (cat) => all(cheap("asset-transfers")(cat), holds(milli(cat.usd("asset-transfers")) <= milli(cat.usd("event-logs")), `asset-transfers ($${cat.usd("asset-transfers")}) costs more than one event-logs call ($${cat.usd("event-logs")})`)) },
  { kind: "description", slug: "perp-signal", says: "for less than the five cost apart",
    proof: (cat) => { const five = ["perp-funding", "perp-open-interest", "perp-basis", "perp-orderbook", "perp-klines"]; const sum = five.reduce((a, s) => a + milli(cat.usd(s)), 0); return all(holds(five.every((s) => cat.row("perp-signal").description.includes(s)), "the five tools the sentence names are not these five"), holds(milli(cat.usd("perp-signal")) < sum, `perp-signal ($${cat.usd("perp-signal")}) is not under the five bought apart ($${sum / 1000})`)); } },
  { kind: "description", slug: "skill-trend-analysis", says: "in one chain of cheap calls",
    proof: (cat) => { const steps = packToolsOf(cat.row("skill-trend-analysis").description); return all(holds(steps.length >= 2, "the pack's steps are not listed in its description"), ...steps.map((s) => holds(milli(cat.usd(s)) <= milli(cat.medianUsd), `${s} ($${cat.usd(s)}) is above the catalog's median list price ($${cat.medianUsd})`))); } },
  // The batch discount, read from the sentence and recomputed with the kit's
  // own price function for every eligible price in the catalog: at or above
  // the stated count the quote is the list total less the stated share,
  // rounded up to the next $0.001 (the settlement grain), and under list.
  { kind: "description", slug: "batch", says: "off the total when a call holds",
    proof: async (cat) => {
      const { batchPriceOf, batchMaxItems, batchDiscountBps, batchDiscountMinItems } = await import("../src/tools/batch-kit.js");
      const m = /(\d+(?:\.\d+)?)% off the total when a call holds (\d+) or more inputs/.exec(cat.row("batch").description);
      if (!m) return "the sentence does not state a percentage and a count";
      const bps = Math.round(Number(m[1]) * 100), min = Number(m[2]);
      if (bps !== batchDiscountBps() || min !== batchDiscountMinItems()) return `the sentence says ${m[1]}% from ${min} inputs, the kit applies ${batchDiscountBps() / 100}% from ${batchDiscountMinItems()}`;
      const units = [...new Set(cat.rows.filter((r) => !r.quoted && !r.pricedByModel).map((r) => Math.round(usdOfPrice(r.price) * 1e6)).filter((n) => n > 0))];
      for (const unit of units) for (let n = 1; n <= batchMaxItems(); n++) {
        const { totalMicro, listMicro } = batchPriceOf("price-comparisons-probe", unit, n);
        const want = n < min ? listMicro : Math.min(listMicro, Math.ceil((listMicro * (10_000 - bps)) / 10_000 / 1000 - 1e-9) * 1000);
        if (totalMicro !== want) return `${n} inputs at ${unit} micro-USD are quoted ${totalMicro}, the sentence gives ${want}`;
        if (n >= min && !(totalMicro < listMicro)) return `${n} inputs at ${unit} micro-USD are not quoted under list`;
      }
      return true;
    } },
  // Words that are not about our price.
  { kind: "description", slug: "npv", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "description", slug: "irr", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "description", slug: "bond-price", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "description", slug: "skill-loan-comparison", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "description", slug: "l2-gas-comparison", says: "cheapest", notOurPrice: GAS },
  { kind: "description", slug: "skill-cheapest-rail", says: "Cheapest", notOurPrice: GAS },
  { kind: "description", slug: "skill-gas-optimizer", says: "cheapest", notOurPrice: GAS },
  { kind: "description", slug: "nft-floor", says: "cheapest", notOurPrice: "the cheapest floor across marketplaces is a field of the answer" },
  { kind: "description", slug: "v1-chat-auto", says: "cheapest", notOurPrice: "names the model band the knob picks; the sentence itself says the call costs the same either way" },
  { kind: "line", slug: "npv", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "line", slug: "l2-gas-comparison", says: "cheapest", notOurPrice: GAS },
  { kind: "line", slug: "skill-gas-optimizer", says: "cheapest", notOurPrice: GAS },
  // /api/find steering phrases: a buyer's words, never shown, but a phrase
  // that sends "the cheapest way to X" to a tool is a claim that it is.
  { kind: "phrase", slug: "search-lite", says: "cheapest way to look something up online", proof: cheapestOf("search-lite", ["search", "search-news", "multi-search", "answer"]) },
  { kind: "phrase", slug: "tts-lite", says: "cheapest way to read text aloud", proof: cheapestOf("tts-lite", ["tts", "tts-hd"]) },
  { kind: "phrase", slug: "v1-images-fast", says: "cheapest ai picture", proof: (cat) => cheapestOf("v1-images-fast", cat.rows.filter((r) => /^(?:v1-images(?:-pro)?|image-gen(?:-[a-z]+)?)$/.test(r.slug)).map((r) => r.slug))(cat) },
  { kind: "phrase", slug: "v1-videos-clip-lite", says: "cheapest ai footage from text", proof: cheapestOf("v1-videos-clip-lite", ["v1-videos", "v1-videos-clip"]) },
  { kind: "phrase", slug: "image-animate-clip", says: "cheapest way to make a photo move", proof: cheapestOf("image-animate-clip", ["image-animate"]) },
  { kind: "phrase", slug: "v1-chat-metered", says: "short prompts should cost less", proof: (cat) => { const r = cat.row("v1-chat-metered"); return holds(r.quoted === true && r.quoteRange.maxUsd > r.fromUsd, "v1-chat-metered is not quoted from the size of its request"); } },
  { kind: "phrase", slug: "v1-chat-metered", says: "cheapest ai call for small prompts", proof: (cat) => cheapestOf("v1-chat-metered", cat.rows.filter((r) => /^v1-chat(?:-[a-z]+)?$/.test(r.slug) && !r.quoted).map((r) => r.slug))(cat) },
  { kind: "phrase", slug: "onchain-sql-lean", says: "cheap repeated chain queries", proof: (cat) => under(cat, "onchain-sql-lean", "onchain-sql") },
  { kind: "phrase", slug: "onchain-sql-lean", says: "run the same chain query all day for less", proof: (cat) => under(cat, "onchain-sql-lean", "onchain-sql") },
  { kind: "phrase", slug: "npv", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "phrase", slug: "bond-ytm", says: "discount", notOurPrice: FINANCE_TERM },
  { kind: "phrase", slug: "l2-gas-comparison", says: "cheapest", notOurPrice: GAS },
  { kind: "phrase", slug: "skill-cheapest-rail", says: "cheapest", notOurPrice: GAS },
  { kind: "phrase", slug: "skill-gas-optimizer", says: "cheap", notOurPrice: GAS },
  { kind: "phrase", slug: "nft-floor", says: "cheapest", notOurPrice: "the lowest listing in a collection is what the tool reads" },
  { kind: "phrase", slug: "exchange-spread", says: "cheaper", notOurPrice: "a coin's price across exchanges is what the tool reads" },
];

/** Each text's comparison sentences against the table: the problems, and the
 *  rows with a proof to run. `texts`: [{ kind, slug, text }]; a phrase list is
 *  read phrase by phrase (split on ";"), anything else sentence by sentence. */
export function auditComparisons(texts, table) {
  const problems = [], used = new Set(), toProve = new Set();
  let found = 0;
  for (const { kind, slug, text } of texts) {
    const units = kind === "phrase" ? String(text || "").split(";").map((s) => s.trim()).filter(Boolean) : sentencesOf(text);
    for (const unit of units) {
      for (const span of comparisonSpans(unit)) {
        const { word } = span;
        found++;
        const row = table.find((r) => r.kind === kind && r.slug === slug && covers(unit, r.says, span));
        if (!row) { problems.push(`${kind} of ${slug}: "${word}" in "${unit.slice(0, 160)}" has no registered proof`); continue; }
        used.add(row);
        if (typeof row.proof === "function") toProve.add(row);
        else if (!(typeof row.notOurPrice === "string" && row.notOurPrice.length > 20)) problems.push(`${kind} of ${slug}: the row for "${row.says}" has neither a proof nor a reason`);
      }
    }
  }
  for (const r of table) if (!used.has(r)) problems.push(`${r.kind} of ${r.slug}: the row for "${r.says}" matches no live sentence (rewritten, retired or not listed on this boot)`);
  return { problems, toProve: [...toProve], found };
}
export async function runProofs(rows, cat) {
  const failures = [];
  for (const r of rows) {
    let verdict;
    try { verdict = await r.proof(cat); } catch (e) { verdict = `the proof could not be computed: ${e?.message || e}`; }
    if (verdict !== true) failures.push(`${r.kind} of ${r.slug}: "${r.says}" does not hold: ${verdict}`);
  }
  return failures;
}

// --- controls: the reader and the audit, before any server ---------------------
{
  const said = (t) => comparisonWords(t).length > 0;
  ok(["with a 20% volume discount vs. individual searches", "several queries at once are cheaper via multi-search", "research five questions together cheaply", "a fraction of the price of /api/tts", "a quarter of the flagship price", "half the price of the full tier", "10% off the total", "they validate inputs and cost less", "save 20% on fees", "for a lower-priced first look", "for less than the five cost apart", "under the /api/tts quote at every length", "The cheapest possible read"].every(said), "control: each comparison form the class has taken is read as one");
  ok(!["Run 2-5 web searches in one call for one flat price.", "the id it was saved under", "save a table as excel", "Venues under the open-interest floor are left out.", "a marker under the spot", "paced under the archive's hourly quota", "pricier tools return a self-correcting 409", "send moderation \"low\" for less strict filtering"].some(said), "control: a flat price, a saved file and a floor that is not a price are not comparisons");
  ok(sentencesOf("Reads a page. Try the cheaper extract first for static pages; for pixels use screenshot. Returns v1.2 text. ?url=https://example.com").length === 3, "control: a description is read sentence by sentence");
  const cat = catalogReader([{ slug: "one", price: "$0.009" }, { slug: "many", price: "$0.08" }, { slug: "quoted", price: "$0.005", quoted: true, fromUsd: 0.005, fromInputQuoteUsd: 0.006, quoteRange: { minUsd: 0.005, maxUsd: 0.12 } }]);
  const drifted = [{ kind: "description", slug: "many", text: "Run 2-5 searches in one call with a 20% volume discount vs. individual searches. Each query returns results." }];
  ok(auditComparisons(drifted, []).problems.length === 1 && /no registered proof/.test(auditComparisons(drifted, []).problems[0]), "control: the sentence that drifted, unregistered, fails the audit");
  const claimed = [{ kind: "description", slug: "many", says: "a 20% volume discount", proof: (c) => holds(milli(c.usd("many")) <= 5 * milli(c.usd("one")) * 0.8, "five singles at 20% off cost less than the bundle") }];
  const audited = auditComparisons(drifted, claimed);
  ok(audited.problems.length === 0 && audited.toProve.length === 1 && (await runProofs(audited.toProve, cat)).length === 1, "control: registered, its proof is computed from the prices and fails at today's ratio");
  ok((await runProofs([{ kind: "description", slug: "one", says: "x", proof: (c) => under(c, "one", "many") }], cat)).length === 0 && (await runProofs([{ kind: "description", slug: "one", says: "x", proof: (c) => under(c, "one", "gone") }], cat)).length === 1, "control: a true comparison passes, and one naming a tool the catalog lacks fails");
  ok(auditComparisons([{ kind: "description", slug: "many", text: "One flat price." }], claimed).problems.some((p) => /matches no live sentence/.test(p)), "control: a row whose sentence was rewritten fails");
  ok(auditComparisons(drifted, [{ kind: "description", slug: "many", says: "discount", notOurPrice: "short" }]).problems.some((p) => /neither a proof nor a reason/.test(p)), "control: a row needs a proof or a stated reason");
  ok(auditComparisons([{ kind: "phrase", slug: "many", text: "look up several topics at once; research five questions together cheaply" }], []).problems.length === 1, "control: a steering phrase list is read phrase by phrase");
  ok(cat.least("quoted") === 0.006 && fromPriceLabel(cat.row("quoted")) === "$0.006" && callPriceLabel(cat.row("quoted")) === "from $0.006" && fromUsdOf(cat.row("quoted")) === 0.005, "control: a row whose floor no request reaches is labeled from the quote of its smallest real body, and its 402 floor field is unchanged");
  ok(fromPriceLabel({ price: "$0.010", quoteRange: { minUsd: 0.003, maxUsd: 0.03 } }) === "$0.003" && leastServedUsdOf({ price: "$0.005", fromInputQuoteUsd: 0.5, quoteRange: { minUsd: 0.005, maxUsd: 0.12 } }) === 0.005 && leastServedUsdOf({ price: "$0.005", fromInputQuoteUsd: 0.004, quoteRange: { minUsd: 0.005, maxUsd: 0.12 } }) === 0.005, "control: a published quote outside the row's own range is not read, and a floor under list still labels the floor");
}

// --- site copy the rule covers, by page -----------------------------------------
// The skill pack bundle discount: every listed pack is priced by the rule the
// sentence states (scripts/pack-prices.js), so it is at or under its parts.
const packRule = async (cat) => {
  const { ALL_SKILL_PACKS } = await import("../src/skills.js");
  const listed = ALL_SKILL_PACKS.filter((p) => cat.has(`skill-${p.slug}`) && (p.toolSlugs || []).every((s) => cat.has(s)));
  if (listed.length < 20) return `only ${listed.length} packs are listed with every step`;
  const priceOf = (slug) => cat.row(slug).price;
  for (const p of listed) {
    const price = cat.usd(`skill-${p.slug}`), parts = packPartsUsd(p, priceOf);
    if (milli(price) !== milli(derivedPackPrice(p, priceOf))) return `skill-${p.slug} is listed at $${price}, the rule gives $${derivedPackPrice(p, priceOf)}`;
    if (milli(price) > milli(Math.ceil(parts * 1000 - 1e-9) / 1000)) return `skill-${p.slug} ($${price}) costs more than its parts ($${parts})`;
  }
  return true;
};
const PAGES = [
  { path: "/skills", says: `minus a ${Math.round(PACK_DISCOUNT * 100)}% bundle discount`, proof: packRule },
  { path: "/skills/trend-analysis", says: `less a ${Math.round(PACK_DISCOUNT * 100)}% bundle discount`, proof: packRule },
];

// --- the least a served request pays, for a row that publishes one ---------------
// slug -> the least quote over every body the tool serves, computed from the kit.
const LEAST_QUOTE = {
  tts: async () => { const { ttsQuoteUsd, TTS_TIERS } = await import("../src/tools/tts-kit.js"); let least = Infinity; for (let n = 1; n <= TTS_TIERS.tts.maxChars; n++) least = Math.min(least, ttsQuoteUsd("tts", n)); return least; },
  "tts-hd": async () => { const { ttsQuoteUsd, TTS_TIERS } = await import("../src/tools/tts-kit.js"); let least = Infinity; for (let n = 1; n <= TTS_TIERS["tts-hd"].maxChars; n++) least = Math.min(least, ttsQuoteUsd("tts-hd", n)); return least; },
};

const pageText = (html) => decodeEntities(stripTags(String(html || ""), " ")).replace(/\s+/g, " ");
const blockText = (html, cls) => { const m = new RegExp(`<p class="(?:ml-ph-[\\w-]+ )*${cls}"[^>]*>([\\s\\S]*?)</p\\s*>`, "i").exec(html); return m ? pageText(m[1]).trim() : ""; };

process.env.OPENROUTER_API_KEY ||= "test-key-never-used"; // the speech kit reads it at import; nothing is called
const srv = await bootServer({ stores: "price-comparisons", env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", KALSHI_TOOLS: "on", RUGCHECK_TOOLS: "on", FORM_INBOX: "on", FORM_INBOX_KEY: "3c".repeat(32), CREDITS_SALES: "on", COMPANIES_HOUSE_API_KEY: "offline-placeholder", BATCH_JOBS: "on", CONTRACTOR_REPORT: "on", OPENROUTER_API_KEY: "test-key-never-used", BATCH_DISCOUNT_BPS: "", BATCH_DISCOUNT_MIN_ITEMS: "", BATCH_MAX_ITEMS: "", REFERRAL_SLUGS: "" } });
try {
  const rows = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints || [];
  const cat = catalogReader(rows);
  ok(rows.length >= 400 && rows.some((r) => r.slug === "batch") && rows.some((r) => r.slug === "tts"), `the catalog is read with the switched families listed (${rows.length} tools)`);

  // 1 and 2. Every comparison sentence is on the table, and every row is live.
  const texts = rows.map((r) => ({ kind: "description", slug: r.slug, text: r.description }));
  for (const slug of PAGE_SUMMARY) {
    if (!cat.has(slug)) continue;
    const html = await (await fetch(`${srv.url}/tools/${slug}`)).text();
    const summary = [blockText(html, "tp-lead"), blockText(html, "tp-sub tp-about")].filter(Boolean).join(" ");
    ok(summary.length > 20, `/tools/${slug}: the page text is read`);
    texts.push({ kind: "pageSummary", slug, text: summary });
  }
  ok(Object.keys(TOOL_LINES).length > 300 && Object.keys(FIND_PHRASES).length > 100, `the tool lines and steering phrases are read (${Object.keys(TOOL_LINES).length}, ${Object.keys(FIND_PHRASES).length})`);
  for (const [slug, text] of Object.entries(TOOL_LINES)) texts.push({ kind: "line", slug, text });
  for (const [slug, text] of Object.entries(FIND_PHRASES)) texts.push({ kind: "phrase", slug, text });
  const { problems, toProve, found } = auditComparisons(texts, COMPARISONS);
  ok(found >= COMPARISONS.length, `comparison words are found in the live texts (${found} in ${texts.length} texts)`);
  ok(problems.length === 0, `every price comparison in a tool description, page summary, tool line and steering phrase is registered, and every row is live${problems.length ? `:\n  ${problems.join("\n  ")}` : ""}`);
  const failures = await runProofs(toProve, cat);
  ok(toProve.length >= 15 && failures.length === 0, `each of the ${toProve.length} registered comparisons holds at the live catalog prices${failures.length ? `:\n  ${failures.join("\n  ")}` : ""}`);
  // The sentences this class was found in do not come back under other words.
  const multi = cat.row("multi-search"), single = cat.row("search");
  ok(multi.description.startsWith("Run 2-5 web searches in one call for one flat price.") && single.description.includes("to run several queries in one call use multi-search") && toolLine(multi) === "Run 2-5 web searches in one call for one flat price.", "multi-search is described as one flat price, in its description, the search description and its directory line (its first sentence, which fits)");
  ok(milli(cat.usd("multi-search")) > 5 * milli(cat.usd("search")) * 0.8 ? comparisonWords(`${multi.description} ${toolLine(multi)} ${FIND_PHRASES["multi-search"]}`).length === 0 : true, `while five single searches cost less than the bundle, no multi-search text compares the two ($${cat.usd("multi-search")} against 5 x $${cat.usd("search")})`);

  // 3. The pages.
  for (const page of PAGES) {
    const r = await fetch(`${srv.url}${page.path}`);
    const text = pageText(await r.text());
    ok(r.status === 200 && text.includes(page.says), `${page.path} states "${page.says}" (${r.status})`);
    const verdict = await page.proof(cat).catch((e) => `the proof could not be computed: ${e?.message || e}`);
    ok(verdict === true, `${page.path}: "${page.says}" holds for every listed pack${verdict === true ? "" : `: ${verdict}`}`);
  }

  // 4. A "from" price is one a served request pays.
  const quoted = rows.filter((r) => r.quoted === true);
  ok(quoted.length >= 10, `the routes quoted per request are read (${quoted.length})`);
  const published = quoted.filter((r) => r.fromInputQuoteUsd !== undefined);
  ok(published.length === Object.keys(LEAST_QUOTE).length && published.every((r) => typeof LEAST_QUOTE[r.slug] === "function"), `every row that publishes a quote above its list floor has its least quote proved here (${published.map((r) => r.slug).join(", ")})`);
  for (const r of published) {
    const least = typeof LEAST_QUOTE[r.slug] === "function" ? await LEAST_QUOTE[r.slug]() : NaN;
    const list = usdOfPrice(r.price);
    ok(milli(least) === milli(r.fromInputQuoteUsd) && least > list && cat.least(r.slug) === r.fromInputQuoteUsd, `${r.slug}: the published quote is the least any served request pays ($${least} over every length, list floor ${r.price})`);
    const label = fromPriceLabel(r);
    ok(usdOfPrice(label) === r.fromInputQuoteUsd && callPriceLabel(r) === `from ${label}`, `${r.slug}: the label reads from ${label}, never the list floor`);
    // Every surface that prints the price prints that figure, and none prints "from" the floor.
    const floorForms = [...new Set([r.price, `$${list}`, `$${list.toFixed(2)}`])].map((p) => `from ${p}`);
    const stale = [], missing = [];
    for (const [path, want] of [[`/tools/${r.slug}`, `from ${label}/call`], [`/tools/${r.slug}.md`, `from ${label}`], ["/speech", `from ${label}`], ["/tools", `from ${label}`], ["/llms-full.txt", `| from ${label} |`], ["/openapi.json", `(from ${label}/call`], ["/openapi-full.json", `quoted per request from the body, from ${label}`]]) {
      const raw = await (await fetch(`${srv.url}${path}`)).text();
      const text = /\.(?:json|txt|md)$/.test(path) ? raw : pageText(raw);
      if (!text.includes(want)) missing.push(`${path} lacks "${want}"`);
      // A floor form counts only where the text is about this tool: on its own
      // pages anywhere, on a shared document beside its name or route.
      const near = path.startsWith(`/tools/${r.slug}`) ? [text] : [...text.matchAll(new RegExp(`(?:${r.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${r.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b(?!-))[^\\n]{0,80}`, "g"))].map((m) => m[0]);
      for (const f of floorForms) if (near.some((t) => new RegExp(`${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(t))) stale.push(`${path} prints "${f}"`);
    }
    ok(missing.length === 0, `${r.slug}: its page, its markdown, /speech, /tools, /llms-full.txt and both OpenAPI documents print from ${label}${missing.length ? ` (${missing.join("; ")})` : ""}`);
    ok(stale.length === 0, `${r.slug}: no surface prints "from" its list floor, a price no request pays${stale.length ? ` (${stale.join("; ")})` : ""}`);
  }
  // Every other quoted row: its "from" is its 402 floor, and it publishes a
  // real body (fromInput) for the keep-alive; scripts/test-quoted-from-price.js
  // reads the live 402s for those bodies on a paid boot.
  for (const r of quoted.filter((x) => x.fromInputQuoteUsd === undefined)) ok(cat.least(r.slug) === r.fromUsd && r.fromInput && typeof r.fromInput === "object", `${r.slug}: its from price is its range floor, with a published body`);
} finally { await srv.stop(); }

console.log(`\ntest-price-comparisons: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
