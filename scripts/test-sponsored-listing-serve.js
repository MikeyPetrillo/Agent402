// Sponsored listings on a booted server (src/sponsored-listing.js wired in
// src/server.js, src/well-known-search.js, src/search-page.js, src/mcp-http.js):
//   - switch off: a campaign staged through the operator routes changes no
//     byte of /api/find, /.well-known/search (JSON and Markdown), the /search
//     page, catalog.find, catalog.search or tools/list; /sponsored and
//     /advertising-terms are 404; /llms.txt, /terms and /privacy name no ads;
//   - switch on: one labeled row in its own `sponsored` array after `results`
//     on every surface (a card on /search, a heading in Markdown); the organic
//     answer is the same bytes as the opted-out answer, and its `results` the
//     same as the switch-off boot's (organic order unchanged);
//   - no ad when the sponsored tool is the organic top pick, on a miss, or
//     opted out (sponsored=off, a JSON body, sponsored: false on MCP);
//   - pause, resume and end through the operator routes; the report names the
//     campaign and is refused (404) without the token, as every operator route is;
//   - a create that asks for cash, tokens or a crypto-funded budget is refused.
//
//   node scripts/test-sponsored-listing-serve.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const TOKEN = "sponsored-listing-operator-token-0123456789";
const ENV = { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, DISCOVERY_COMPUTE_PER_MIN: "600", DISCOVERY_COMPUTE_PER_HOUR: "60000", TRUST_PROXY_HOPS: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" };
const Q = "convert json to csv";
const op = { "x-operator-token": TOKEN, "content-type": "application/json" };
const campaignBody = (slug, over = {}) => ({
  slug,
  sponsor: { name: "Example Data Co", domain: "example-data.test" },
  advertiser: { legalName: "Example Data Co, Inc.", country: "US", legalNameVerifiedAt: "2026-12-09", legalNameSource: "business-registry" },
  screening: { sdnSearchedAt: "2026-12-09", sdnResult: "no-match", stripeScreened: true },
  funding: { method: "card", reference: "pi_3AbCdEfGh1234567" },
  budgetUsd: 25,
  ...over,
});

async function surfaces(base) {
  const text = async (url, init) => { const r = await fetch(url, init); return { status: r.status, body: await r.text() }; };
  let id = 0;
  const mcp = async (name, args) => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: name === "tools/list" ? "tools/list" : "tools/call", params: name === "tools/list" ? {} : { name, arguments: args } }) });
    const t = await r.text();
    const j = (r.headers.get("content-type") || "").includes("event-stream") ? JSON.parse(t.split("\n").find((l) => l.startsWith("data:")).slice(5).trim()) : JSON.parse(t);
    return j.result;
  };
  return {
    find: (q = Q, extra = "") => text(`${base}/api/find?q=${encodeURIComponent(q)}${extra}`),
    findPost: (body) => text(`${base}/api/find`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    wk: (q = Q, extra = "") => text(`${base}/.well-known/search?q=${encodeURIComponent(q)}${extra}`),
    wkMd: (q = Q) => text(`${base}/.well-known/search?q=${encodeURIComponent(q)}`, { headers: { accept: "text/markdown" } }),
    page: (q = Q, extra = "") => text(`${base}/search?q=${encodeURIComponent(q)}${extra}`),
    mcp,
    get: (p, headers = {}) => text(`${base}${p}`, { headers }),
    post: (p, body, headers = op) => text(`${base}${p}`, { method: "POST", headers, body: JSON.stringify(body) }),
  };
}
const without = (t, keys = ["sponsored", "sponsoredPolicy"]) => { const o = JSON.parse(t); for (const k of keys) delete o[k]; return JSON.stringify(o); };
// The ranking a boot answers: slug and score in order (a row's links carry the boot's own port).
const rank = (rows) => JSON.stringify(rows.map((r) => [r.slug, r.score]));
const sc = (result) => result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "{}");

