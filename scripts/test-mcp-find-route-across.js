// test-mcp-find-route-across - the hosted connector's catalog.find hands a
// task no tool of ours does to the router, as /api/find does: when the
// server's outside-seller check (externalServes, src/server.js) says an
// indexed seller does the task, the answer carries routeAcross, the same hint
// /api/find writes (markWeakMatches, src/find.js), and every row is weak; with
// no such seller, or on a mount without the check, it keeps the wish hint.
// A task a tool of ours does never asks the check at all.
// Offline: a bare express app + mountMcp over a stub catalog.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.FREE_MODE = "true";
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_SYNC_ON_START = "false";

import express from "express";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "a402-mcp-route-across-"));
process.env.REFUND_DB_DIR = TMP;

const { mountMcp } = await import("../src/mcp-http.js");
const { markWeakMatches } = await import("../src/find.js");
const { SEARCH_TOOLS } = await import("../src/tools/search.js");
const { KIT } = await import("../src/tools/kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// The near names a gap task used to be handed: the video search and the email validators.
const CATALOG = {};
for (const t of [...SEARCH_TOOLS, ...KIT]) CATALOG[t.route] = t;

const { getWishesAggregate } = await import("../src/wish.js");
const onBoard = (q) => getWishesAggregate({ detailed: true, limit: 500 }).clusters.some((c) => c.text === q);
const asked = [];
const servedBy = new Set(["youtube video transcript", "send an sms"]);
async function mount(externalServes) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  mountMcp(app, CATALOG, { baseUrl: "http://localhost", isComputePayable: () => true, taskStoreDir: join(TMP, `store-${randomUUID()}`), ...(externalServes ? { externalServes } : {}) });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let id = 0;
  const find = async (task) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "catalog.find", arguments: { task } } }),
    });
    const text = await res.text();
    const j = (res.headers.get("content-type") || "").includes("event-stream") ? JSON.parse(text.split("\n").find((l) => l.startsWith("data:")).slice(5).trim()) : JSON.parse(text);
    return j.result?.structuredContent ?? JSON.parse(j.result?.content?.[0]?.text || "{}");
  };
  return { find, close: () => new Promise((r) => server.close(r)) };
}

const WANT_HINT = markWeakMatches({ results: [] }, "x").hint;
const link = (q) => `http://localhost/api/route?q=${encodeURIComponent(q)}&include=external`;

