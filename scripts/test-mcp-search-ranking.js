// Smoke test for the MCP catalog.search ranker against the *live* catalog.
//
// test-find-ranking.js locks the HTTP /api/find ranker on natural-language
// agent queries. The MCP connector's `catalog.search` tool is a separate ranker
// (searchTools() in src/mcp-http.js, slug-exact / slug-includes /
// hay-includes, simpler than findTools), and it's the surface most
// directory-installed clients (Claude
// Desktop, Cursor, Smithery, mcp.so installs) hit first. A drift in this
// ranker degrades discoverability for those clients silently, even when
// /api/find still looks fine.
//
// This test boots a FREE_MODE server, drives the MCP endpoint over JSON-RPC,
// and locks top-1 (or top-N) slugs for a curated set of phrasings. If a
// ranking change quietly demotes the obvious tool, this will tell you before
// an MCP client does.
//
//   node scripts/test-mcp-search-ranking.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { STOCK_SLUGS, stockToolServed } from "../src/tools/stock-provider.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); proc.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

let nextId = 1;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const ct = (res.headers.get("content-type") || "").split(";")[0];
  if (ct === "text/event-stream") {
    const text = await res.text();
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
    return JSON.parse(data);
  }
  if (!res.ok) throw new Error(`${method} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// top1: the slug an MCP client would obviously expect at rank 1 for this query.
// topN: a looser lock — the slug must appear in the top N. search_tools keeps
// bare "to" as a scoring term (no stopword strip, unlike findTools), so
// x-to-y-slug queries go in TOPN rather than TOP1.
const TOP1 = [
  ["qr code",                       "qr"],
  // A page or a text goes to summarize; a PDF still goes to pdf-summarize.
  ["what is in this photo",         "image-describe"],
  ["is there a cat in this picture", "image-describe"],
  ["image understanding",           "image-describe"],
  ["summarize a news article about renewable energy", "summarize"],
  ["summarize a web page url",      "summarize"],
  ["summarize text",                "summarize"],
  ["summarize this pdf report",     "pdf-summarize"],
  ["summarize this pdf",            "pdf-summarize"],
  ["pdf summary",                   "pdf-summarize"],
  ["whois lookup",                  "whois"],
  ["geocode city",                   "place-lookup"],
  ["validate email",                "email-validate"],
  ["stock quote",                   "stock-quote"],
  ["weather forecast",              "weather-forecast"],
  ["jwt decode",                    "jwt-decode"],
  ["image ocr",                     "image-ocr"],
  ["generate uuid",                  "uuid"],
  ["spf check",                     "spf-check"],
  ["earthquakes",                   "earthquakes"],
];

const TOPN = [
  // `pdf` slug-exact-matches the "pdf" token (+10) and outranks `pdf-info` for
  // any "pdf <qualifier>" query — that's the simple ranker correctly preferring
  // the umbrella slug. Just lock that pdf-info is *visible* for the extractor
  // query, since it's the right answer for that intent.
  ["pdf metadata",                  "pdf-info", 5],
  // The pairwise convert-* slugs are retired: any unit-conversion phrasing
  // must surface the parametric unit-convert. search_tools has no stopword
  // strip, so the bare "to" term hands every x-to-y slug +4 — unit-convert's
  // curated unit-word tags (miles/kilometers/…) are what keep it above that
  // crowd. Top-N lock: it must be visible in the top K for both directions.
  ["convert kilometers to miles",   "unit-convert", 5],
  ["convert miles to kilometers",   "unit-convert", 5],
  ["html to markdown",              "html-to-markdown", 3],
  ["markdown to html",              "markdown-to-html", 3],
];

const searchSlugs = async (query, limit = 5) => {
  const r = await rpc("tools/call", { name: "catalog.search", arguments: { query, limit } });
  if (r.result?.isError) throw new Error(`catalog.search "${query}" returned isError: ${r.result?.content?.[0]?.text ?? ""}`);
  const text = r.result?.content?.[0]?.text ?? "";
  try {
    const parsed = JSON.parse(text);
    return (parsed.results || []).map((x) => x.slug);
  } catch {
    // No-match returns a plain-text "No tools matched …" string — surface as empty.
    return [];
  }
};

try {
  // Boot wait — server initializes the catalog + free-slug set before /mcp is useful.
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  // Sanity: MCP surface is up and the connector exposes search_tools.
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-mcp-search-ranking", version: "0.0.0" },
  });
  ok(init.result?.serverInfo?.name === "agent402", `initialize returns serverInfo.name=agent402`);

  const list = await rpc("tools/list", {});
  const names = (list.result?.tools ?? []).map((t) => t.name);
  ok(names.includes("catalog.search"), `tools/list exposes catalog.search (got ${names.join(",")})`);

  // A stock tool is listed only with an active stock provider (this boot's env).
  for (const [q, expected] of TOP1.filter(([, slug]) => stockToolServed(slug) || !STOCK_SLUGS.has(slug))) {
    const found = await searchSlugs(q, 3);
    ok(found[0] === expected, `mcp top-1 for "${q}" is ${expected} (got ${found.join(",") || "none"})`);
  }
  for (const [q, expected, k] of TOPN) {
    const found = await searchSlugs(q, k);
    ok(found.includes(expected), `mcp top-${k} for "${q}" includes ${expected} (got ${found.join(",") || "none"})`);
  }

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
