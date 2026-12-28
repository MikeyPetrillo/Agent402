// Bazaar listing copy guard: every curated description names a real catalog
// slug, fits the Bazaar's 500-char cap, reads as what+when (no internal
// cross-references the Bazaar reader cannot follow), no em dashes; the
// generic cap truncates at a sentence/word boundary, never mid-word "...".
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFile } from "node:fs/promises";
import { BAZAAR_DESCRIPTIONS, BAZAAR_DESCRIPTION_MAX, bazaarCapDescription, fitChallenge, INPUT_DESCRIPTION_SHORT, CHALLENGE_SHORT_DESCRIPTION_MAX, isExamplePointer, x402ServiceName, x402ServiceNames, SERVICE_NAME_MAX, catalogServiceNameFor } from "../src/payments.js";
import { RUGCHECK_SLUGS, rugcheckEnabled } from "../src/tools/solana-intel-kit.js";
import { JUDGE_TOOLS, judgeEnabled } from "../src/tools/judge-kit.js";
import { STOCK_SLUGS, stockToolServed } from "../src/tools/stock-provider.js";
import { KALSHI_SLUGS, kalshiToolsEnabled } from "../src/kalshi-switch.js";
import { oursMs } from "./lib/ours-clock.js";
import { fetchFullOpenapi } from "./lib/full-openapi.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

const res = await fetch(`${process.env.TARGET_URL || "http://127.0.0.1:3000"}/api/pricing`).then((r) => r.json()).catch(() => null);
const slugs = new Set((res?.endpoints || []).map((e) => e.slug));
ok(slugs.size > 400, `live catalog readable (${slugs.size} slugs) - boot the server or set TARGET_URL`);
console.log(`catalog read: token-brief ${slugs.has("token-brief") ? "listed" : "not listed"}`);
for (const [slug, text] of Object.entries(BAZAAR_DESCRIPTIONS)) {
  // A tool switched off on this boot keeps its copy for when it is listed again.
  const gatedOff = (!rugcheckEnabled() && RUGCHECK_SLUGS.has(slug)) || (!judgeEnabled() && JUDGE_TOOLS.some((t) => t.slug === slug)) || (STOCK_SLUGS.has(slug) && !stockToolServed(slug)) || (!kalshiToolsEnabled() && KALSHI_SLUGS.has(slug));
  ok(slugs.has(slug) || gatedOff, `curated description key "${slug}" is a real catalog slug`);
  ok(text.length <= BAZAAR_DESCRIPTION_MAX && text.length >= 120, `${slug}: ${text.length} chars (120..${BAZAAR_DESCRIPTION_MAX})`);
  ok(/Use it|use it|Use this/.test(text), `${slug}: says WHEN to use it`);
  ok(!text.includes("—"), `${slug}: no em dashes`);
  ok(!/untrustedContent|\/api\/|see also/i.test(text), `${slug}: no internal cross-references / schema jargon`);
}
// A route whose x402 offer is held to EVM chains (/api/pricing names its
// `networks`; src/rails.js x402EvmOnly) never claims any or every rail.
{
  const ANY_RAIL = /\b(?:any|every|all)\s+(?:payment\s+)?(?:rails?|chains?|networks?)\b/i;
  ok(ANY_RAIL.test("one fixed price on any payment rail") && !ANY_RAIL.test("one fixed price, not a per-second quote"), "control: the any-rail pattern reads the claim and not the fixed-price wording");
  const narrowed = (res?.endpoints || []).filter((e) => Array.isArray(e.networks) && e.networks.length);
  ok(narrowed.some((e) => e.slug === "v1-videos-clip"), `control: the EVM-only routes are read from /api/pricing (${narrowed.length}, v1-videos-clip among them)`);
  for (const e of narrowed) {
    const text = BAZAAR_DESCRIPTIONS[e.slug];
    if (text) ok(!ANY_RAIL.test(text), `${e.slug}: an EVM-only route's listing claims no "any rail" (${(ANY_RAIL.exec(text) || [""])[0] || "none"})`);
  }
}
// weather-risk-brief's listing says what it sells, beside its four-source credit.
{
  const listed = bazaarCapDescription(BAZAAR_DESCRIPTIONS["weather-risk-brief"] || "");
  ok(/0-100 risk score/.test(listed) && /Ranked/.test(listed) && /ECMWF is responsible/.test(listed), `weather-risk-brief: the listing names the score and the ranking and keeps the credit (${listed.slice(0, 80)})`);
}
// the flagships all have curated copy
for (const must of ["search", "answer", "extract", "render", "vin-decode", "geo-lookup", "hash", "sql-guard", "route-execute", "v1-chat-auto", "v1-embeddings", "image-ocr", "memory-write", "memory-read"]) ok(!!BAZAAR_DESCRIPTIONS[must], `flagship ${must} has curated Bazaar copy`);
// memory-read's listing: the catalog text is mostly query hints, so the
// curated copy says what a read returns and whose namespace it reads.
{
  const mr = BAZAAR_DESCRIPTIONS["memory-read"] || "";
  {
    const cutOpen = bazaarCapDescription("Pack runs 3 underlying tools (alpha-tool, beta-tool, gamma-tool, delta-tool); partial-success per step and more words here.", 70);
    const joiner = bazaarCapDescription("Price history for a coin between two times given as unix seconds or ISO dates, or as a number of days back from now with hourly points.", 82);
    ok(!/\b(and|or|with|of|the|to|for)\.$/i.test(joiner) && !/,\.$/.test(joiner), `a cut never ends on a joining word (${joiner})`);
    const eg = bazaarCapDescription("Lists every coin id with its symbol and name. Pass a platform (e.g. ethereum, solana, base, arbitrum, optimism) to filter results by chain and more.", 90);
    ok(!/\([^)]*$/.test(eg) && !/e\.g\.$/.test(eg), `a cut never ends on an abbreviation inside a bracket (${eg})`);
    ok(!/\([^)]*$/.test(cutOpen) && /tools\.$/.test(cutOpen), `a cut never leaves a bracket open (${cutOpen})`);
  }
  ok(bazaarCapDescription(mr) === mr && /paying wallet/.test(mr) && /omit it to list/.test(mr) && /own namespace by default/.test(mr) && /granted/.test(mr) && !/\?[a-z]+=/.test(mr), "memory-read: curated copy reads whole and names the key read, the key list, the payer's own namespace and a granted one");
}
// The cut runs in linear time: long runs of whitespace, separators or hints
// (100,000 characters each) are cut in well under the bound, where a pattern
// that rescans a run from each of its positions takes seconds.
{
  const N = 100_000, BOUND_MS = 250;
  const hostile = {
    spaces: " ".repeat(N), "spaces then an open hint": `a${" ".repeat(N)}(?x=1`, "spaces between words": `a${" ".repeat(N)}b`,
    "a hint then spaces": `word ?x=1${" ".repeat(N)}z`, "a sentence head then spaces": `Lorem ipsum dolor sit amet${" ".repeat(N)}x ?a=1`,
    "a sentence head then commas": `Lorem ipsum dolor sit amet${",".repeat(N)}x ?a=1`, "a head then a lead-in word run": `Lorem ipsum dolor sit amet${" via".repeat(N / 4)} ?a=1`,
    "open hints": "(?a=".repeat(N / 4), "hint keys": "?a=".repeat(N / 3), "sentence ends": ". ".repeat(N / 2) + "?a=1",
    "an attribution tail after spaces": `${" ".repeat(N)}This product uses the FRED(R) API but is not endorsed or certified by the Federal Reserve Bank of St. Louis.`,
  };
  for (const [name, text] of Object.entries(hostile)) {
    const t0 = oursMs();
    bazaarCapDescription(text);
    bazaarCapDescription(text, CHALLENGE_SHORT_DESCRIPTION_MAX);
    const ms = oursMs() - t0;
    ok(ms < BOUND_MS, `cap: ${name} (${text.length} chars) is cut in ${ms.toFixed(1)} ms (under ${BOUND_MS})`);
  }
}
// generic cap behaviour
const long = "A".repeat(298) + ". " + "B".repeat(600);
ok(bazaarCapDescription(long) === "A".repeat(298) + ".", "cap: truncates at the last sentence end under 500 (when it sits past the halfway mark)");
ok(bazaarCapDescription("Cryptographically secure randomness. ?bytes=1..1024 returns hex; or ?min=&max= returns a uniform integer; ?count=1..100.") === "Cryptographically secure randomness.", "cap: a trailing query-parameter hint is dropped from the Bazaar copy");
ok(bazaarCapDescription("Generate UUIDs. ?version=4 (default, random) or 7 (time-ordered), ?count=1..100.") === "Generate UUIDs.", "cap: ...whatever punctuation precedes it");
ok(bazaarCapDescription("A short sentence with no hint.") === "A short sentence with no hint.", "cap: text without a hint is untouched");
ok(bazaarCapDescription("Current time, optionally rendered in any IANA timezone via ?tz=America/New_York.") === "Current time, optionally rendered in any IANA timezone.", "cap: a preposition left dangling by the hint goes with it");
ok(bazaarCapDescription("Screens a page cheaply. Query params: ?url=, ?fullPage=true.") === "Screens a page cheaply.", "cap: a sentence that only introduces the hint goes with it");
ok(bazaarCapDescription("Tiny. " + "word ".repeat(200)).length <= 500 && !bazaarCapDescription("Tiny. " + "word ".repeat(200)).includes("..."), "cap: an early-only sentence end is not preferred over keeping text; falls back to a word boundary");
const words = "word ".repeat(200).trim();
const capped = bazaarCapDescription(words);
ok(capped.length <= BAZAAR_DESCRIPTION_MAX && capped.endsWith("word.") && !capped.includes("..."), `cap: word boundary + period, never mid-word '...' (${capped.length} chars)`);
ok(bazaarCapDescription("short") === "short" && bazaarCapDescription("") === "", "cap: short/empty untouched");
// A hint drops itself, not the sentences after it (the listing keeps what it says).
ok(bazaarCapDescription("Read from a store. ?key=k returns the value; omit key to list keys. Keys expire on their TTL. Reads your own store by default; add ?owner=0x1 to read a granted one.") === "Read from a store. Keys expire on their TTL. Reads your own store by default.",
  `cap: a sentence opening with a hint goes, later sentences stay, and a hint clause after a semicolon goes with its clause (got ${JSON.stringify(bazaarCapDescription("Read from a store. ?key=k returns the value; omit key to list keys. Keys expire on their TTL. Reads your own store by default; add ?owner=0x1 to read a granted one."))})`);