try {
  const withCheck = await mount(async (task) => { asked.push(task); return servedBy.has(task); });
  // A gap task an outside seller does: the router link, every row weak, /api/find's hint.
  for (const q of servedBy) {
    const r = await withCheck.find(q);
    ok(r.routeAcross === link(q) && r.hint === WANT_HINT && r.weakMatches === true, `"${q}": routeAcross and /api/find's hint (hint ${JSON.stringify(r.hint)}, routeAcross ${r.routeAcross})`);
    ok(Array.isArray(r.results) && r.results.every((x) => x.weak === true), `"${q}": every near-name row is marked weak (${(r.results || []).map((x) => `${x.slug}:${x.weak}`).join(",")})`);
  }
  // A gap task no outside seller does: the wish hint, no router link.
  {
    const q = "send a physical letter";
    const r = await withCheck.find(q);
    ok(asked.includes(q) && !("routeAcross" in r) && /POST \/api\/wish/.test(String(r.hint || r.message || "")), `"${q}": no outside seller, so the wish hint and no routeAcross (${r.hint || r.message})`);
  }
  // A task a tool of ours does: the check is never asked and nothing changes.
  {
    asked.length = 0;
    const r = await withCheck.find("validate an email address");
    ok(asked.length === 0 && !("routeAcross" in r) && !("hint" in r) && r.results?.[0] && !("weak" in r.results[0]), `a task we serve asks no outside check and carries no hint (top ${r.results?.[0]?.slug}, asked ${asked.length})`);
  }
  // A question about how to call a tool names no task: a worked sample, no
  // wish hint, no outside check, no ranked rows (src/find.js usageQuestion).
  {
    asked.length = 0;
    const r = await withCheck.find("simple example of how to use this tool");
    ok(asked.length === 0 && Array.isArray(r.results) && r.results.length === 0 && !("hint" in r) && !("routeAcross" in r) && r.sample?.slug === "csv-to-json" && r.sample.callWith?.arguments?.slug === "csv-to-json" && typeof r.sample.callWith.arguments.params?.csv === "string" && /catalog\.find/.test(r.message), `a usage question answers a worked sample, not a miss (${JSON.stringify(r).slice(0, 160)})`);
    const c = await withCheck.find("example of how to use csv-to-json");
    ok(c.results?.[0]?.slug === "csv-to-json" && !("sample" in c), `CONTROL: a usage question that names the tool ranks it (${c.results?.[0]?.slug})`);
  }
  // A pasted address or host that names no indexed seller (a token contract,
  // a mint, a site) is a task like any other: the outside check is asked and
  // the router link offered, with no seller block. One that names an indexed
  // seller keeps its block and is not handed to the router.
  {
    const idx = await import("../src/x402-index.js");
    const SELLER = "https://api.routeacross-seller.example";
    const PAYTO = "0x5eA11e7000000000000000000000000000000c33";
    idx.__testSeedCache([[SELLER, { manifest: { name: "routeacross seller", homepage: SELLER }, fetchedAt: Date.now(), source: "manifest", error: null, history: [1, 1, 1],
      tools: [{ seller: SELLER, route: "/v1/thing", slug: "thing", name: "Thing", description: "A thing.", method: "GET", price: "$0.01", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAYTO } }] }]]);
    await idx.warmSellerLookup({ force: true });
    const TOKEN_CONTRACT = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const HOST = "unindexed-site.example";
    for (const q of [TOKEN_CONTRACT, MINT, HOST]) servedBy.add(q);
    for (const q of [TOKEN_CONTRACT, MINT, HOST]) {
      asked.length = 0;
      const r = await withCheck.find(q);
      ok(!("seller" in r) && asked.includes(q) && r.routeAcross === link(q), `"${q.slice(0, 24)}" names no indexed seller: no seller block, the outside check asked, routeAcross offered (${JSON.stringify(r).slice(0, 200)})`);
    }
    for (const q of [PAYTO, "api.routeacross-seller.example"]) {
      asked.length = 0;
      const r = await withCheck.find(q);
      ok(r.seller?.listed === true && r.seller.host === "api.routeacross-seller.example" && !("routeAcross" in r) && asked.length === 0, `CONTROL: "${q.slice(0, 24)}" names an indexed seller and keeps its block (${JSON.stringify(r.seller)?.slice(0, 120)})`);
    }
  }
  // A check that throws reads as no seller: the answer is the wish hint, never an error.
  await withCheck.close();
  const throwing = await mount(async () => { throw new Error("index down"); });
  {
    const r = await throwing.find("youtube video transcript");
    ok(!("routeAcross" in r) && /POST \/api\/wish/.test(String(r.hint || "")), `a failing outside check leaves the wish hint (${r.hint})`);
  }
  // The outside sellers were not read, so the search is no evidence that no
  // tool does this: it is not recorded as demand. A check that was read and
  // found none is.
  const unread = "knit me a woolen hat", read = "knit me a woolen glove";
  await throwing.find(unread);
  ok(!onBoard(unread), "a search whose outside check failed records no wish");
  await throwing.close();
  for (const [answer, q, want] of [[null, unread, false], [false, read, true]]) {
    const m = await mount(async () => answer);
    await m.find(q);
    ok(onBoard(q) === want, `an outside check that answers ${answer} ${want ? "records the miss" : "records no wish"}`);
    await m.close();
  }
  // A mount without the check (a scoped or test mount) keeps the wish hint.
  const bare = await mount(null);
  {
    const r = await bare.find("youtube video transcript");
    ok(!("routeAcross" in r) && /POST \/api\/wish/.test(String(r.hint || "")), `a mount without the check keeps the wish hint (${r.hint})`);
  }
  await bare.close();
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
