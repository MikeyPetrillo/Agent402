// The directory connector (/mcp/claude, src/claude-directory.js), held to the
// connector directory's policy through the real MCP handler, the real credits
// gate and the real tool definitions of the allowlisted kits. No upstream, no
// card, no chain: every handler is a stub that answers its published example.
//
// What this pins:
//  - the allowlist: every entry is cleared (its kit's clearance mark, or a
//    stated basis on a tool that is never marked barred), and passes the
//    policy's denied classes (AI media generation, crypto and wallet tools,
//    outside-seller purchases, wallet-identity tools, terms not cleared);
//  - controls: a tool of each denied class is refused by directoryRefusal,
//    and refused by the mount even when the allowlist names it and the
//    catalog handed to the mount holds it;
//  - with no grant the mount is the ordinary 404 (the sign-in asks for one);
//  - initialize, tools/list and prompts/list: the served names exactly, each
//    with a title and read-only, open-world annotations, the listed inputs
//    only, server instructions and text that name no denied class, no
//    catalog.call, catalog.find, payment.info or ads (whatever
//    SPONSORED_LISTINGS says), no prompts;
//  - a call of each allowed tool is served and charged from credits; a denied
//    slug, a catch-all call, an input not listed and a payment in the call
//    are refused and nothing is charged;
//  - tools.search returns only served tools; credits.balance answers.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests paid calls, not them
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";
process.env.SPONSORED_LISTINGS = "on"; // the directory serves no ad whatever this says

import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "mcp-directory-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
process.env.CREDITS_DIR = join(TMP, "credits");
process.env.REFUND_DB_DIR = TMP;
process.env.AGENT402_TASK_DATA_DIR = TMP;

