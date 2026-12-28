// The operator's own searches are not demand (2026-11-22). A /api/find or
// connector catalog.find that carries a valid X-Operator-Token records no
// find-miss wish; the same miss without it (or with a wrong token) records
// one. On this public surface the header is the only operator credential
// read, every answer varies on it, and the operator's answer is private,
// no-store (operatorView; a wrong token gets the public answer). Booted free-mode server, port 0, its own stores.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const TOKEN = "operator-quiet-test-token-0123456789";
const srv = await bootServer({ stores: "find-operator-quiet", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
const base = srv.url;
const clusters = async () => {
  const r = await fetch(`${base}/__operator/wishes.json?limit=500`, { headers: { "X-Operator-Token": TOKEN } });
  return new Set(((await r.json()).clusters || []).map((c) => c.text));
};
const find = (q, headers = {}) => fetch(`${base}/api/find?q=${encodeURIComponent(q)}`, { headers });
const mcpFind = async (task, headers = {}) => {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.find", arguments: { task } } }),
  });
  await r.text();
  return r;
};
// Each query is a distinct capability gap, so no cache hit stands in for a computation.
const MISS = { tok: "knit me a woolen scarf", none: "repaint my garden fence", wrong: "tune my violin strings", mcpTok: "paint my kitchen cabinets", mcpNone: "groom my poodle tomorrow" };
try {
  const vary = (r) => (r.headers.get("vary") || "").toLowerCase().includes("x-operator-token");
  const noStore = (r) => /private/.test(r.headers.get("cache-control") || "") && /no-store/.test(r.headers.get("cache-control") || "");

  const a = await find(MISS.tok, { "X-Operator-Token": TOKEN });
  const aBody = await a.json();
  ok(a.status === 200 && (aBody.weakMatches === true || aBody.count === 0 || aBody.rarestTermCovered === false), `the operator's query is still answered as a miss (status ${a.status})`);
  ok(vary(a) && noStore(a), `with the token the answer varies on the header and is private, no-store (vary "${a.headers.get("vary")}", cache-control "${a.headers.get("cache-control")}")`);

  const b = await find(MISS.none);
  await b.json();
  ok(vary(b) && !noStore(b), `without the header the answer still varies on it and keeps its public caching (cache-control "${b.headers.get("cache-control")}")`);

  const c = await find(MISS.wrong, { "X-Operator-Token": "not-the-token" });
  await c.json();
  ok(vary(c) && !noStore(c), "a wrong token gets the public answer (keyed on the header, shared caching)");

  await mcpFind(MISS.mcpTok, { "X-Operator-Token": TOKEN });
  const d = await mcpFind(MISS.mcpNone);
  ok(vary(d), "the connector's answer varies on the operator header");

  const seen = await clusters();
  ok(!seen.has(MISS.tok), "a /api/find miss with the operator token records no wish");
  ok(seen.has(MISS.none), "the same kind of miss without the header records one");
  ok(seen.has(MISS.wrong), "a wrong token is not the operator: its miss records one");
  ok(!seen.has(MISS.mcpTok), "a catalog.find miss with the operator token records no wish");
  ok(seen.has(MISS.mcpNone), "a catalog.find miss without it records one");

  // The board's served check (wishServedScore, handed to the operator console
  // by bindLate): a wish the catalog serves carries its closest match. With
  // the binding gone the annotation's TypeError is swallowed and no cluster
  // carries one, so this reads it on the live board.
  const served = "convert a json document to yaml";
  const w = await fetch(`${base}/api/wish`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ need: served }) });
  await w.text();
  ok(w.status === 200, `a wish the catalog serves is recorded (status ${w.status})`);
  const board = await (await fetch(`${base}/__operator/wishes.json?limit=500`, { headers: { "X-Operator-Token": TOKEN } })).json();
  const hit = (board.clusters || []).find((c) => c.text === served);
  ok(!!hit && typeof hit.closestMatch?.slug === "string" && hit.closestMatch.score >= 45, `the matching wish cluster carries closestMatch on the operator board (${JSON.stringify(hit?.closestMatch)})`);
  // Under the score floor, but the first tool is named by the need's own words.
  const plain = "live bitcoin price in usd";
  await (await fetch(`${base}/api/wish`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ need: plain }) })).text();
  const again = await (await fetch(`${base}/__operator/wishes.json?limit=500`, { headers: { "X-Operator-Token": TOKEN } })).json();
  const price = (again.clusters || []).find((c) => c.text === plain);
  ok(price?.closestMatch?.slug === "crypto-price" && !(again.clusters || []).find((c) => c.text === MISS.none)?.closestMatch, `a need the first tool is named for carries it whatever it scored, and a real gap carries none (${JSON.stringify(price?.closestMatch)})`);
  const html = await (await fetch(`${base}/__operator/wishes`, { headers: { "X-Operator-Token": TOKEN } })).text();
  ok(!!hit?.closestMatch && html.includes(hit.closestMatch.slug), "the HTML board names the match too");
} finally {
  await srv.stop();
}
// The paid report over the real catalog: what we sell is never listed as a gap,
// and what we do not sell still is.
{
  const dir = mkdtempSync(join(tmpdir(), "radar-board-")), file = join(dir, "wishes.jsonl"), now = Date.now();
  // Two outside sellers: one named for its price, one that only mentions it.
  const seller = (origin, name, route, description, price) => JSON.stringify([origin, { manifest: { name: "Example", homepage: origin }, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1], payToByNetwork: { "eip155:8453": "0x3333333333333333333333333333333333333333" }, tools: [{ seller: origin, route, slug: route.slice(1), name, description, method: "GET", price, networks: ["eip155:8453"] }] }]);
  writeFileSync(join(dir, "index.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: 2 }), seller("https://one.example", "Bitcoin price", "/bitcoin-price", "The price of one bitcoin.", "$0.02"), seller("https://two.example", "Garden notes", "/notes", "Notes that mention an ocr reader once.", "$0.70")].join("\n") + "\n");
  const needs = [["live bitcoin price in usd", 2], ["bitcoin price today", 2], ["repaint my garden fence", 1], ["knit me a woolen scarf", 2], ["read the text in a screenshot", 2]];
  writeFileSync(file, needs.flatMap(([need, n]) => Array.from({ length: n }, (_, i) => JSON.stringify({ need, source: "find-miss", ts: Date.now() - (i + 1) * 3_600_000 * 30, caller: `c${need.length}${i}` }))).join("\n") + "\n");
  const sold = await bootServer({ stores: "radar-board", env: { FREE_MODE: "true", WISH_FILE: file, INDEX_CACHE_FILE: join(dir, "index.json"), INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  try {
    const { whatToBuild, summary, topics } = await (await fetch(`${sold.url}/api/demand-radar`)).json();
    const crypto = topics?.find((t) => /^Crypto/.test(t.topic));
    ok(crypto?.servedHere >= 1 && crypto.notServedHere === 0 && crypto.closestTools[0]?.slug === "crypto-price", `the paid report reads a live price request as served by crypto-price (${JSON.stringify(crypto)})`);
    // Outside supply is read apart from the board, so it is there a moment later.
    let out = topics;
    await waitUntil(async () => {
      if (!out.some((t) => t.outsideSellers?.state === "not checked")) return true;
      out = (await (await fetch(`${sold.url}/api/demand-radar`)).json()).topics;
      return false;
    }, { stepMs: 500 });
    const supply = (re) => JSON.stringify(out.find((t) => re.test(t.topic))?.outsideSellers);
    ok(supply(/^Crypto/) === '{"state":"offered","listings":1,"sellers":1,"lowestUsd":0.02,"middleUsd":0.02,"highestUsd":0.02}' && supply(/^Images/) === '{"state":"unclear"}', `outside supply is read from the live index: named for it counts, mentioned in passing does not (${supply(/^Crypto/)} ${supply(/^Images/)})`);
    ok(!whatToBuild.some((t) => /^Crypto/.test(t.topic)), "and does not list crypto prices among what to build");
    const bad = await fetch(`${sold.url}/api/demand-radar?sort=bogus&limit=500`), said = await bad.json();
    ok(bad.status === 400 && /callers, count, recent/.test(said.error), `an option it cannot read is a 400 that names the accepted values (${bad.status} ${said.error})`);
    for (const [q, want] of [["read the text in a screenshot", "image-ocr"], ["extract the words from this photo", "image-ocr"], ["take a screenshot of a page", "screenshot"], ["split semicolon-delimited rows", "csv-to-json"]]) {
      const top = (await (await fetch(`${sold.url}/api/find?q=${encodeURIComponent(q)}&record=false`)).json()).results?.[0]?.slug;
      ok(top === want, `"${q}" finds ${want} first (${top})`);
    }
    ok(topics.some((t) => t.closestTools?.some((c) => c.slug === "image-ocr")) && !topics.some((t) => t.closestTools?.some((c) => c.slug === "screenshot")), "and the report names the picture reader for it, not the tool that takes screenshots");
    ok(summary.notServedHere === 2, `control: two needs no tool here serves are still counted as gaps (${summary.notServedHere})`);
  } finally { await sold.stop(); }
}
// While the seller index is still loading, "no outside seller does this" is not
// known, so the same public miss is answered and recorded by neither surface.
// The first crawl starts 30 s after boot; this reads the board well before.
{
  const loading = await bootServer({ stores: "find-index-loading", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "on", INDEX_FIRST_CRAWL_DELAY_MS: "9999999", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  try {
    const r = await (await fetch(`${loading.url}/api/find?q=${encodeURIComponent(MISS.none)}`)).json();
    ok(r.indexing === true && /POST \/api\/wish/.test(r.hint || ""), `a miss while the index loads is still answered, with the wish hint (${r.indexState}, ${r.hint})`);
    await (await fetch(`${loading.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.find", arguments: { task: MISS.mcpNone } } }) })).text();
    const b = await (await fetch(`${loading.url}/__operator/wishes.json?limit=500`, { headers: { "X-Operator-Token": TOKEN } })).json();
    ok(Array.isArray(b.clusters) && b.clusters.length === 0, `neither search is recorded as demand (${JSON.stringify((b.clusters || []).map((c) => c.text))})`);
    const radar = await fetch(`${loading.url}/api/demand-radar`), said = await radar.json();
    ok(radar.status === 503 && radar.headers.get("retry-after") === "600" && /Try again in 10 minutes/.test(said.error), `the paid report is refused, with when to come back, while outside sellers can't be read (${radar.status} ${radar.headers.get("retry-after")} ${said.error})`);
    const odd = await fetch(`${loading.url}/api/demand-radar?days=30&sort=newest`), why = await odd.json();
    ok(odd.status === 400 && /"sort" must be one of/.test(why.error) && !/days/.test(why.error), `a wrong value of a real option is a 400, an unknown name is not the reason (${odd.status} ${why.error})`);
  } finally { await loading.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
