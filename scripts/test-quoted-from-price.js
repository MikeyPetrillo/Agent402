#!/usr/bin/env node
// A route quoted per request states one floor everywhere. On a booted PAID
// server (stub facilitator; nothing leaves the machine), for every row
// /api/pricing marks `quoted`:
//   - fromUsd equals quoteRange.minUsd;
//   - /openapi.json's dynamic price min reads it, and its "from $X" summary
//     reads the least a served request pays: that floor, or, for a row whose
//     floor no request reaches (it publishes fromInputQuoteUsd: tts, tts-hd),
//     the quote of its smallest real body (src/quoted-from.js leastServedUsdOf);
//   - the /llms-full.txt catalog line reads the same "from $X";
//   - the smallest quote the route's 402 asks on Base, over that route's
//     cheapest bodies, is that same amount, and no body here quotes under it.
// decide is the case that drifted: its list price is the default depth, and
// the quick depth costs less. A quoted route with no cheapest body listed
// below fails, so a new one is added here with its floor.
// The keep-alive body: a quoted row's `fromInput`, when published, is quoted at
// or under the list price by the live 402 (the Bazaar keep-alive pays with it
// and never over list), or, where the row publishes `fromInputQuoteUsd` (a list
// price no request reaches), at exactly that quote, which the keep-alive pays.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { minOf } from "./lib/spread-safe.js";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { DEPTHS, priceForDepth } from "../src/decide/config.js";
import { EXECUTE_QUOTE_FLOOR_USD } from "../src/tools/decide-kit.js";
import { fromPriceLabel, fromUsdOf, leastServedUsdOf } from "../src/quoted-from.js";
import { exemptKind, buyMicros, usdMicros } from "./lib/keepalive-plan.js";
import { serverSource } from "./lib/server-source.js";

let B = "";
const TREASURY = "0x000000000000000000000000000000000000dEaD";
const BASE_NET = "eip155:8453";
const TMP = mkdtempSync(join(tmpdir(), "quoted-from-"));
let pass = 0, failed = 0, srv = null, facilitator = null;
const cleanup = async () => { await srv?.stop().catch(() => {}); facilitator?.close(); try { rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// The helper alone.
ok(fromPriceLabel({ price: "$0.010", quoteRange: { minUsd: 0.003, maxUsd: 0.03 } }) === "$0.003" && fromUsdOf({ price: "$0.010", quoteRange: { minUsd: 0.003, maxUsd: 0.03 } }) === 0.003, "a floor under the list price is the from price");
ok(fromPriceLabel({ price: "$0.140", quoteRange: { minUsd: 0.14, maxUsd: 0.26 } }) === "$0.140" && fromPriceLabel({ price: "$0.02" }) === "$0.02", "a floor equal to the list price prints the list price as written");
ok(fromPriceLabel({ price: "$1.00", quoteRange: { minUsd: 0.0125, maxUsd: 2 } }) === "$0.0125" && fromPriceLabel({ price: "$1.00", quoteRange: { minUsd: 0.5, maxUsd: 2 } }) === "$0.500", "the label keeps at least three decimals and never rounds the floor");

facilitator = createServer((req, res) => {
  req.on("data", () => {}); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET }], extensions: [], signers: {} });
    return reply(500, { error: "stub facilitator: nothing is paid in this suite" });
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const SERVER_ENV = {
  FREE_MODE: "", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "", DECIDE_CONFIG: "",
  WALLET_ADDRESS: TREASURY, NETWORK: "base", PAYMENT_NETWORKS: "base", X402_UPTO_NETWORKS: BASE_NET,
  FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`,
  CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`,
  OPENROUTER_API_KEY: "test-key-never-called", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "",
  // The decision service is never reached: only the 402 is read.
  DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "quoted-from-price-token-0123456789", DECIDE_LEDGER_FILE: join(TMP, "decide.db"),
  POSTHOG_API_KEY: "",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
  SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true",
};