// Boot A: switch off.
let offResults = null, offTools = null;
{
  const srv = await bootServer({ stores: "sponsored-off", env: { ...ENV, SPONSORED_LISTINGS: "" } });
  const s = await surfaces(srv.url);
  try {
    const before = { find: await s.find(), wk: await s.wk(), md: await s.wkMd(), page: await s.page(), mf: JSON.stringify(await s.mcp("catalog.find", { task: Q })), ms: JSON.stringify(await s.mcp("catalog.search", { query: Q })), list: JSON.stringify(await s.mcp("tools/list")) };
    offResults = rank(JSON.parse(before.find.body).results);
    offTools = JSON.parse(before.find.body).results.map((r) => r.slug);
    // Stage a campaign with the switch off (allowed; nothing shows).
    const slug = JSON.parse((await s.find(Q, "&k=25")).body).results.map((r) => r.slug).slice(1);
    let staged = null;
    for (const c of slug) { const r = await s.post("/__operator/sponsored/create", campaignBody(c)); if (r.status === 200) { staged = JSON.parse(r.body); break; } }
    ok(staged?.ok === true && staged.switchOn === false, `switch off: a campaign can be staged (${staged?.slug})`);
    const after = { find: await s.find(), wk: await s.wk(), md: await s.wkMd(), page: await s.page(), mf: JSON.stringify(await s.mcp("catalog.find", { task: Q })), ms: JSON.stringify(await s.mcp("catalog.search", { query: Q })), list: JSON.stringify(await s.mcp("tools/list")) };
    for (const k of Object.keys(before)) {
      const a = typeof before[k] === "string" ? before[k] : before[k].body;
      const b = typeof after[k] === "string" ? after[k] : after[k].body;
      ok(a === b && !/"sponsored"|sp-ad|Ad \(paid placement\)/.test(b), `switch off: ${k} is byte-identical with a campaign staged, and names no ad`);
    }
    ok((await s.get("/sponsored")).status === 404 && (await s.get("/advertising-terms")).status === 404, "switch off: /sponsored and /advertising-terms are 404");
    const llms = (await s.get("/llms.txt")).body, terms = (await s.get("/terms")).body, priv = (await s.get("/privacy")).body;
    ok(!/sponsored=off|Ranking and ads|Offers from ads/.test(llms + terms + priv), "switch off: /llms.txt, /terms and /privacy name no ads");
    ok(!/sponsored/.test(JSON.parse(after.list).tools.filter((t) => /catalog\.(find|search)/.test(t.name)).map((t) => JSON.stringify(t)).join("")), "switch off: catalog.find and catalog.search list no sponsored argument, schema or sentence");
  } finally { await srv.stop(); }
}