ok(bazaarCapDescription("Look up a MIME type by file extension (?ext=png) or extensions by MIME type (?type=image/png). Covers ~50 common types.") === "Look up a MIME type by file extension or extensions by MIME type. Covers ~50 common types.", "cap: a hint in parentheses is removed in place");
ok(bazaarCapDescription("Series data. ?id=GDPC1&units=pc1 This product is not endorsed by the Federal Reserve Bank of St. Louis.") === "Series data.", "cap: an abbreviation (St.) does not end a sentence, so no fragment is left behind");
ok(bazaarCapDescription("Series data. ?id=GDPC1&units=pc1. This product is not endorsed by the Federal Reserve Bank of St. Louis.") === "Series data. This product is not endorsed by the Federal Reserve Bank of St. Louis.", "cap: a hint that ends its own sentence goes alone, and the notice after it stays");
// The FRED terms require their notice on every surface that serves the data.
// No tool serves FRED data now (us-macro-series and the computed macro tools read
// the publishing agencies, src/tools/us-macro-series.js), so the set of FRED
// routes derived from code must be empty: the macro kit's functions that reach
// a FRED host, closed over the calls between them, and every tool whose
// handler calls one. No FRED attribution key is kept; a tool that reached
// FRED again would add its notice back with the terms.
{
  const { NVD_NOTICE, ATTRIBUTIONS } = await import("../src/data-attribution.js");
  const { MACRO_TOOLS } = await import("../src/tools/macro-kit.js");
  const { readdir } = await import("node:fs/promises");
  const FRED_HOST = /stlouisfed\.org/;
  const kitSrc = await readFile(new URL("../src/tools/macro-kit.js", import.meta.url), "utf8");
  const fns = new Map();
  for (const m of kitSrc.matchAll(/^(?:export )?(?:async )?function (\w+)\s*\(/gm)) {
    const close = kitSrc.indexOf("\n}\n", m.index);
    fns.set(m[1], kitSrc.slice(m.index, close < 0 ? undefined : close));
  }
  const reached = new Set(["FRED_BASE"]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of fns) {
      if (reached.has(name)) continue;
      if (FRED_HOST.test(body) || [...reached].some((r) => new RegExp(`\\b${r}\\b`).test(body.slice(body.indexOf("{"))))) { reached.add(name); grew = true; }
    }
  }
  ok(!/stlouisfed\.org/.test(kitSrc) && reached.size === 1 && ["fetchTreasuryYields", "fetchLatestYieldCurve", "treasuryYieldYear"].every((n) => !reached.has(n)), `no macro kit function reaches a FRED host (${[...reached].join(", ")})`);
  const callsFred = (t) => { const h = String(t.handler); return FRED_HOST.test(h) || [...reached].some((r) => new RegExp(`\\b${r}\\b`).test(h)); };
  const derived = MACRO_TOOLS.filter(callsFred).map((t) => t.slug).sort();
  const marked = MACRO_TOOLS.filter((t) => t.attribution === "fred").map((t) => t.slug).sort();
  ok(derived.length === 0 && marked.length === 0, `no tool reaches FRED or carries attribution "fred" (derived ${derived.join(",") || "none"}; marked ${marked.join(",") || "none"})`);
  const otherKits = [];
  for (const file of await readdir(new URL("../src/tools/", import.meta.url))) {
    if (!file.endsWith(".js") || file === "macro-kit.js") continue;
    if (FRED_HOST.test(await readFile(new URL(`../src/tools/${file}`, import.meta.url), "utf8"))) otherKits.push(file);
  }
  ok(otherKits.length === 0, `no other kit calls a FRED host directly (${otherKits.join(", ") || "none"})`);
  ok(!("fred" in ATTRIBUTIONS), "no FRED attribution key is kept: a tool that reaches FRED again adds its notice back with its terms");
  // The cut keeps a trailing attribution sentence for any route: the text
  // before it is shortened at a sentence end, and the notice is never cut.
  const lead = "A first sentence about the data that runs on for a while. A second sentence that adds detail and runs on further than the cut allows here.";
  const kept = bazaarCapDescription(`${lead} ${NVD_NOTICE}`, 94 + NVD_NOTICE.length);
  ok(kept === `A first sentence about the data that runs on for a while. ${NVD_NOTICE}`, `cut: a trailing attribution sentence stays whole and the text before it is cut at a sentence (got ${JSON.stringify(kept)})`);
  ok(bazaarCapDescription(`${lead} Not the notice.`, 94 + NVD_NOTICE.length).endsWith("allows here.") === false, "cut: text without an attribution tail is cut as before");
}
// Every source whose terms require an attribution (src/data-attribution.js):
// the set is read from code, the tools' `attribution` marks across every kit
// and the tools each skill pack runs, never from which text already carries a
// sentence. A marked tool's catalog text, its curated copy (if any) and its
// listing at both cuts end with its sentence; a pack's do the same with the
// sentences of every source its tools serve; and text that ends with a
// sentence belongs to a tool marked with it.
{
  const { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, attributionTailOf } = await import("../src/data-attribution.js");
  const { readdir } = await import("node:fs/promises");
  const { buildSkillTools } = await import("../src/tools/skill-runner.js");
  const { SKILL_PACKS } = await import("../src/skills.js");
  const SENTENCES = Object.values(ATTRIBUTIONS);
  const tools = new Map();
  for (const file of (await readdir(new URL("../src/tools/", import.meta.url))).filter((f) => f.endsWith(".js") && !/-worker\.js$/.test(f)).sort()) {
    const mod = await import(new URL(`../src/tools/${file}`, import.meta.url));
    for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && typeof t.description === "string" && !tools.has(t.slug)) tools.set(t.slug, t);
  }
  const live = new Map((res?.endpoints || []).map((e) => [e.slug, e]));
  const listingEnds = (slug, text, want) => {
    const listed = bazaarCapDescription(BAZAAR_DESCRIPTIONS[slug] || text);
    const cut = bazaarCapDescription(listed, CHALLENGE_SHORT_DESCRIPTION_MAX);
    const keeps = (x) => { const tail = attributionTailOf(x) || ""; return want.every((w) => tail.includes(w)) && x.endsWith(want[want.length - 1]); };
    return { ok: keeps(listed) && keeps(cut) && cut.length <= CHALLENGE_SHORT_DESCRIPTION_MAX, listed, cut };
  };
  const bySource = {};
  const unknownKeys = [], unmarkedTails = [], midText = [];
  for (const t of tools.values()) {
    const tail = attributionTailOf(t.description);
    for (const sentence of SENTENCES) if (t.description.includes(sentence) && !(tail || "").includes(sentence)) midText.push(t.slug);
    if (t.attribution === undefined) { if (tail) unmarkedTails.push(t.slug); continue; }
    const want = ATTRIBUTIONS[t.attribution];
    if (!want) { unknownKeys.push(`${t.slug}=${t.attribution}`); continue; }
    (bySource[t.attribution] ||= []).push(t.slug);
    ok(tail === want, `${t.slug}: the catalog text ends with the ${t.attribution} attribution`);
    if (BAZAAR_DESCRIPTIONS[t.slug]) ok(attributionTailOf(BAZAAR_DESCRIPTIONS[t.slug]) === want, `${t.slug}: the curated listing copy ends with the ${t.attribution} attribution`);
    const r = listingEnds(t.slug, t.description, [want]);
    ok(r.ok, `${t.slug}: the listing keeps the ${t.attribution} attribution at both cuts (${r.listed.length} / ${r.cut.length} chars)`);
    const e = live.get(t.slug);
    ok(!e || attributionTailOf(String(e.description || "")) === want, `${t.slug}: the live catalog text ends with the ${t.attribution} attribution`);
  }
  ok(unknownKeys.length === 0, `every tool attribution names a known source (${unknownKeys.join(", ") || "none unknown"})`);
  ok(unmarkedTails.length === 0, `text that ends with an attribution belongs to a tool marked with that source (${unmarkedTails.join(", ") || "none unmarked"})`);
  ok(midText.length === 0, `no attribution sentence sits anywhere but the end of a description (${midText.join(", ") || "none"})`);
  const counts = Object.fromEntries(Object.keys(ATTRIBUTIONS).map((k) => [k, (bySource[k] || []).length]));
  // "fred" stays a known source with no tool serving it (see the FRED block above).
  ok(Object.entries(counts).every(([k, n]) => k === "fred" ? n === 0 : n > 0), `every source is marked on the tools that serve it (${JSON.stringify(counts)})`);
  // Floors read from the catalog, not typed: a tool whose published example
  // answer names a source in its \`source\` field is marked with that source,
  // so a retirement lowers the floor and a lost mark fails.
  const exampleSources = (t) => { const o = t.discovery?.output?.example ?? t.discovery?.output; const s = o && typeof o === "object" ? (o.source ?? o.sources) : undefined; return (Array.isArray(s) ? s : [s]).filter((x) => typeof x === "string").map((x) => x.toLowerCase()); };
  for (const k of Object.keys(ATTRIBUTIONS)) {
    const named = [...tools.values()].filter((t) => exampleSources(t).includes(k)).map((t) => t.slug);
    const unmarked = named.filter((s) => tools.get(s).attribution !== k);
    ok(unmarked.length === 0 && counts[k] >= named.length, `${k}: every tool whose published example names the source is marked with it (${named.length} named, ${counts[k]} marked${unmarked.length ? `; unmarked ${unmarked.join(",")}` : ""})`);
  }
  // The longest credited texts: at both cuts the text before the credit is the
  // catalog text up to one of its own sentence ends, never a clause cut short
  // with a period put after it.
  for (const slug of ["coin-market-chart-range", "exchange-tickers", "exchange-rates", "coin-profile"]) {
    const t = tools.get(slug);
    const want = ATTRIBUTIONS[t?.attribution];
    const r = listingEnds(slug, t?.description || "", [want]);
    const whole = (x) => { const lead = x.slice(0, x.length - want.length).trim(); return lead.length > 0 && /[.!?]$/.test(lead) && t.description.startsWith(`${lead} `); };
    ok(!!t && !!want && r.ok && whole(r.listed) && whole(r.cut), `${slug}: both cuts end the text before the credit at a whole sentence (${JSON.stringify(r.cut.slice(-(want.length + 40)))})`);
  }
  // Skill packs: the sources of the tools each pack runs, in pack order.
  const catalog = Object.fromEntries([...tools.values()].map((t) => [t.route, t]));
  const packTools = new Map(buildSkillTools({ getCatalog: () => catalog }).map((t) => [t.slug, t]));
  let packsWithSources = 0;
  for (const pack of SKILL_PACKS) {
    const keys = [...new Set(pack.toolSlugs.map((s) => tools.get(s)?.attribution).filter(Boolean))];
    const def = packTools.get(`skill-${pack.slug}`);
    const tail = attributionTailOf(def?.description || "") || "";
    if (!keys.length) { ok(!tail, `skill-${pack.slug}: no tool it runs needs an attribution, and its text carries none`); continue; }
    packsWithSources++;
    // A combined key's sentence holds a shorter key's (open-meteo-cams holds
    // open-meteo's): the pack carries the longer one only, once.
    // Two combined Open-Meteo keys (open-meteo-c3s and open-meteo-ecmwf) share
    // the Open-Meteo sentence: it is printed once, before each key's own part.
    const all = keys.map((k) => ATTRIBUTIONS[k]);
    const lead = `${OPEN_METEO_ATTRIBUTION} `;
    const want = all.filter((x) => !all.some((y) => y !== x && y.includes(x))).map((x, i, a) => (x.startsWith(lead) && a.slice(0, i).some((y) => y.startsWith(lead)) ? x.slice(lead.length) : x));
    ok(!/Open-Meteo\.com \(CC BY 4\.0\)\..*Open-Meteo\.com \(CC BY 4\.0\)\./.test(tail), `skill-${pack.slug}: no attribution sentence is repeated`);
    ok(want.every((w) => tail.includes(w)) && tail.length === want.join(" ").length, `skill-${pack.slug}: the pack text ends with the ${keys.join(" + ")} attribution`);
    const r = listingEnds(def.slug, def.description, want);
    ok(r.ok, `skill-${pack.slug}: the listing keeps the ${keys.join(" + ")} attribution at both cuts (${r.listed.length} / ${r.cut.length} chars)`);
    const e = live.get(def.slug);
    ok(!e || attributionTailOf(String(e.description || "")) === tail, `skill-${pack.slug}: the live catalog text ends with the same attribution`);
  }
  ok(packsWithSources >= 10, `the packs whose tools need an attribution are read from their steps (${packsWithSources})`);
  // The cut keeps a run of two sentences whole, as a two-source pack needs.
  const two = `${ATTRIBUTIONS.nvd} ${ATTRIBUTIONS.coingecko}`;
  const kept2 = bazaarCapDescription(`${lead2()} ${two}`, CHALLENGE_SHORT_DESCRIPTION_MAX);
  ok(kept2.endsWith(two) && kept2.length <= CHALLENGE_SHORT_DESCRIPTION_MAX && attributionTailOf(kept2) === two, `cut: a run of two attribution sentences stays whole (got ${JSON.stringify(kept2.slice(-80))})`);
  function lead2() { return "A first sentence about the data that runs on for a while. ".repeat(8).trim(); }
  // Over the 402 budget, a listing that ends with an attribution cuts its lead
  // further before it gives up its sample output, and keeps the sentence.
  const declare = (bl) => ({ bazaar: { info: { input: bl.input, output: bl.output } } });
  const block = { input: { q: "x" }, output: { type: "json", example: { rows: [1, 2, 3, 4, 5, 6, 7, 8] } } };
  const text = `${lead2()} ${ATTRIBUTIONS.coingecko}`;
  const short = bazaarCapDescription(text, CHALLENGE_SHORT_DESCRIPTION_MAX);
  const budget = JSON.stringify(declare(block)).length + short.length - 40;
  const f = fitChallenge(block, text, declare, budget);
  ok(f.trimmed.includes("description-lead") && !isExamplePointer(f.slim.output.example) && f.description.endsWith(ATTRIBUTIONS.coingecko) && f.bytes <= budget,
    `budget: an attributed listing shortens its lead, keeps the sentence and its sample output (${f.trimmed.join()}; ${f.description.length} chars)`);
  const tight = fitChallenge(block, text, declare, JSON.stringify(declare(block)).length + 60);
  ok(isExamplePointer(tight.slim.output.example) && tight.description.endsWith(ATTRIBUTIONS.coingecko), "budget: with no room for a lead the sample output gives way and the sentence stays");
}
{
  const { bazaarTagsFor, BAZAAR_ICON_PATH } = await import("../src/payments.js");
  ok(JSON.stringify(bazaarTagsFor({ category: "time", tags: ["schedule"], slug: "cron-next" })) === JSON.stringify(["time", "schedule", "cron-next", "agents", "x402"]), "tags: category, own tags, then the slug, and a filler only when those run out");
  ok(JSON.stringify(bazaarTagsFor({ category: "skill-pack", tags: ["workflow", "fixed-income-desk"], slug: "skill-fixed-income-desk" })) === JSON.stringify(["skill-pack", "workflow", "fixed-income-desk", "agents", "x402"]), "tags: a slug that holds an existing tag (skill-fixed-income-desk beside fixed-income-desk) is not repeated");
  ok(!bazaarTagsFor({ category: "crypto", tags: ["price", "spot"], slug: "price-coingecko" }).includes("price-coingecko"), "tags: a slug that is a tag plus the data source's name is not repeated");
  ok(bazaarTagsFor({ category: "math", tags: ["percent"], slug: "percentage" }).includes("percentage"), "tags: a tag inside a slug's word (percent in percentage) is not a repeat");
  ok(bazaarTagsFor({ category: "web", tags: ["a", "b", "c", "d", "e"], slug: "s" }).length === 5, "tags: at most five");
  ok(/\.(?:png|jpe?g|webp|gif)$/.test(BAZAAR_ICON_PATH), `icon: the listing icon path names a format the Bazaar lists (${BAZAAR_ICON_PATH})`);
}
// The per-route 402 budget: under it nothing changes; over it the route gives
// up input descriptions first, then description length, then its sample output.
{
  const declare = (b) => ({ bazaar: { info: { input: b.input, output: b.output }, schema: { input: b.inputSchema } } });
  const long = "A long description sentence about the tool. ".repeat(20).trim();
  const block = {
    input: { values: [1, 2, 3] },
    inputSchema: { properties: { values: { type: "array", description: "x".repeat(400) }, horizon: { type: "number", description: "y".repeat(400) } } },
    output: { type: "json", example: { forecast: Array.from({ length: 40 }, (_, i) => ({ step: i, point: i * 1.5 })) }, schema: { type: "object" } },
  };
  const withShort = (b) => ({ ...b, inputSchema: { properties: Object.fromEntries(Object.entries(b.inputSchema.properties).map(([k, p]) => [k, { ...p, description: p.description.slice(0, INPUT_DESCRIPTION_SHORT) }])) } });
  const roomy = fitChallenge(block, long, declare, 1_000_000);
  ok(roomy.trimmed.length === 0 && roomy.slim === block && roomy.description === long, "budget: a route under it keeps its block and description untouched");
  const one = fitChallenge(block, long, declare, JSON.stringify(declare(block)).length + long.length - 100);
  ok(one.trimmed.join() === "input-descriptions-short" && one.slim.inputSchema.properties.values.description.length <= INPUT_DESCRIPTION_SHORT && one.slim.inputSchema.properties.values.description.length > 0 && one.slim.inputSchema.properties.values.type === "array" && one.slim.output.example === block.output.example && one.description === long,
    `budget: the input side gives way first, its descriptions cut short before they go; the description, names, types and the sample output stay (${one.trimmed.join()})`);
  const two = fitChallenge(block, long, declare, JSON.stringify(declare(withShort(block))).length + long.length - 20);
  ok(two.trimmed.join() === "input-descriptions-short,input-descriptions" && !JSON.stringify(two.slim.inputSchema).includes("xxxx") && two.slim.output.example === block.output.example && two.description === long,
    `budget: past the short descriptions they go (${two.trimmed.join()})`);
  {
    const bounded = { input: { q: "a" }, inputSchema: { type: "object", properties: { q: { type: "string", maxLength: 81, enum: ["a", "b"], default: "a".repeat(200), description: "z".repeat(300) } } }, output: { type: "json", example: { ok: true } } };
    const typesOnlySize = JSON.stringify(declare({ ...bounded, inputSchema: { type: "object", properties: { q: { type: "string", maxLength: 81, enum: ["a", "b"] } } } })).length + 5;
    const kept = fitChallenge(bounded, "short", declare, typesOnlySize);
    ok(kept.trimmed.includes("input-types-only") && !("default" in kept.slim.inputSchema.properties.q) && kept.slim.inputSchema.properties.q.maxLength === 81 && JSON.stringify(kept.slim.inputSchema.properties.q.enum) === '["a","b"]' && kept.slim.inputSchema.type === "object" && !kept.trimmed.includes("input-types-bare"),
      `budget: past the descriptions a field keeps its bounds (enum, lengths) before they go (${kept.trimmed.join()})`);
    const noType = fitChallenge({ ...bounded, inputSchema: { properties: bounded.inputSchema.properties } }, "short", declare, 10);
    ok(!("type" in noType.slim.inputSchema), "budget: the types-only cut adds no type the schema did not have");
    const { shortInputDescription } = await import("../src/payments.js");
    ok(shortInputDescription("Optional target time, 4-14 digits (YYYY, YYYYMM, YYYYMMDD, ... up to YYYYMMDDhhmmss) - returns the snapshot closest to it") === "Optional target time, 4-14 digits" && shortInputDescription("Domain to evaluate (e.g. example.com or suspicious-bank-login.com)") === "Domain to evaluate" && shortInputDescription("short one") === "short one",
      "budget: a short description ends on a clause and never leaves an aside open");
  }
  const all = fitChallenge(block, long, declare, 200);
  ok(all.trimmed.join() === "input-descriptions-short,input-descriptions,input-types-only,description,output-example" && all.description.length <= CHALLENGE_SHORT_DESCRIPTION_MAX && isExamplePointer(all.slim.output.example) && all.slim.output.schema === undefined && all.slim.inputSchema.properties.values.type === "array",
    "budget: input detail goes before the description and the sample output, which go last (the pointer takes the output schema with it)");
  // A cut description takes back the room the listing has left at the end: a
  // listing a few bytes over keeps all but those bytes' worth of its text (not
  // the fixed short cut), and one whose sample output became the pointer
  // regrows into the room the sample left.
  {
    const bare = { input: { q: "x" }, output: { type: "json", example: { ok: true } } };
    const sentences = Array.from({ length: 9 }, (_, i) => `Sentence number ${i} says what the tool does.`).join(" ");
    const near = fitChallenge(bare, sentences, declare, JSON.stringify(declare(bare)).length + sentences.length - 5);
    ok(near.description.length > CHALLENGE_SHORT_DESCRIPTION_MAX && near.description.length >= sentences.length - 60 && near.bytes <= JSON.stringify(declare(bare)).length + sentences.length - 5 && !isExamplePointer(near.slim.output.example),
      `budget: a listing a few bytes over keeps nearly all its description (${near.description.length} of ${sentences.length} chars)`);
    const heavy = { input: { q: "x" }, output: { type: "json", example: { rows: Array.from({ length: 80 }, (_, i) => ({ i })) } } };
    const budget = JSON.stringify(declare({ ...heavy, output: { type: "json", example: { truncated: true, note: "full example: /openapi-full.json" } } })).length + sentences.length + 10;
    const regrown = fitChallenge(heavy, sentences, declare, budget);
    ok(isExamplePointer(regrown.slim.output.example) && regrown.description === sentences && regrown.bytes <= budget,
      `budget: after the sample output gives way the description regrows into the room it left (${regrown.description.length} of ${sentences.length} chars)`);
  }
  // The input side gives way before the description is cut, and the cut can
  // free more room than the input needed (text-hygiene: a 499-character
  // description cut at a sentence left its "text" field with no description).
  // Once the description is cut and regrown, the input takes back what now
  // fits; the description is never shortened for it and the budget holds.
  {
    const lead = "Cleans a raw text dump so an agent can read it: strips control characters, folds runs of spaces and blank lines, repairs common mojibake, normalizes quotes and dashes, and removes zero-width and bidi marks. It reports what it changed, field by field, so nothing is silently rewritten.";
    const description = `${lead} Returns the cleaned text with counts per fix, the bytes before and after, and a list of the classes of change it made, in the order it made them, for a caller that keeps a record of every edit.`;
    const fieldText = "The raw text dump to clean (max 500KB)";
    const shaped = (field) => ({ input: { text: "Caf\u00c3\u00a9  menu" }, inputSchema: { type: "object", properties: { text: field }, required: ["text"] }, output: { type: "json", example: { text: "Cafe menu", fixes: { mojibake: 1 } } } });
    const withField = shaped({ type: "string", description: fieldText });
    const plainField = shaped({ type: "string" });
    const bareBytes = JSON.stringify(declare(plainField)).length;
    ok(description.length <= BAZAAR_DESCRIPTION_MAX && description.length > CHALLENGE_SHORT_DESCRIPTION_MAX, `restore: the shape's description is a full listing text over the short cut (${description.length} chars)`);
    // Over by one byte with the field's description dropped: the description is cut, then regrows to its first sentences.
    const max = bareBytes + description.length - 1;
    const freed = fitChallenge(withField, description, declare, max);
    const without = fitChallenge(plainField, description, declare, max);
    ok(freed.slim.inputSchema.properties.text.description === fieldText && freed.trimmed.join() === "description" && freed.bytes <= max,
      `restore: a description cut that frees room gives the field its description back, inside the budget (${freed.trimmed.join()}; ${freed.bytes} of ${max} bytes)`);
    ok(freed.description === without.description && freed.description === lead,
      `restore: the description is the one a listing with no field description gets, never shorter for the restore (${freed.description.length} chars)`);
    // Control: the cut frees less room than the field's description needs, so it stays dropped.
    const tight = bareBytes + lead.length + 20;
    const kept = fitChallenge(withField, description, declare, tight);
    const keptWithout = fitChallenge(plainField, description, declare, tight);
    ok(!("description" in kept.slim.inputSchema.properties.text) && kept.trimmed.includes("input-descriptions") && kept.bytes <= tight && kept.description === keptWithout.description,
      `restore: where giving it back would overflow, the field's description stays dropped and the description is unchanged (${kept.trimmed.join()}; ${kept.bytes} of ${tight} bytes)`);
  }
  // A tool's own sample output can carry a "truncated" field (a paged list): it is still trimmed.
  const paged = { ...block, output: { type: "json", example: { truncated: true, results: Array.from({ length: 60 }, (_, i) => ({ id: i })) } } };
  ok(isExamplePointer(fitChallenge(paged, "short", declare, 200).slim.output.example), "budget: a sample output with its own truncated field is still replaced by the pointer");
  // A long string in the input example (an inline image) gives way last; short fields stay.
  const inline = { input: { prompt: "an apple", image: "data:image/png;base64," + "A".repeat(1200) }, output: { type: "json", example: { ok: true } } };
  const fitInline = fitChallenge(inline, "short", declare, 300);
  ok(fitInline.trimmed.includes("input-example-strings") && fitInline.slim.input.prompt === "an apple" && fitInline.slim.input.image.length < 100 && /openapi/.test(fitInline.slim.input.image),
    "budget: a long input example string becomes a pointer to /openapi.json, and short fields stay");
  ok(fitChallenge(null, "short", declare, 10).slim === null, "budget: a route with no discovery block only shortens its description");
  // descriptionFirst (the typed-judgment kits): past the input descriptions the
  // sample output points to /openapi.json before the input's types-only cut or
  // the description; a block that fits once the output is a pointer keeps both.
  {
    const enumBlock = { ...block, inputSchema: { properties: { model: { type: "string", enum: ["a", "b"], description: "z".repeat(300) } } } };
    const noOut = JSON.stringify(declare({ ...enumBlock, inputSchema: { properties: { model: { type: "string", enum: ["a", "b"] } } }, output: { type: "json", example: { truncated: true, note: "full example: /openapi-full.json" } } })).length;
    const df = fitChallenge(enumBlock, long, declare, noOut + long.length, { descriptionFirst: true });
    ok(df.trimmed.join() === "input-descriptions-short,input-descriptions,output-example" && df.description === long && JSON.stringify(df.slim.inputSchema.properties.model.enum) === '["a","b"]' && isExamplePointer(df.slim.output.example),
      `budget: descriptionFirst gives the sample output up before the input enum and the description (got ${df.trimmed.join()})`);
    // Without descriptionFirst, a budget the bare input meets beside the real
    // sample keeps the sample and loses the enum; descriptionFirst gives the
    // sample up instead.
    const bareReal = JSON.stringify(declare({ ...enumBlock, inputSchema: { properties: { model: { type: "string" } } } })).length + long.length;
    const plain = fitChallenge(enumBlock, long, declare, bareReal);
    ok(plain.trimmed.includes("input-types-bare") && !isExamplePointer(plain.slim.output.example) && plain.slim.inputSchema.properties.model.enum === undefined, `budget: without descriptionFirst the input's bounds go before the sample output (got ${plain.trimmed.join()})`);
    const dfBare = fitChallenge(enumBlock, long, declare, bareReal, { descriptionFirst: true });
    ok(isExamplePointer(dfBare.slim.output.example) && JSON.stringify(dfBare.slim.inputSchema.properties.model.enum) === '["a","b"]', `budget: with descriptionFirst the same budget keeps the enum and points the sample (got ${dfBare.trimmed.join()})`);
    // Once the sample output is the pointer anyway, the input is fitted again
    // to the room the pointer leaves: it keeps every detail that fits.
    const refit = fitChallenge(enumBlock, long, declare, noOut + long.length);
    ok(isExamplePointer(refit.slim.output.example) && refit.trimmed.join() === "input-descriptions-short,input-descriptions,output-example" && JSON.stringify(refit.slim.inputSchema.properties.model.enum) === '["a","b"]' && refit.description === long && refit.bytes <= noOut + long.length,
      `budget: a sample that became the pointer gives the input back the room it held (got ${refit.trimmed.join()})`);
    const short1 = JSON.stringify(declare({ ...enumBlock, inputSchema: { properties: { model: { type: "string", enum: ["a", "b"], description: "z".repeat(INPUT_DESCRIPTION_SHORT) } } }, output: { type: "json", example: { truncated: true, note: "full example: /openapi-full.json" } } })).length + long.length;
    const refitShort = fitChallenge(enumBlock, long, declare, short1);
    ok(isExamplePointer(refitShort.slim.output.example) && refitShort.trimmed.join() === "input-descriptions-short,output-example" && refitShort.slim.inputSchema.properties.model.description.length > 0, `budget: and keeps the input descriptions cut short when those fit (got ${refitShort.trimmed.join()})`);
    const roomyDf = fitChallenge(enumBlock, long, declare, 1_000_000, { descriptionFirst: true });
    ok(roomyDf.trimmed.length === 0 && roomyDf.slim.output.example === block.output.example, "budget: descriptionFirst under the budget keeps the real sample output");
  }
}
const live = (res?.endpoints || []).map((e) => e.description || "");
ok(live.length > 0, "catalog descriptions readable");
// The x402 serviceName: printable ASCII, at most SERVICE_NAME_MAX (the
// protocol's ResourceInfoSchema ceiling), and a cut name ends on a whole
// clause: no bracket left open, no dangling separator or connective.
{
  const { ResourceInfoSchema } = await import("@x402/core/schemas");
  ok(SERVICE_NAME_MAX === 32, `serviceName ceiling matches ResourceInfoSchema (got ${SERVICE_NAME_MAX})`);
  ok(x402ServiceName("Chat completions - metered (pay what the call costs)") === "Chat completions - metered", `the metered chat name ends on a whole clause (got ${JSON.stringify(x402ServiceName("Chat completions - metered (pay what the call costs)"))})`);
  ok(x402ServiceName("EDGAR company lookup (ticker \u2192 CIK)") === "EDGAR company lookup", "an arrow is normalized and the open aside dropped");
  ok(x402ServiceName("Short name (with aside)") === "Short name (with aside)", "a name under the ceiling is kept whole");
  ok(x402ServiceName("Alpha beta gamma delta epsilon zeta") === "Alpha beta gamma delta epsilon", "a cut on a word boundary keeps whole words");
  ok(x402ServiceName("Weather forecast and air quality for any city") === "Weather forecast and air quality", "a cut that ends on a word end keeps the word");
  ok(x402ServiceName("SQL statement guard with signed verdict") === "SQL statement guard", "a cut inside a clause backs off to its last connective");
  ok(x402ServiceName("Rate a call you paid for") === "Rate a call you paid for", "a name under the ceiling ending on a connective is kept whole");
  ok(x402ServiceName("") === "Agent402.tools" && x402ServiceName("\u2603") === "Agent402.tools", "an empty or non-ASCII-only name falls back to the host name");
  const unbalanced = (s) => { let d = 0; for (const c of s) { if (c === "(") d++; else if (c === ")") d = Math.max(0, d - 1); } return d !== 0; };
  const names = (res?.endpoints || []).map((e) => e.name).filter((n) => typeof n === "string" && n.trim());
  ok(names.length > 400, `catalog names readable (${names.length})`);
  const catalogNames = x402ServiceNames(names);
  let bad = [];
  for (const n of names) {
    const sn = catalogNames.get(n);
    if (!ResourceInfoSchema.safeParse({ url: "https://x.test/a", serviceName: sn }).success) { bad.push(`${n} -> ${sn}`); continue; }
    if (sn.length === n.trim().length) continue; // kept whole: the tool's own name
    if (unbalanced(sn) || /[\s\-,:;/&+|]$/.test(sn) || /\s(and|or|of|for|to|the|a|an|with|by|in|on)$/i.test(sn)) bad.push(`${n} -> ${sn}`);
  }
  ok(bad.length === 0, `every catalog serviceName is valid and ends on a whole clause (${bad.length} not: ${bad.slice(0, 5).join(" | ")})`);
  // NO NEW COLLISIONS. The cut before the whole-clause rule (frozen here):
  // two catalog names it told apart must still read apart, so a tier family
  // keeps its tier word ("Gemini generateContent nano").
  const oldCut = (raw) => {
    const clean = String(raw).replace(/[\u2192\u2794\u27a1]/g, "->").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
    if (!clean) return "Agent402.tools";
    if (clean.length <= 32) return clean;
    return clean.slice(0, 32).replace(/\s+\S*$/, "").trim() || clean.slice(0, 32);
  };
  const uniq = [...new Set(names)];
  const merged = [];
  const byNew = new Map();
  for (const n of uniq) { const k = catalogNames.get(n); byNew.set(k, [...(byNew.get(k) || []), n]); }
  for (const [k, group] of byNew) {
    const olds = new Set(group.map(oldCut));
    if (olds.size > 1) merged.push(`${k} <- ${group.join(" / ")}`);
  }
  ok(merged.length === 0, `no two catalog entries the old serviceNames kept apart share a new one (${merged.length}: ${merged.slice(0, 3).join(" | ")})`);
  const gem = ["nano", "auto", "base", "pro", "premium", "metered"].map((t) => `Gemini generateContent (${t} tier)`);
  const gemMap = x402ServiceNames(gem);
  ok(gemMap.get(gem[0]) === "Gemini generateContent nano" && new Set(gem.map((g) => gemMap.get(g))).size === gem.length, `a tier family keeps its tier word (got ${JSON.stringify(gem.map((g) => gemMap.get(g)))})`);
  // A tag is the tool's own words: a hyphenated word is never split, and a
  // capitalized modifier never leaves the noun it modifies, so no listing
  // carries a vendor word its own name does not attach to it.
  const pair = x402ServiceNames(["Image generation", "Image generation (OpenAI-compatible)"]);
  ok(pair.get("Image generation") === "Image generation" && pair.get("Image generation (OpenAI-compatible)") === "Image OpenAI-compatible", `a hyphenated tag stays whole and the cut gives way (got ${JSON.stringify([...pair.values()])})`);
  const stt = x402ServiceNames(["Speech-to-text", "Speech-to-text (OpenAI transcription wire)"]);
  ok(stt.get("Speech-to-text") === "Speech-to-text" && !/OpenAI$/.test(stt.get("Speech-to-text (OpenAI transcription wire)")) && stt.get("Speech-to-text (OpenAI transcription wire)") !== "Speech-to-text", `a capitalized modifier is not a tag on its own (got ${JSON.stringify([...stt.values()])})`);
  // Only a name that still collides is tagged: a sibling told apart by its own
  // lead word is tagged, and the other keeps the shared cut.
  const dd = ["Company due-diligence dossier (grounded, cited)", "Company due-diligence dossier - MAX (exhaustive)"];
  const ddMap = x402ServiceNames(dd);
  ok(ddMap.get(dd[0]) === "Company due-diligence dossier" && /MAX$/.test(ddMap.get(dd[1])), `a name whose sibling is told apart keeps its cut untagged (got ${JSON.stringify(dd.map((d) => ddMap.get(d)))})`);
  const tr = ["Token & contract risk report (on-chain evidence)", "Token & contract risk report - PRO (static scan + reputation)"];
  const trMap = x402ServiceNames(tr);
  ok(trMap.get(tr[0]) === "Token & contract risk report" && trMap.get(tr[1]) === "Token & contract risk report PRO", `and so does the token risk report (got ${JSON.stringify(tr.map((d) => trMap.get(d)))})`);
  // A cut that enters a clause after a comma drops back to the comma.
  const li = "LinkedIn article, ready to publish (research + copy + sized images)";
  ok(x402ServiceName(li) === "LinkedIn article", `a cut inside a comma clause ends on the phrase before it (got ${JSON.stringify(x402ServiceName(li))})`);
  // A list is never cut to its first item, which would read as the whole
  // product: two or more whole items, else the label before a colon.
  for (const [raw, want] of [
    ["Ticker pack: dossier, insider flow and institutional holders", "Ticker pack"],
    ["Bundle: quotes, bars, trades and corporate actions", "Bundle: quotes, bars, trades"],
  ]) {
    const got = x402ServiceName(raw);
    ok(got === want && got.length <= SERVICE_NAME_MAX, `a list keeps whole items or its label: ${JSON.stringify(raw)} -> ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
  }
  // Across the catalog: a name that fits whole is kept whole, every word of a
  // serviceName is a whole word of its own name, and no two names share one.
  const wordSet = (t) => new Set(String(t).replace(/[\u2192\u2794\u27a1]/g, "->").replace(/[^\x20-\x7e]/g, "").replace(/[()[\]{},;:+]/g, " ").split(/\s+/).filter(Boolean));
  const notWhole = [], foreign = [], seen = new Map(), dup = [];
  for (const n of uniq) {
    const clean = n.replace(/[\u2192\u2794\u27a1]/g, "->").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
    const sn = catalogNames.get(n);
    if (clean.length <= SERVICE_NAME_MAX && sn !== clean) notWhole.push(`${n} -> ${sn}`);
    const own = wordSet(clean);
    if ([...wordSet(sn)].some((w) => !own.has(w) && !own.has(w.replace(/[,:;.\-]+$/, "")))) foreign.push(`${n} -> ${sn}`);
    if (seen.has(sn) && seen.get(sn) !== n) dup.push(`${sn} <- ${seen.get(sn)} / ${n}`); else seen.set(sn, n);
  }
  ok(notWhole.length === 0, `every name that fits is kept whole (${notWhole.length}: ${notWhole.slice(0, 3).join(" | ")})`);
  ok(foreign.length === 0, `every serviceName word is a whole word of its own name (${foreign.length}: ${foreign.slice(0, 3).join(" | ")})`);
  ok(dup.length === 0, `no two catalog names share a serviceName (${dup.length}: ${dup.slice(0, 3).join(" | ")})`);
  // The middleware lists each route under the catalog-settled name
  // (catalogServiceNameFor), so a tier family's routes read apart.
  {
    const cat = Object.fromEntries([...gem, "Image generation", "Image generation (OpenAI-compatible)"].map((n, i) => [`POST /r${i}`, { name: n }]));
    const nameFor = catalogServiceNameFor(cat);
    const listed = Object.values(cat).map(nameFor);
    ok(new Set(listed).size === listed.length, `the middleware's serviceNames are distinct across a catalog (got ${JSON.stringify(listed)})`);
    ok(nameFor({ name: "" }) === "Agent402.tools" && nameFor({}) === "Agent402.tools", "an item with no name lists under the host name");
    const src = await readFile(new URL("../src/payments.js", import.meta.url), "utf8");
    const mw = src.slice(src.indexOf("export async function buildPaymentMiddleware("));
    ok(/const serviceNameFor = catalogServiceNameFor\(catalog\);/.test(mw) && /serviceName: serviceNameFor\(item\)/.test(mw), "buildPaymentMiddleware lists routes through catalogServiceNameFor(catalog)");
  }
  // The Bazaar refresh compares each listing with that derived name, not the
  // raw catalog name (which reads stale for every name over 32 characters).
  {
    const { expectedServiceNamesByPath } = await import("./refresh-bazaar.js");
    const eps = (res?.endpoints || []).filter((e) => e?.path);
    const want = await expectedServiceNamesByPath(eps);
    const long = eps.find((e) => typeof e.name === "string" && e.name.length > SERVICE_NAME_MAX);
    ok(long && want.get(long.path) === catalogNames.get(long.name) && want.get(long.path).length <= SERVICE_NAME_MAX, `a long name's expected Bazaar name is its serviceName (${long?.name} -> ${long && want.get(long.path)})`);
    const src = await readFile(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
    ok(/expected = await expectedServiceNamesByPath\(/.test(src.slice(src.indexOf("async function loadStaleRoutes"))), "the stale scan reads expectedServiceNamesByPath");
  }
  ok(x402ServiceNames(["Chat completions - metered (pay what the call costs)"]).get("Chat completions - metered (pay what the call costs)") === "Chat completions - metered", "a name with no sibling keeps its whole-clause cut");
  // Bazaar-only titles (BAZAAR_SERVICE_NAMES): each a real slug, valid and
  // within the ceiling, distinct from every other listing's serviceName, and
  // only those slugs list under a title other than their settled name.
  {
    const { BAZAAR_SERVICE_NAMES, BAZAAR_TAG_LEADS, bazaarTagsFor } = await import("../src/payments.js");
    const eps = (res?.endpoints || []).filter((e) => e?.slug && typeof e.name === "string");
    const listedName = catalogServiceNameFor(eps);
    const keys = Object.keys(BAZAAR_SERVICE_NAMES);
    const TITLED = ["extract", "render", "v1-chat", "v1-chat-messages", "v1-chat-metered", "v1-videos", "v1-videos-clip", "v1-videos-clip-lite", "image-animate", "image-animate-clip", "v1-images", "v1-images-fast", "v1-images-pro", "v1-images-edit", "transcribe", "wallet-balance", "stablecoin-peg", "weather-current", "weather-daily"];
    ok(keys.join() === TITLED.join(), `the Bazaar titles are the named slugs (${keys.join()})`);
    // A task an agent searches by name: the route that does it lists under that
    // phrase, and its listing text opens with the same words.
    const openings = {
      "v1-videos": /^text[- ]to[- ]video\b/i, "v1-videos-clip": /^text[- ]to[- ]video\b/i, "v1-videos-clip-lite": /^text to video\b/i, "image-animate": /^image to video: animate a photo\b/i, "image-animate-clip": /^animate a photo: image to video\b/i,
      "v1-images": /^text to image: generate an image\b/i, "v1-images-fast": /^generate an image\b/i, "v1-images-pro": /^image from text\b/i, "v1-images-edit": /^edit an image\b/i, "v1-images-edit-pro": /^edit an image\b/i,
      "v1-chat": /^ai chat completions \(llm inference\)/i, "v1-chat-messages": /^ai chat completions \(llm inference\)/i, "v1-chat-auto": /^llm inference\b/i, "v1-chat-metered": /^llm chat completions\b/i,
      search: /^web search\b/i, "search-lite": /^web search\b/i, extract: /^scrape url to markdown\b/i, render: /^scrape a web page to markdown\b/i,
      transcribe: /^transcribe audio\b/i, "transcribe-pro": /^transcribe audio\b/i, "v1-audio-transcriptions": /^transcribe audio\b/i, "wallet-balance": /^wallet balance\b/i, "stablecoin-peg": /^stablecoin peg\b/i,
    };
    for (const [slug, re] of Object.entries(openings)) {
      const text = BAZAAR_DESCRIPTIONS[slug] || eps.find((x) => x.slug === slug)?.description || "";
      ok(re.test(text), `${slug}: the listing text opens with the words an agent searches ("${text.slice(0, 50)}")`);
    }
    for (const [slug, title] of Object.entries(BAZAAR_SERVICE_NAMES)) {
      const e = eps.find((x) => x.slug === slug);
      ok(!!e, `Bazaar title key "${slug}" is a real catalog slug`);
      ok(ResourceInfoSchema.safeParse({ url: "https://x.test/a", serviceName: title }).success && title.length <= SERVICE_NAME_MAX && x402ServiceName(title) === title, `${slug}: "${title}" is a valid serviceName within ${SERVICE_NAME_MAX} chars (${title.length})`);
      ok(!/[\u2013\u2014]/.test(title) && !/\s-\s/.test(title), `${slug}: no dash in the title`);
      ok(e && listedName(e) === title && listedName(e) !== catalogNames.get(e.name), `${slug}: lists under its Bazaar title, not its settled name (${e && catalogNames.get(e.name)} -> ${e && listedName(e)})`);
    }
    // Unique across every listing, and every other slug keeps its settled name.
    const bySn = new Map();
    for (const e of eps) { const sn = listedName(e); bySn.set(sn, [...new Set([...(bySn.get(sn) || []), e.name])]); }
    const shared = [...bySn].filter(([, n]) => n.length > 1).map(([sn, n]) => `${sn} <- ${n.join(" / ")}`);
    ok(shared.length === 0, `no two catalog names share a listed serviceName with the Bazaar titles in (${shared.length}: ${shared.slice(0, 3).join(" | ")})`);
    const moved = eps.filter((e) => !Object.hasOwn(BAZAAR_SERVICE_NAMES, e.slug) && listedName(e) !== catalogNames.get(e.name)).map((e) => e.slug);
    ok(moved.length === 0, `every other slug keeps its settled serviceName (${moved.length}: ${moved.slice(0, 5).join(", ")})`);
    // Control: a named slug outside the map keeps its own name, and an
    // item with a Bazaar-title slug but no catalog name still takes the title.
    const wh = eps.find((e) => e.slug === "weather-hourly");
    ok(wh && listedName(wh) === "Hourly weather forecast (global)" && listedName(wh) === catalogNames.get(wh.name), `control: weather-hourly, a sibling of a retitled tool, keeps its own title (${wh && listedName(wh)})`);
    ok(listedName({ slug: "extract" }) === "Scrape URL to markdown" && listedName({ name: "", slug: "not-a-tool" }) === "Agent402.tools", "the title is read by slug; an unnamed, unmapped item keeps the host name");
    // Tag leads: after the category, ahead of the tool's own tags; a slug
    // outside the map gets the same tags as before.
    ok(Object.keys(BAZAAR_TAG_LEADS).every((k) => slugs.has(k)), "every Bazaar tag lead key is a real catalog slug");
    ok(JSON.stringify(bazaarTagsFor({ category: "web", tags: ["scraping", "markdown", "content-extraction"], slug: "extract" })) === JSON.stringify(["web", "scrape url to markdown", "url to markdown", "scraping", "markdown"]), "tags: the extract listing leads its own tags with the searched phrases");
    ok(JSON.stringify(bazaarTagsFor({ category: "data", tags: ["weather", "current", "temperature", "wind", "global"], slug: "weather-current" })) === JSON.stringify(["data", "current weather", "weather", "current", "temperature"]), "tags: the current weather listing leads with its searched phrase");
    ok(JSON.stringify(bazaarTagsFor({ category: "data", tags: ["weather-forecast", "weather", "forecast", "daily", "global"], slug: "weather-daily" })) === JSON.stringify(["data", "weather forecast", "weather-forecast", "weather", "forecast"]), "tags: the daily forecast listing leads with its searched phrase");
    ok(JSON.stringify(bazaarTagsFor({ category: "web", tags: ["scraping", "markdown", "content-extraction"], slug: "extract-x" })) === JSON.stringify(["web", "scraping", "markdown", "content-extraction", "extract-x"]), "control: tags of a slug outside the map are unchanged");
  }
  // Written listing output schemas (BAZAAR_OUTPUT_SCHEMAS): the four named
  // slugs, each a real slug, within the 402's schema budget, an object schema
  // whose fields are the published example's (the contract sweep validates
  // the whole example and holds the required list to the 402 sample).
  {
    const { BAZAAR_OUTPUT_SCHEMAS, BAZAAR_SCHEMA_MAX_BYTES } = await import("../src/payments.js");
    const openapi = await fetchFullOpenapi(process.env.TARGET_URL || "http://127.0.0.1:3000").catch(() => null);
    const keys = Object.keys(BAZAAR_OUTPUT_SCHEMAS);
    ok(keys.join() === "weather-current,weather-daily,weather-hourly,extract", `the written output schemas are the four named slugs (${keys.join()})`);
    for (const [slug, schema] of Object.entries(BAZAAR_OUTPUT_SCHEMAS)) {
      const bytes = JSON.stringify(schema).length;
      ok(slugs.has(slug), `written schema key "${slug}" is a real catalog slug`);
      ok(bytes <= BAZAAR_SCHEMA_MAX_BYTES, `${slug}: written schema is ${bytes} bytes, within ${BAZAAR_SCHEMA_MAX_BYTES}`);
      const ep = (res?.endpoints || []).find((e) => e?.slug === slug);
      const op = openapi?.paths?.[ep?.path]?.[String(ep?.method || "GET").toLowerCase()];
      const ex = op?.responses?.["200"]?.content?.["application/json"]?.example;
      const present = ex && typeof ex === "object" ? Object.keys(ex).filter((k) => ex[k] !== null && ex[k] !== undefined).sort() : null;
      // The 402 sample leaves out the license and read-time fields every
      // answer carries, so the exact required list is held to that sample in
      // the contract sweep; here every listed and required field is one the
      // published answer holds.
      ok(schema.type === "object" && present && (schema.required || []).every((k) => present.includes(k)) && Object.keys(schema.properties || {}).every((k) => k in ex), `${slug}: every listed and required field is in the published example (${present && present.join(",")})`);
      ok(!/[\u2013\u2014]/.test(JSON.stringify(schema)), `${slug}: no dash in the written schema`);
    }
  }
}
// The catalog differs with RUGCHECK_TOOLS (the token brief, a slow route with
// a source credit, is listed only when it is on), and this run read one state.
// The same checks run once more, in a second process, against a server booted
// here with the switch the other way.
if (!process.env.BAZAAR_DESCRIPTIONS_SECOND_STATE) {
  const { bootServer } = await import("./lib/boot-server.js");
  const { execFile } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const other = rugcheckEnabled() ? "" : "on";
  const srv = await bootServer({ stores: "bazaar-descriptions", env: { FREE_MODE: "true", RUGCHECK_TOOLS: other, X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  try {
    const run = await new Promise((resolve) => execFile(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, RUGCHECK_TOOLS: other, TARGET_URL: srv.url, BAZAAR_DESCRIPTIONS_SECOND_STATE: "1" }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout || "") })));
    const failed = run.stdout.split("\n").filter((l) => l.startsWith("FAIL"));
    const listed = /^catalog read: token-brief listed$/m.test(run.stdout);
    ok(run.code === 0 && failed.length === 0, `the same checks pass with RUGCHECK_TOOLS ${other || "unset"} (${failed.slice(0, 5).join(" | ") || run.stdout.trim().split("\n").pop()})`);
    ok(listed === (other === "on") && slugs.has("token-brief") !== listed, `that run read the other catalog: the token brief ${other === "on" ? "listed" : "not listed"}`);
  } finally { await srv.stop(); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