// The amount (USD) the 402 for this body asks on Base, or null with the status.
const quote402 = async (path, body) => {
  const r = await fetch(`${B}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  const h = r.headers.get("payment-required");
  let pr = null; try { pr = h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; } catch { /* not a 402 */ }
  // The Base exact accept, or the upto accept on a route that offers only upto
  // (room-types-batch, src/tools/room-types-multi.js).
  const a = (pr?.accepts || []).find((x) => x.scheme === "exact" && x.network === BASE_NET && !x.extra?.verifyingContract) || (pr?.accepts || []).find((x) => x.scheme === "upto" && x.network === BASE_NET);
  return { status: r.status, usd: a ? Number(a.amount) / 1e6 : null };
};
// Each quoted route's bodies, the cheapest first; every one is quoted and none may come in under the floor.
// decide-execute reaches its floor only for a paid decision whose credit covers
// the run (scripts/test-decide-execute.js); a sketch here quotes its steps, so
// this suite checks its quotes sit inside the range, not on the floor.
const FLOOR_NEEDS_A_DECISION = new Set(["decide-execute"]);
const chat = { messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
const BODIES = {
  "decide": [{ task: "resolve an ENS name", depth: "quick" }, { task: "resolve an ENS name" }, { task: "resolve an ENS name", depth: "full" }],
  "decide-execute": ["example"],
  "html-frames": ["example"],
  "image-describe": ["example", { question: "x", imageUrls: ["https://a.example/1.png", "https://a.example/2.png"] }],
  // site-crawl-large: maxPages times the page price; the example is the floor.
  "site-crawl-large": ["example", { url: "https://a.example", maxPages: 250 }, { url: "https://a.example", maxPages: 500 }],
  // room-types-batch: one page is the floor (the example); then 5 and 25 pages.
  // policy-finder: one page is the floor; the example lists two; then the most pages.
  "policy-finder": [{ url: "https://a.example/", maxPages: 1 }, "example", { url: "https://a.example/", maxPages: 12 }],
  "room-types-batch": ["example", { urls: ["https://a.example/1", "https://a.example/2", "https://a.example/3", "https://a.example/4", "https://a.example/5"] }, { urls: Array.from({ length: 25 }, (_, i) => `https://a.example/${i}`) }],
  // tts, tts-hd: the floor is the quote of the empty request, the one the
  // route's bare 402 carries; an empty text is refused 400 before any quote
  // (the pre-payment input check), as the handler would refuse it once paid.
  "tts": [{}, { text: "a" }, "example"],
  "tts-hd": [{}, { text: "a" }, "example"],
  // dub: the example on the other tier (a body with the tier alone lacks the
  // required source and is refused before any quote).
  "dub": ["example", (example) => ({ ...example, tier: "hd" })],
  "v1-chat-metered": [chat, "example"],
  "v1-chat-metered-messages": [chat, "example"],
  "v1-chat-metered-responses": [{ input: "hi", max_output_tokens: 1 }, "example"],
  "v1-chat-metered-gemini": [{ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } }, "example"],
  // The bundle products (src/tools/bundle-kit.js): one unit is the floor.
  "weather-risk-brief": [{ sites: [{ lat: 41.88, lon: -87.63 }] }, "example"],
  "filings-brief": [{ tickers: ["MSFT"] }, "example"],
  "token-diligence": [{ coins: ["bitcoin"] }, "example"],
  // The video routes (src/tools/llm-images-fast-kit.js): the default clip is the floor.
  "v1-videos": ["example", { prompt: "x", seconds: 5 }, { prompt: "x", seconds: 10, audio: true }],
  "image-animate": ["example", { prompt: "x", image: "x", seconds: 6, audio: true }],
};