// Boot B: switch on. The operator's domain check reads TXT records from a
// file this suite writes (scripts/lib/sponsored-dns-preload.js).
const TMP = mkdtempSync(join(tmpdir(), "sponsored-serve-"));
const TXT = join(TMP, "txt.json");
writeFileSync(TXT, "{}");
{
  const srv = await bootServer({ stores: "sponsored-on", args: ["--import", "./scripts/lib/sponsored-dns-preload.js"], env: { ...ENV, SPONSORED_LISTINGS: "on", SPONSORED_TEST_TXT_FILE: TXT } });
  const s = await surfaces(srv.url);
  try {
    // Operator routes refuse without the token.
    for (const [m, p] of [["GET", "/__operator/sponsored.json"], ["POST", "/__operator/sponsored/create"], ["POST", "/__operator/sponsored/pause"], ["POST", "/__operator/sponsored/end"]]) {
      const r = m === "GET" ? await s.get(p) : await s.post(p, campaignBody("hash"), { "content-type": "application/json" });
      ok(r.status === 404, `${m} ${p} without the token is 404`);
    }
    // No cash path through the create route.
    for (const [label, over] of [["cash offer", { offer: { kind: "cash" } }], ["token offer", { offer: { kind: "token" } }], ["crypto budget", { funding: { method: "crypto", reference: "0xabc" } }], ["usdc budget", { funding: { method: "usdc", reference: "pi_3AbCdEfGh1234567" } }]]) {
      const r = await s.post("/__operator/sponsored/create", campaignBody(offTools[1] || "hash", over));
      ok(r.status === 400, `create refuses a ${label} (${r.status})`);
    }
    const top25 = JSON.parse((await s.find(Q, "&k=25")).body).results.map((r) => r.slug);
    let made = null;
    for (const c of top25.slice(1)) { const r = await s.post("/__operator/sponsored/create", campaignBody(c)); if (r.status === 200) { made = JSON.parse(r.body); break; } }
    ok(Boolean(made?.id) && made.status === "pending", `a campaign is created for a tool ranked below the top, pending its domain check (${made?.slug} ${made?.status})`);
    // Pending: no ad on any surface until the domain publishes the record (control for the verify below).
    ok(!("sponsored" in JSON.parse((await s.find()).body)), "a pending campaign shows no ad");
    ok((await s.post("/__operator/sponsored/verify", { id: made?.id })).status === 409, "the verify refuses while the domain publishes no record");
    writeFileSync(TXT, JSON.stringify({ [made.verification.host]: [made.verification.record] }));
    const verified = await s.post("/__operator/sponsored/verify", { id: made.id });
    ok(verified.status === 200 && JSON.parse(verified.body).status === "active", `once the domain publishes it, the campaign starts (${verified.status})`);
    // Organic answers and the ad.
    const on = await s.find();
    const out = await s.find(Q, "&sponsored=off");
    const body = JSON.parse(on.body);
    const keys = Object.keys(body);
    ok(Array.isArray(body.sponsored) && body.sponsored.length === 1 && keys.indexOf("sponsored") > keys.indexOf("results") && keys.at(-1) === "sponsoredPolicy", "/api/find: one ad in its own array after results");
    const row = body.sponsored[0];
    ok(row.sponsored === true && row.label === "Ad" && row.sponsor?.name === "Example Data Co" && /^Ad: Example Data Co paid Agent402/.test(row.disclosure) && row.slug === made.slug && row.offer?.kind === "first-call" && row.organicPosition > 1 && !("score" in row), "/api/find: the row is labeled in fields and names the offer and the organic position");
    ok(!body.results.some((r) => r.sponsored) && rank(body.results) === offResults, "/api/find: results are the switch-off boot's results, in the same order (organic order unchanged)");
    ok(without(on.body) === out.body && !/"sponsored"/.test(out.body), "/api/find: the answer less its ad is byte-identical to the opted-out answer");
    const post = JSON.parse((await s.findPost({ q: Q, sponsored: "off" })).body);
    ok(!("sponsored" in post) && Array.isArray(JSON.parse((await s.findPost({ q: Q })).body).sponsored), "POST /api/find: sponsored off in the body leaves the ad out; without it the ad is there");
    // Top pick and miss controls.
    const topAnswer = JSON.parse((await s.find(made.slug.replace(/-/g, " "))).body);
    ok(topAnswer.results?.[0]?.slug === made.slug && !("sponsored" in topAnswer), `no ad when the sponsored tool is the organic top pick ("${made.slug.replace(/-/g, " ")}" tops with ${topAnswer.results?.[0]?.slug})`);
    ok(!("sponsored" in JSON.parse((await s.find("qwzxv plorbt nnnq")).body)), "no ad on a miss");
    // The site search.
    const wk = JSON.parse((await s.wk()).body);
    ok(wk.sponsored?.[0]?.label === "Ad" && Object.keys(wk).indexOf("sponsored") > Object.keys(wk).indexOf("results") && !wk.results.some((r) => r.sponsored), "/.well-known/search: the ad passes through after results, never merged");
    ok(!("sponsored" in JSON.parse((await s.wk(Q, "&sponsored=off")).body)), "/.well-known/search: sponsored=off leaves it out");
    const md = (await s.wkMd()).body;
    ok(md.indexOf("## Ad (paid placement)") > md.indexOf("matching tools") && /\*\*Ad\.\*\*/.test(md), "/.well-known/search Markdown: the ad follows the organic list under its own heading, label first");
    // The /search page.
    const page = (await s.page()).body;
    ok(/class="sp-group sp-ad" aria-label="Ad"/.test(page) && page.indexOf("sp-ad\"") > page.indexOf("aria-label=\"Tools\"") && /paid for by Example Data Co/.test(page), "/search: a separate card labeled Ad after the results");
    {
      const at = page.indexOf('<section class="sp-group sp-ad"'), card = at < 0 ? "" : page.slice(at, page.indexOf("</section>", at) + 10);
      const text = card.replace(/<[^>]+>/g, "\n").split("\n").map((x) => x.trim()).filter(Boolean);
      ok(card.startsWith('<section class="sp-group sp-ad" aria-label="Ad"><h2 class="sp-ad-label">Ad: paid for by Example Data Co</h2>') && text[0] === "Ad: paid for by Example Data Co" && (card.match(/<h2[\s>]/g) || []).length === 1, "/search: the card's first text is the label Ad: paid for by, as its one heading (" + String(text[0]).slice(0, 60) + ")");
      ok(/^Ad: Example Data Co paid Agent402 to show this tool here/.test(text[text.length - 2] || "") && /ranked only by how well each tool matches your search\.$/.test(text[text.length - 2] || "") && text[text.length - 1] === "About ads" && /<a href="[^"]*\/sponsored">About ads<\/a><\/p><\/section>$/.test(card) && /a call, first call free for a new wallet/.test(card), "/search: the price words, the whole disclosure sentence and the About ads link are shown");
      ok(new RegExp('<h3><a href="/tools/' + made.slug + '">[^<]+</a></h3>').test(card) && !/sp-ad-says|The seller says|\sstyle=|<img|<script|ml-sr|aria-hidden/.test(card), "/search: the tool's link is its own page, and our catalog words are not set as a seller's");
    }
    ok(!/sp-ad/.test((await s.page(Q, "&sponsored=off")).body), "/search: sponsored=off leaves the card out");
    // The connector.
    const mf = await s.mcp("catalog.find", { task: Q });
    const mfj = sc(mf);
    ok(mfj.sponsored?.[0]?.sponsored === true && /tell the person you act for/.test(mfj.sponsored[0].disclosure) && /"label":\s*"Ad"/.test(mf.content?.[0]?.text || "") && /paid Agent402 to show this tool/.test(mf.content?.[0]?.text || ""), "catalog.find: the ad in its own list, with the disclosure in the text block too");
    ok(!("sponsored" in sc(await s.mcp("catalog.find", { task: Q, sponsored: false }))), "catalog.find: sponsored: false leaves it out");
    const ms = sc(await s.mcp("catalog.search", { query: Q }));
    ok(!ms.sponsored || (ms.sponsored[0].label === "Ad" && !ms.results.some((r) => r.sponsored)), `catalog.search: an ad, when shown, is apart from results (${ms.sponsored ? "shown" : "not shown"})`);
    const tl = (await s.mcp("tools/list")).tools.filter((t) => /catalog\.(find|search)/.test(t.name));
    ok(tl.length === 2 && tl.every((t) => t.inputSchema.properties.sponsored && t.outputSchema.properties.sponsored && /sponsored: false/.test(t.description)), "tools/list: catalog.find and catalog.search name the opt-out and declare the ad list");
    // Pages and copy.
    ok((await s.get("/sponsored")).status === 200 && (await s.get("/advertising-terms")).status === 200, "switch on: /sponsored and /advertising-terms are served");
    ok(/sponsored=off/.test((await s.get("/llms.txt")).body) && /Ranking and ads/.test((await s.get("/terms")).body) && /Offers from ads/.test((await s.get("/privacy")).body), "switch on: /llms.txt, /terms and /privacy carry the ad text");
    // Pause, resume, end.
    let r = await s.post("/__operator/sponsored/pause", { id: made.id, paused: true });
    ok(r.status === 200 && !("sponsored" in JSON.parse((await s.find()).body)), "a paused campaign shows no ad");
    r = await s.post("/__operator/sponsored/pause", { id: made.id, paused: false });
    ok(r.status === 200 && "sponsored" in JSON.parse((await s.find()).body), "resumed, it shows again");
    r = await s.post("/__operator/sponsored/end", { id: made.id });
    ok(r.status === 200 && !("sponsored" in JSON.parse((await s.find()).body)), "an ended campaign shows no ad");
    ok((await s.post("/__operator/sponsored/pause", { id: made.id, paused: false })).status === 409, "an ended campaign cannot be resumed");
    const rep = JSON.parse((await s.get("/__operator/sponsored.json", { "x-operator-token": TOKEN })).body);
    const c = rep.campaigns?.find((x) => x.id === made.id);
    ok(rep.enabled === true && rep.feeBps === 5000 && c?.status === "ended" && c.unspentUsd === 25 && c.funding.method === "card" && c.impressionsToday >= 1, "the operator report names the ended campaign, its unspent budget and today's impressions");
    ok(!/example-data\.test|Example Data Co/.test((await s.get("/api/stats")).body + (await s.get("/api/gateway-status")).body), "no public status surface names the campaign");
  } finally { await srv.stop(); }
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