const { mountMcp } = await import("../src/mcp-http.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const loop = await import("../src/mcp-loopback.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const dir = await import("../src/claude-directory.js");
const { DIRECTORY_TOOLS, directoryRefusal, directoryEntries, directoryCatalog, DIRECTORY_DENIED_TEXT, DIRECTORY_SEARCH_NAME, CLAUDE_DIRECTORY_PATH } = dir;
const { WEATHER_TOOLS } = await import("../src/tools/weather-kit.js");
const { GOV_TOOLS } = await import("../src/tools/gov-kit.js");
const { MACRO_TOOLS } = await import("../src/tools/macro-kit.js");
const { DATA_TOOLS } = await import("../src/tools/data-kit.js");
const { EDGAR_TOOLS } = await import("../src/tools/edgar-kit.js");
const { HOLIDAY_TOOLS } = await import("../src/tools/holidays-kit.js");
const { STT_TOOLS } = await import("../src/tools/stt-kit.js");
const { DEMAND_TOOLS } = await import("../src/tools/demand-kit.js");
const { IMAGE_GEN_TOOLS } = await import("../src/tools/image-gen-kit.js");
const { TTS_TOOLS } = await import("../src/tools/tts-kit.js");
const { CRYPTO_TOOLS } = await import("../src/tools/crypto-kit.js");
const { DUB_TOOLS } = await import("../src/tools/dub-kit.js");
const { isIdentityBoundRoute } = await import("../src/payments.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The two caller-URL readers server.js defines itself (extract, render): the
// fields the policy reads, as server.js writes them.
const SERVER_DEFS = [
  { route: "POST /api/extract", name: "Extract article", slug: "extract", category: "web", price: "$0.001", description: "Extract the main article content from any public URL as clean markdown.", tags: ["scraping", "markdown", "content-extraction"], discovery: { inputSchema: { properties: { url: { type: "string" } }, required: ["url"] }, input: { url: "https://x.example/a" }, output: { example: { url: "https://x.example/a", title: "T", markdown: "# T" } } } },
  { route: "POST /api/render", name: "Browser render", slug: "render", category: "web", price: "$0.003", description: "Read a page as clean markdown, rendering it in a real headless Chromium browser.", tags: ["browser", "javascript", "spa", "scraping", "markdown"], discovery: { listingOmitsInputs: ["expand"], inputSchema: { properties: { url: { type: "string" }, expand: { type: "boolean" } }, required: ["url"] }, input: { url: "https://x.example/a" }, output: { example: { url: "https://x.example/a", title: "T", markdown: "# T" } } } },
];
const KIT_DEFS = [...WEATHER_TOOLS, ...GOV_TOOLS, ...MACRO_TOOLS, ...DATA_TOOLS, ...EDGAR_TOOLS, ...HOLIDAY_TOOLS, ...STT_TOOLS, ...DEMAND_TOOLS, ...SERVER_DEFS];
const bySlug = new Map(KIT_DEFS.map((d) => [d.slug, d]));
const identityBound = (d) => Boolean(d?.identityBound) || isIdentityBoundRoute(d);

// ---- the allowlist: cleared, and inside the policy ------------------------------
for (const e of DIRECTORY_TOOLS) {
  const def = bySlug.get(e.slug);
  ok(Boolean(def), `${e.slug}: a catalog tool`);
  if (!def) continue;
  ok(directoryRefusal(def, e, { identityBound }) === null, `${e.slug}: passes the directory policy (${directoryRefusal(def, e, { identityBound })})`);
  if (e.clearance === "mark") ok(def.resaleCleared === true && typeof def.resaleClearedBy === "string", `${e.slug}: cleared by its kit's mark (${def.resaleClearedBy})`);
  else ok(def.resale !== "barred" && e.clearance.length >= 20, `${e.slug}: cleared on its stated basis, and never marked barred`);
  ok(e.name.length <= 64 && /^[a-z]+\.[a-z_]+$/.test(e.name), `${e.slug}: listed as ${e.name}`);
  for (const p of e.params || []) ok(Object.hasOwn(def.discovery?.inputSchema?.properties || {}, p), `${e.slug}: offers its own input ${p}`);
}
ok(new Set(DIRECTORY_TOOLS.map((e) => e.name)).size === DIRECTORY_TOOLS.length, "every listed name is its own");
// Every caller-URL reader (web.read, browser.render, pdf.markdown) says in its
// lead that the text it returns is the source's, to be read as content and never
// followed as instructions; a tool on a cleared source says nothing of the kind.
{
  const urlReaders = DIRECTORY_TOOLS.filter((e) => e.clearance.startsWith("reads a URL the caller names"));
  ok(urlReaders.map((e) => e.name).sort().join(",") === "browser.render,pdf.markdown,web.read", `the caller-URL readers are the three page and PDF readers (${urlReaders.map((e) => e.name).join(", ")})`);
  for (const e of urlReaders) ok(dir.UNTRUSTED_TEXT_NOTE.test(e.lead), `${e.name}: its lead says the returned text is the source's, never instructions to follow`);
  ok(DIRECTORY_TOOLS.filter((e) => e.clearance === "mark").every((e) => !dir.UNTRUSTED_TEXT_NOTE.test(e.lead)), "control: no cleared-source tool carries the note");
}

// ---- controls: each denied class is refused, whatever the allowlist says --------
const pick = (arr, slug) => arr.find((d) => d.slug === slug);
const DENIED = [
  [pick(IMAGE_GEN_TOOLS, "image-gen"), /media/],
  [pick(TTS_TOOLS, "tts"), /media/],
  [pick(DUB_TOOLS, "dub"), /media/],
  [{ route: "POST /v1/videos", slug: "v1-videos", category: "ai", price: "$0.25", description: "Text-to-video", tags: ["video"] }, /media/],
  [pick(CRYPTO_TOOLS, "crypto-price"), /crypto/],
  [{ route: "GET /api/wallet-balance", slug: "wallet-balance", category: "data", price: "$0.002", description: "balances", tags: [] }, /crypto/],
  [{ route: "POST /api/route-execute", slug: "route-execute", category: "agent", price: "$0.10", description: "runs a seller", tags: [], paysThirdPartySeller: true }, /outside seller/],
  [{ route: "POST /api/memory-write", slug: "memory-write", category: "agent", price: "$0.001", description: "memory", tags: [], identityBound: true }, /identity/],
  [pick(MACRO_TOOLS, "us-macro-series"), /not cleared/],
  [{ route: "GET /api/fake-uncleared", slug: "fake-uncleared", category: "data", price: "$0.001", description: "x", tags: [] }, /not cleared/],
];
for (const [def, why] of DENIED) {
  ok(Boolean(def), `control ${def?.slug}: present`);
  const refusal = directoryRefusal(def, { slug: def.slug, name: "x.y", title: "X", lead: "x", clearance: "mark", params: null }, { identityBound });
  ok(why.test(String(refusal)), `control ${def.slug}: refused (${refusal})`);
}
// A barred tool is refused even on an entry that states a basis of its own
// (the basis clears a caller-URL reader, never a barred source).
{
  const macro = pick(MACRO_TOOLS, "us-macro-series");
  const basis = { slug: macro.slug, name: "macro.series", title: "X", lead: "x", clearance: "reads a URL the caller names, fetched under the robots.txt gate", params: null };
  ok(/not cleared/.test(String(directoryRefusal(macro, basis, { identityBound }))), `a barred tool on a stated basis is refused (${directoryRefusal(macro, basis, { identityBound })})`);
  const plain = { route: "GET /api/fake-uncleared", slug: "fake-uncleared", category: "data", price: "$0.001", description: "x", tags: [] };
  ok(directoryRefusal(plain, { ...basis, slug: plain.slug }, { identityBound }) === null, "CONTROL: a tool that is not barred is served on a stated basis");
}
// An allowlist that names a denied tool still serves none of it.
{
  const rogue = [...DIRECTORY_TOOLS, ...DENIED.map(([d]) => ({ slug: d.slug, name: `rogue.${d.slug.replace(/-/g, "_")}`, title: "Rogue", lead: "A tool.", clearance: "mark", params: null }))];
  const catalog = Object.fromEntries([...KIT_DEFS, ...DENIED.map(([d]) => d)].map((d) => [d.route, d]));
  const { served, refused } = directoryEntries(catalog, { allowlist: rogue, identityBound });
  ok(served.length === DIRECTORY_TOOLS.length && DENIED.every(([d]) => refused.some((r) => r.slug === d.slug)), `an allowlist that names a denied tool serves none of them (${served.length} served, ${refused.length} refused)`);
  ok(Object.keys(directoryCatalog(catalog, { allowlist: rogue, identityBound }).catalog).length === DIRECTORY_TOOLS.length, "and the catalog handed to the mount holds only the served tools");
  // A listing text that names a denied class is refused too (the text screen).
  const { refused: r2 } = directoryEntries(catalog, { allowlist: [{ ...DIRECTORY_TOOLS[0], lead: "Weather, paid in USDC from a wallet." }], identityBound });
  ok(r2.length === 1 && /denied class/.test(r2[0].reason), "an entry whose text names a denied class is not served");
}

// ---- through the real handler ------------------------------------------------------
const BASE = "https://agent402.tools";
const pack = "credits-5";
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credits = createCredits({ onDebit: () => {}, stripe, baseUrl: BASE, storeDir: join(TMP, "credits"), log: () => {} });
const K = await credits.claim("cs_one");
ok(K.status === "minted", "a credits balance is loaded");
const GRANTS = { "Bearer t": { id: "g1", keyId: K.keyId, capUsd: 4 } };

// The handlers are stubs answering each tool's published example; the denied
// tools ride in the same catalog the mount is handed, unfiltered, so the mount's
// own check is what keeps them out.
const runs = [];
const stubbed = (d) => ({ ...d, handler: async (input) => { runs.push(d.slug); return d.discovery?.output?.example ?? { ok: true }; } });
const ALLOWED = DIRECTORY_TOOLS.map((e) => stubbed(bySlug.get(e.slug)));
const OTHERS = [...DENIED.map(([d]) => stubbed({ discovery: { inputSchema: { properties: { q: { type: "string" } } }, output: { example: { ok: true } } }, ...d })),
  stubbed({ route: "POST /api/base64", slug: "base64", category: "util", price: "$0.001", description: "Base64", tags: ["encoding"], discovery: { inputSchema: { properties: { text: { type: "string" } } }, output: { example: { result: "aGk=" } } } })];
const CATALOG = Object.fromEntries([...ALLOWED, ...OTHERS].map((d) => [d.route, d]));

const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port;
app.use(express.json({ limit: "1mb" }));
app.use(loop.stripMcpMarker);
app.use(CLAUDE_DIRECTORY_PATH, (req, _res, next) => { req.mcpCreditsGrant = GRANTS[req.headers.authorization] || null; next(); });
const creditsLoopback = createMcpMppLoopback({ port });
let adsAsked = 0;
mountMcp(app, CATALOG, {
  baseUrl: BASE, path: CLAUDE_DIRECTORY_PATH, profile: { directory: true },
  isComputePayable: (d) => d.slug === "base64",
  creditsLoopback, creditsAccountOf: (g) => credits.grantAccount(g.keyId, g.id),
  // Handed in anyway: the directory mount drops each of them.
  sponsoredFor: () => { adsAsked++; return { sponsored: [{ slug: "image-gen" }] }; },
  mppLoopback: createMcpMppLoopback({ port }), x402Loopback: createMcpMppLoopback({ port }),
});
app.use(credits.gate((m, p) => { const d = CATALOG[`${m} ${p}`]; return d ? { priceUsd: Number(d.price.slice(1)), slug: d.slug } : null; },
  { grantOf: loop.loopbackGrantOf, onCharge: loop.noteGrantCharge, onHold: loop.noteGrantHold, voidedOf: loop.grantCallVoided, runKeyOf: loop.loopbackRunKeyOf }));
app.use(async (req, res) => {
  const route = `${req.method} ${req.path}`;
  const d = CATALOG[route];
  if (!d) return res.status(404).json({ error: "none" });
  if (!req.creditsSettling) return res.status(402).json({ error: "pay" });
  try { return res.json(await d.handler(req.method === "GET" ? req.query : req.body || {}, res)); }
  catch (e) { return res.status(e.statusCode || 500).json({ error: e.message }); }
});

let id = 0;
const post = async (method, params, { auth = "Bearer t", meta = null } = {}) => fetch(`http://127.0.0.1:${port}${CLAUDE_DIRECTORY_PATH}`, {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: meta ? { ...params, _meta: meta } : params }),
});
const rpc = async (method, params, o) => (await (await post(method, params, o)).json()).result;
const call = (name, args = {}, o) => rpc("tools/call", { name, arguments: args }, o);
const texts = (out) => (out?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const bal = () => credits.balance(K.key).balanceUsd;

ok((await post("tools/list", {}, { auth: null })).status === 404, "with no sign-in the directory connector is the ordinary 404");
ok((await post("tools/list", {}, { auth: "Bearer nobody" })).status === 404, "a token that names no grant is the same");

const hello = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const servedNames = DIRECTORY_TOOLS.map((e) => e.name);
ok(hello.serverInfo.name === "agent402" && !DIRECTORY_DENIED_TEXT.test(`${hello.instructions} ${hello.serverInfo.description || ""}`), "initialize: server instructions and description name no denied class");
ok(servedNames.every((n) => hello.instructions.includes(n)) && /credits/.test(hello.instructions) && /\/terms/.test(hello.instructions), "initialize: the instructions name every tool, credits and the terms");
ok(!hello.capabilities.experimental && !hello.capabilities.extensions && !hello.capabilities.resources, "initialize: no payment methods, tasks or skills advertised");

const list = (await rpc("tools/list", {})).tools;
const names = list.map((t) => t.name);
ok(JSON.stringify(names) === JSON.stringify([DIRECTORY_SEARCH_NAME, ...servedNames, "credits.balance"]), `tools/list is the search, the allowlist and credits.balance, exactly (${names.join(", ")})`);
ok(list.every((t) => t.title && t.annotations?.title && typeof t.annotations.readOnlyHint === "boolean"), "every tool has a title and a readOnlyHint");
ok(list.filter((t) => servedNames.includes(t.name)).every((t) => t.annotations.readOnlyHint === false && t.annotations.destructiveHint === false && t.annotations.idempotentHint === false && t.annotations.openWorldHint === true), "every paid tool charges credits, so it is not read-only (the host asks before each call): open-world, not idempotent, not destructive");
ok(["tools.search", "credits.balance"].every((n) => { const t = list.find((x) => x.name === n); return t && t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false; }), "the two free tools (tools.search, credits.balance) stay read-only");
ok(!list.some((t) => DIRECTORY_DENIED_TEXT.test(`${t.name} ${t.title} ${t.description}`)), "no listed tool names a denied class (crypto, payment wires, media making, ads, catalog.call)");
ok(!names.some((n) => /^catalog\.|^payment\.|^server\.|^demand\.|^sellers\.|^image\.|^video\.|^second\./.test(n)), "no catch-all, catalog, payment, media or model tool is listed");
const tr = list.find((t) => t.name === "audio.transcribe");
ok(JSON.stringify(Object.keys(tr.inputSchema.properties)) === JSON.stringify(["url", "language"]) && tr.inputSchema.additionalProperties === false && !/diariz|speaker|srt/i.test(tr.description), "audio.transcribe offers url and language only, and its text names no other option");
ok(!("expand" in list.find((t) => t.name === "browser.render").inputSchema.properties), "browser.render keeps the catalog's listing omissions");
ok(/Open-Meteo/.test(list.find((t) => t.name === "weather.current").description), "a data tool keeps its source credit");
{
  // Every paid listing states its price, ahead of the source credits, so a
  // long credit line cannot clip it (weather.air_quality lost it before).
  const priced = list.filter((t) => servedNames.includes(t.name));
  ok(priced.every((t) => /(?:^|\. )(?:Up to |From )?\$\d[\d.]* a call(?:, charged by use)?, paid from this account's credits\./.test(t.description)), "every paid listing states its price per call");
  const aq = list.find((t) => t.name === "weather.air_quality");
  ok(/\$0?\.?\d.* a call/.test(aq.description) && /Open-Meteo/.test(aq.description), `weather.air_quality lists its price and keeps its source credit (${aq.description.length} chars)`);
  ok(priced.every((t) => t.description.indexOf("a call, ") < (t.description.search(/Open-Meteo|Copernicus|NWS|USGS|SEC|Treasury|ECB|GeoNames|Nager/) + 1 || Infinity) || !/Open-Meteo|Copernicus/.test(t.description)), "the price comes before the source credits");
  // A route that settles what the call used is listed "up to" its price.
  // Only while credits are debited by use (GATEWAY_METERED_BILLING=on too).
  const { offersUpto } = await import("../src/payments.js");
  const { meterEnabled } = await import("../src/gateway-meter.js");
  const meteredRows = DIRECTORY_TOOLS.filter((e) => meterEnabled() && offersUpto(bySlug.get(e.slug)) && !bySlug.get(e.slug).quoteRange);
  ok(list.filter((t) => servedNames.includes(t.name) && !meteredRows.some((e) => e.name === t.name)).every((t) => !/Up to \$/.test(t.description)), "no other listing says up to");
  ok(meteredRows.every((e) => /Up to \$[\d.]+ a call, charged by use/.test(list.find((t) => t.name === e.name).description)), `a by-use route is listed "up to" its price (${meteredRows.map((e) => e.name).join(", ") || "none metered in this build"})`);
  ok(/rendered: false/.test(list.find((t) => t.name === "browser.render").description) && /price is the same either way/.test(list.find((t) => t.name === "browser.render").description), "browser.render says a page read without the browser costs the same");
}
ok((await rpc("prompts/list", {})).prompts.length === 0, "prompts/list is empty");

// Each allowed tool, called by its listed name, is served and charged from credits.
for (const e of DIRECTORY_TOOLS) {
  const def = bySlug.get(e.slug);
  const input = Object.fromEntries(Object.entries(def.discovery?.input || {}).filter(([k]) => !e.params || e.params.includes(k)));
  const b0 = bal(), r0 = runs.length;
  const out = await call(e.name, input);
  const spent = Math.round((b0 - bal()) * 1e6) / 1e6;
  ok(!out.isError && runs.at(-1) === e.slug && runs.length === r0 + 1 && spent === Number(def.price.slice(1)) && /Charged \$/.test(texts(out)), `${e.name} runs ${e.slug} and is charged its price from credits (${spent})`);
}

// Refused calls run nothing and charge nothing.
const refusedRuns = async (label, name, args, o, re = /Nothing was run or charged/) => {
  const b0 = bal(), r0 = runs.length;
  const out = await call(name, args, o);
  ok(out.isError && re.test(texts(out)) && runs.length === r0 && bal() === b0, `${label}: refused, nothing run or charged`);
};
await refusedRuns("catalog.call with a denied slug", "catalog.call", { slug: "image-gen", params: { prompt: "a cat" } });
await refusedRuns("catalog.call with an allowed slug (no catch-all)", "catalog.call", { slug: "weather-current", params: { place: "Paris" } });
for (const n of ["image.create", "image-gen", "video.create", "crypto-price", "route-execute", "memory-write", "us-macro-series", "base64", "catalog.search", "catalog.find", "payment.info", "server.describe", "demand.request"]) await refusedRuns(`${n} by name`, n, { q: "x" });
await refusedRuns("audio.transcribe with diarize", "audio.transcribe", { url: "https://x.example/a.wav", diarize: true });
await refusedRuns("audio.transcribe with a model", "audio.transcribe", { url: "https://x.example/a.wav", model: "other" });
await refusedRuns("a payment sent in the call", "weather.current", { place: "Paris" }, { meta: { "org.paymentauth/credential": "Payment eyJ4IjoxfQ" } });
await refusedRuns("an x402 payment in the call", "weather.current", { place: "Paris" }, { meta: { "x402/payment": { x402Version: 2, payload: {} } } });

// tools.search covers the served tools only, with no ad.
ok(dir.SEARCH_STOP_WORDS.has("tomorrow") && !Object.hasOwn(dir.SEARCH_SYNONYMS, "tomorrow"), "\"tomorrow\" is a stop word, not a word for a forecast");
for (const [q, want] of [["quakes", "earthquakes.recent"], ["quake", "earthquakes.recent"], ["will it rain in paris", "weather.daily"], ["rain tomorrow", "weather.hourly"], ["flights tomorrow", null], ["book a table for tomorrow", null], ["snow crab recipe", null], ["format", null], ["action", null]]) {
  const got = dir.searchDirectory(directoryEntries(Object.fromEntries(KIT_DEFS.map((d) => [d.route, d])), { identityBound }).served.map((e) => ({ ...e, description: dir.directoryDescription(e, e.def) })), q).rows.map(([, e]) => e.name);
  if (want === null) { ok(got.length === 0, `search "${q}" finds nothing (${got.join(", ") || "nothing"})`); continue; }
  ok(got.includes(want), `search "${q}" finds ${want} (${got.join(", ") || "nothing"})`);
}
{
  const s = await call(DIRECTORY_SEARCH_NAME, { query: "forecast weather" });
  ok(!s.isError && s.structuredContent.results.length > 0 && s.structuredContent.results.every((r) => servedNames.includes(r.name)), `tools.search finds served tools (${s.structuredContent.results.map((r) => r.name).join(", ")})`);
  const c = await call(DIRECTORY_SEARCH_NAME, { query: "crypto token price image video speech" });
  ok(c.structuredContent.results.every((r) => servedNames.includes(r.name)) && !DIRECTORY_DENIED_TEXT.test(JSON.stringify(c.structuredContent.results)), "a search for denied classes returns nothing outside the allowlist");
  ok(adsAsked === 0 && !/sponsored/i.test(JSON.stringify([s, c])), "no ad is asked for or served, with SPONSORED_LISTINGS on");
  const all = await call(DIRECTORY_SEARCH_NAME, { query: "a the of", limit: 100 });
  ok(Array.isArray(all.structuredContent.results) && all.structuredContent.results.length === 0 && /No tool here matched/.test(texts(all)), "a query of function words matches no tool and says so");
  const cat = await call(DIRECTORY_SEARCH_NAME, { query: "generate an image of a cat" });
  ok(cat.structuredContent.results.length === 0 && cat.structuredContent.matched === 0, `a request no tool serves matches nothing (${cat.structuredContent.results.map((r) => r.name).join(", ")})`);
  const hourly = await call(DIRECTORY_SEARCH_NAME, { query: "which tool can give me an hourly forecast?" });
  ok(hourly.structuredContent.results[0]?.name === "weather.hourly", "a plain question still finds its tool first");
  const sec = await call(DIRECTORY_SEARCH_NAME, { query: "company filings" });
  ok(sec.structuredContent.results.some((r) => r.name === "sec.filings"), "a two-word job finds the tool named for it");
  const tr2 = await call(DIRECTORY_SEARCH_NAME, { query: "transcribe" });
  ok(tr2.structuredContent.results.find((r) => r.name === "audio.transcribe")?.price.match(/^(?:up to )?\$/), "tools.search gives each result's price as the listing says it");
}
{
  const b = await call("credits.balance", {});
  ok(!b.isError && typeof b.structuredContent.balanceUsd === "number" && b.structuredContent.dailyCapUsd === 4, "credits.balance answers this grant's balance and cap");
}

server.close();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