try {
  srv = await bootServer({ env: SERVER_ENV, stores: "quoted-from-price" });
  B = srv.url;
  ok((await fetch(`${B}/health`)).ok, "server booted (paid mode, stub facilitator)");
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const openapi = await (await fetch(`${B}/openapi-full.json`)).json();
  const llmsFull = (await (await fetch(`${B}/llms-full.txt`)).text()).split("\n");
  const quoted = pricing.endpoints.filter((e) => e.quoted);
  ok(quoted.length >= 6 && quoted.some((e) => e.slug === "decide"), `the quoted routes are listed, decide among them (${quoted.map((e) => e.slug).join(", ")})`);

  for (const row of quoted) {
    const label = fromPriceLabel(row);
    ok(row.fromUsd === row.quoteRange?.minUsd && row.fromUsd > 0 && row.quoteRange.maxUsd >= row.fromUsd, `${row.slug}: /api/pricing fromUsd is the range's floor (${row.fromUsd})`);
    const op = openapi.paths?.[row.path]?.[row.method.toLowerCase()];
    const info = op?.["x-payment-info"]?.price;
    ok(info?.mode === "dynamic" && Number(info.min) === row.fromUsd, `${row.slug}: /openapi-full.json's dynamic price starts at it (${info?.min})`);
    const inSummary = /\(from (\$[0-9.]+)\/call/.exec(op?.summary || "")?.[1];
    const inDescription = /quoted per request from the body, from (\$[0-9.]+)/.exec(op?.description || "")?.[1];
    // The label is the least a served request pays: the floor, unless the row
    // publishes the quote of its smallest real body above it.
    const served = Number.isFinite(row.fromInputQuoteUsd) ? row.fromInputQuoteUsd : row.fromUsd;
    ok(inSummary === label && inDescription === label && Number(label.slice(1)) === served && leastServedUsdOf(row) === served && served >= row.fromUsd, `${row.slug}: /openapi-full.json says from ${label} (summary ${inSummary}, description ${inDescription}; floor ${row.fromUsd})`);
    const line = llmsFull.find((l) => l.startsWith(`- ${row.slug} | ${row.method} ${row.path} |`));
    const wide = row.quoteRange.maxUsd > row.quoteRange.minUsd;
    ok(line && line.split(" | ")[2] === (wide ? `from ${label}` : row.price), `${row.slug}: the /llms-full.txt line reads ${wide ? `from ${label}` : row.price} (${line?.split(" | ")[2]})`);
    const example = op?.requestBody?.content?.["application/json"]?.example ?? op?.requestBody?.content?.["application/json"]?.schema?.example;
    const bodies = BODIES[row.slug];
    if (!bodies) { ok(false, `${row.slug}: a quoted route with no cheapest body in this suite (add it to BODIES)`); continue; }
    const quotes = [];
    for (const b of bodies) {
      const body = b === "example" ? example : typeof b === "function" ? (example ? b(example) : null) : b;
      if ((b === "example" || typeof b === "function") && !body) continue;
      const q = await quote402(row.path, body);
      if (q.status === 402 && q.usd !== null) quotes.push(q.usd);
      else ok(false, `${row.slug}: ${JSON.stringify(body).slice(0, 60)} was not quoted (status ${q.status})`);
    }
    const least = minOf(quotes);
    if (FLOOR_NEEDS_A_DECISION.has(row.slug)) ok(quotes.length > 0 && least >= row.fromUsd && row.fromUsd === EXECUTE_QUOTE_FLOOR_USD && row.fromUsd < Number(row.price.slice(1)), `${row.slug}: no 402 quotes under the from price, which is its quote floor, under its list price (${quotes.join(", ")} vs ${row.fromUsd}, list ${row.price})`);
    else ok(quotes.length > 0 && least === row.fromUsd, `${row.slug}: the 402's smallest quote is the from price (${quotes.join(", ")} vs ${row.fromUsd})`);
    ok(quotes.every((q) => q <= row.quoteRange.maxUsd + 1e-9), `${row.slug}: no quote passes the published ceiling`);
  }

  // fromInput: every published one is quoted inside the list price, unless
  // the row publishes its own quote beside it (fromInputQuoteUsd: tts and
  // tts-hd, whose list price is the empty text's floor, which is refused).
  // Then the live 402 asks exactly that quote, at or under the row's ceiling,
  // and the keep-alive's buy price (buyMicros) is that quote.
  const QUOTED_FROM_INPUT = new Set(["tts", "tts-hd"]);
  for (const row of quoted) {
    const list = Number(String(row.price).replace(/[^0-9.]/g, ""));
    ok(row.fromInput && typeof row.fromInput === "object", `${row.slug}: publishes a fromInput`);
    if (!row.fromInput) continue;
    const q = await quote402(row.path, row.fromInput);
    if (QUOTED_FROM_INPUT.has(row.slug)) {
      ok(Number.isFinite(row.fromInputQuoteUsd) && row.fromInputQuoteUsd > list && row.fromInputQuoteUsd <= row.quoteRange.maxUsd, `${row.slug}: publishes its fromInput's quote above the list price, inside the ceiling (${row.fromInputQuoteUsd} vs ${list}..${row.quoteRange.maxUsd})`);
      ok(q.status === 402 && q.usd !== null && Math.abs(q.usd - row.fromInputQuoteUsd) < 1e-9, `${row.slug}: the live 402 asks exactly the published fromInput quote (${q.usd} vs ${row.fromInputQuoteUsd})`);
      ok(buyMicros(row) === usdMicros(row.fromInputQuoteUsd), `${row.slug}: the keep-alive buy price is the published quote`);
    } else {
      ok(row.fromInputQuoteUsd === undefined, `${row.slug}: no quote published beside a fromInput quoted inside the list price`);
      ok(q.status === 402 && q.usd !== null && q.usd <= list + 1e-9, `${row.slug}: its fromInput is quoted at or under the list price (${q.usd} vs ${list})`);
      ok(buyMicros(row) === usdMicros(row.price), `${row.slug}: the keep-alive buy price is the list price`);
    }
    ok(exemptKind(row) === null || exemptKind(row) === "lasting-effect", `${row.slug}: with a fromInput the keep-alive passes may buy it (${exemptKind(row)})`);
  }
  // decide-execute: its fromInput (a sketch of two of our own pure-CPU tools)
  // is quoted at exactly its list price, each step a proof-of-work tool.
  {
    const de = quoted.find((e) => e.slug === "decide-execute");
    const list = Number(String(de?.price).replace(/[^0-9.]/g, ""));
    const q = de?.fromInput ? await quote402(de.path, de.fromInput) : { usd: null };
    ok(q.status === 402 && Math.abs(q.usd - list) < 1e-9, `decide-execute: its fromInput is quoted at its list price (${q.usd} vs ${de?.price})`);
    const steps = (de?.fromInput?.steps || []).map((x) => pricing.endpoints.find((e) => e.slug === x));
    ok(steps.length === 2 && steps.every((e) => e && e.computePayable === true && e.price === "$0.001" && !e.quoted), `decide-execute: its fromInput's steps are $0.001 proof-of-work tools (${steps.map((e) => `${e?.slug}:${e?.price}:${e?.computePayable}`).join(", ")})`);
  }
  // The case that failed: each bundle's published example quotes over its list price.
  for (const slug of ["weather-risk-brief", "filings-brief", "token-diligence"]) {
    const row = quoted.find((e) => e.slug === slug);
    const op = openapi.paths?.[row?.path]?.post;
    const example = op?.requestBody?.content?.["application/json"]?.example;
    const q = example ? await quote402(row.path, example) : { usd: null };
    ok(row?.fromInput && q.usd > Number(row.price.slice(1)), `${slug}: the example quotes over list (${q.usd} vs ${row?.price}), so the keep-alive pays with its fromInput`);
  }

  // The video routes: each length and sound is quoted per second in the 402, before anything is paid.
  {
    const { videoPriceUsd, VIDEOS_PRICE } = await import("../src/tools/llm-images-fast-kit.js");
    for (const [path, extra] of [["/v1/videos/generations", {}], ["/api/image-animate", { image: "x" }]]) {
      for (const [body, usd] of [[{}, VIDEOS_PRICE], [{ seconds: 8 }, videoPriceUsd(8, false)], [{ seconds: 10, audio: true }, videoPriceUsd(10, true)], [{ duration: 6, generate_audio: true }, videoPriceUsd(6, true)]]) {
        const q = await quote402(path, { prompt: "a boat", ...extra, ...body });
        ok(q.status === 402 && Math.abs(q.usd - usd) < 1e-9, `${path}: ${JSON.stringify(body)} is quoted ${usd} in the 402 (${q.status} ${q.usd})`);
      }
    }
  }

  // decide: the floor comes from the depth prices its quote function reads.
  const decide = quoted.find((e) => e.slug === "decide");
  const depthMin = minOf(DEPTHS.map((d) => priceForDepth(d)));
  ok(decide?.fromUsd === depthMin && decide.quoteRange.maxUsd === priceForDepth("full") && Number(decide.price.slice(1)) === priceForDepth("plan"), `decide: from is the cheapest depth, the list price stays the default depth (${decide?.fromUsd}, ${decide?.price})`);
  for (const d of DEPTHS) {
    const q = await quote402("/api/decide", { task: "resolve an ENS name", depth: d });
    ok(q.usd === priceForDepth(d), `decide: depth ${d} is still quoted at its configured price (${q.usd})`);
  }
  const gateway = pricing.llmGateway?.tiers || [];
  ok(gateway.filter((t) => t.quoted).every((t) => t.fromUsd === pricing.endpoints.find((e) => e.path === t.path)?.fromUsd), "the gateway tier list reads the same floors");
  // Each gateway tier row against its own range, and not vacuously.
  const quotedTiers = gateway.filter((t) => t.quoted);
  ok(quotedTiers.length >= 4 && quotedTiers.every((t) => Number.isFinite(t.fromUsd) && t.fromUsd === pricing.endpoints.find((e) => e.path === t.path)?.quoteRange?.minUsd), `every quoted gateway tier row's fromUsd is its range's floor (${quotedTiers.map((t) => `${t.path} ${t.fromUsd}`).join(", ")})`);
  // Today every quoted /v1 row lists its floor as its price, so a row that
  // read the list price would serve the same numbers. The source is pinned
  // too: the tier rows take the floor from the one helper the helper checks
  // above cover (a floor under the list price is the from price).
  const serverSrc = serverSource();
  const tiersSrc = serverSrc.slice(serverSrc.indexOf("tiers: Object.entries(CATALOG)"), serverSrc.indexOf('.filter((t) => t.path.startsWith("/v1/"))'));
  ok(tiersSrc.length > 0 && /typeof def\.quote === "function" \? \{ quoted: true, fromUsd: fromUsdOf\(def\) \}/.test(tiersSrc), "the gateway tier rows take fromUsd from fromUsdOf(def), the range's floor, never the list price");

  // The connector and /api/find say the same floor. Every quoted row is read on
  // /api/find and on catalog.search and catalog.find (quoted: true, fromUsd the
  // range's floor, `price` kept); a listed flagship that is quoted reads "Paid
  // (from $X/call)" in tools/list. A fixed-price flagship is the control: flat,
  // with no quoted mark anywhere.
  {
    const rpc = async (method, params = {}) => {
      const t = await (await fetch(`${B}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).text();
      return JSON.parse(t.replace(/^[^{]*/, "").replace(/\n[\s\S]*$/, ""));
    };
    const callMeta = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result?.structuredContent || {};
    const listed = (await rpc("tools/list")).result?.tools || [];
    const fixed = pricing.endpoints.find((e) => e.slug === "weather-current");
    ok(fixed && !fixed.quoted, "control: weather-current is a fixed-price row");
    const pick = (rows, slug) => (rows || []).find((r) => r.slug === slug);
    for (const row of [...quoted, fixed]) {
      if (!row) continue;
      const label = row.quoted ? `from ${fromPriceLabel(row)}` : row.price;
      const wide = row.quoted ? row.quoteRange.maxUsd > row.quoteRange.minUsd : false;
      const want = (hit) => hit && hit.price === row.price && (row.quoted ? hit.quoted === true && hit.fromUsd === row.fromUsd : hit.quoted === undefined && hit.fromUsd === undefined);
      const found = await (await fetch(`${B}/api/find?q=${encodeURIComponent(row.slug)}&k=25`)).json();
      const f = pick(found.results, row.slug);
      ok(want(f), `${row.slug}: /api/find carries ${row.quoted ? `quoted and fromUsd ${row.fromUsd}` : "no quoted mark"} beside price ${row.price} (${JSON.stringify(f && { price: f.price, quoted: f.quoted, fromUsd: f.fromUsd })})`);
      const s = pick((await callMeta("catalog.search", { query: row.slug, limit: 25 })).results, row.slug);
      ok(want(s), `${row.slug}: catalog.search carries the same (${JSON.stringify(s && { price: s.price, quoted: s.quoted, fromUsd: s.fromUsd })})`);
      const c = pick((await callMeta("catalog.find", { task: row.slug, limit: 25 })).results, row.slug);
      ok(want(c), `${row.slug}: catalog.find carries the same (${JSON.stringify(c && { price: c.price, quoted: c.quoted, fromUsd: c.fromUsd })})`);
      const tool = listed.find((t) => t.title === row.name && /\bPaid \(/.test(t.description || ""));
      if (tool) {
        const shown = /\bPaid \(([^)]*)\/call\)/.exec(tool.description)?.[1];
        ok(shown === (wide ? label : row.price) && (!row.quoted || !wide || shown.startsWith("from ")), `${row.slug}: tools/list ${tool.name} reads Paid (${wide ? label : row.price}/call) (${shown})`);
      } else ok(row.slug !== "decide" && row.slug !== "decide-execute" && row.slug !== "weather-current", `${row.slug}: not a listed paid flagship here`);
    }
    // Credits are not offered on a route the credits gate refuses (decide-execute
    // buys from outside sellers); the control still offers them.
    const de = pick((await callMeta("catalog.search", { query: "decide-execute", limit: 25 })).results, "decide-execute");
    const wc = pick((await callMeta("catalog.search", { query: "weather-current", limit: 25 })).results, "weather-current");
    ok(de && /^paid /.test(de.access) && !/AGENT402_CREDITS_KEY|prepaid credits key/.test(de.access), `catalog.search: decide-execute's access offers no credits key (${de?.access})`);
    ok(wc && /prepaid credits key/.test(wc.access) && /AGENT402_CREDITS_KEY/.test(wc.access), `control: catalog.search still offers a credits key for weather-current (${wc?.access})`);
  }
  // The stdio package prints the same labels from a byte-identical copy.
  ok(readFileSync(new URL("../mcp/quoted-from.js", import.meta.url), "utf8") === readFileSync(new URL("../src/quoted-from.js", import.meta.url), "utf8"), "mcp/quoted-from.js is a byte-identical copy of src/quoted-from.js");
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  if (failed && srv) console.error(`--- server output (tail) ---\n${srv.log().slice(-3000)}`);
  await cleanup();
}
console.log(`\ntest-quoted-from-price: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
