// Searches counted by topic (src/search-counts.js): one per answered search on
// /api/find, /.well-known/search and the connector's catalog.find, a cached
// answer included; numbers only, never the words; record=false and our own
// checks left out; kept over a restart and added up across servers; and what
// the paid report shows of it: whole weeks, "fewer than 5", never a single day.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const dir = mkdtempSync(join(tmpdir(), "search-counts-"));
const DAY = 86_400_000, dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const said = [];
for (const k of ["log", "warn", "error"]) { const own = console[k]; console[k] = (...a) => { said.push(a.map(String).join(" ")); own(...a); }; }
const heard = (re) => said.filter((l) => re.test(l) && !/^(ok|FAIL) /.test(l)).length;

// --- the counter ------------------------------------------------------------------
process.env.SEARCH_COUNTS_FILE = join(dir, "unit.json");
const A = await import("../src/search-counts.js");
const B = await import("../src/search-counts.js?second"); // a second server on the same store
const { FIND_WEAK_SCORE, searchMatched, searchSection, searchTotals } = A;
{
  const row = (score) => ({ results: [{ slug: "a", score }] });
  ok(searchMatched({ ...row(FIND_WEAK_SCORE), rarestTermCovered: true }) && searchMatched(row(9)), "a first tool at the floor or over it is a match");
  ok(!searchMatched(row(2)) && !searchMatched({ ...row(40), rarestTermCovered: false }) && !searchMatched({ results: [] }) && !searchMatched(null) && !searchMatched({ ...row(9), usageQuestion: {} }), "under it, without the word the task turns on, with no row, or a question about calling us, is not");
  const plan = (...m) => ({ ...row(9), plan: { steps: m.map((match) => ({ match })) } });
  ok(searchMatched(plan("strong", "strong")) && !searchMatched(plan("strong", "weak")), "a task of several steps is matched only when every step is");
}
const T0 = Date.parse("2027-01-10T12:00:00Z");
{
  const words = "live bitcoin price for zanzibarquux";
  A.noteSearch(words, true, T0); A.noteSearch(words, false, T0); A.noteSearch("Bitcoin candles", true, T0);
  ok(!A.noteSearch("   ", true, T0) && !A.noteSearch(undefined, true, T0), "an empty search counts nothing");
  ok(!A.noteSearch({ toString() { throw new Error("zanzibarquux"); } }, true, T0), "text that can't be read never throws");
  ok(JSON.stringify(A.__pendingForTest()) === JSON.stringify({ "2027-01-10": { "crypto-prices": [2, 1] } }), `memory holds a day, a topic and two numbers (${JSON.stringify(A.__pendingForTest())})`);
  B.noteSearch("convert miles to kilometers", true, T0);
  await Promise.all([A.flushSearchCounts({ now: T0 }), A.flushSearchCounts({ now: T0 })]); await B.flushSearchCounts({ now: T0 });
  A.noteSearch("btc price", true, T0); await A.flushSearchCounts({ now: T0 });
  const want = { since: "2027-01-10", days: { "2027-01-10": { "crypto-prices": [3, 1], units: [1, 0] } } };
  ok(JSON.stringify(await B.readSearchCounts()) === JSON.stringify(want), `two servers add to one store and neither drops the other's (${readFileSync(process.env.SEARCH_COUNTS_FILE, "utf8")})`);
  ok(!/zanzibar|bitcoin|miles/i.test(readFileSync(process.env.SEARCH_COUNTS_FILE, "utf8")), "no word of a search is in the store");
  const later = T0 + 179 * DAY;
  await A.flushSearchCounts({ now: later });
  ok((await A.readSearchCounts()).days["2027-01-10"], "a day is kept for the report's 180 days");
  await A.flushSearchCounts({ now: later + DAY });
  const gone = await A.readSearchCounts();
  ok(!Object.keys(gone.days).length && gone.since === "2027-01-10", "and deleted on the next, with no search needed; the day counting began stays");
}
{
  process.env.SEARCH_COUNTS_FILE = join(dir, "unit.json", "not-a-folder", "x.json"); // cannot be written
  A.__resetSearchCounts();
  A.noteSearch("bitcoin zanzibarquux", true, T0);
  const r = await A.flushSearchCounts({ now: T0 });
  ok(r.ok === false && A.__pendingForTest()["2027-01-10"]["crypto-prices"][0] === 1, "a failed write keeps the numbers");
  process.env.SEARCH_COUNTS_FILE = join(dir, "late.json");
  const held = A.__pendingForTest(); A.__resetSearchCounts();
  for (const [d, t] of Object.entries(held)) for (const [, n] of Object.entries(t)) for (let i = 0; i < n[0]; i++) A.noteSearch("bitcoin", true, Date.parse(`${d}T01:00:00Z`));
  await A.flushSearchCounts({ now: T0 });
  ok((await A.readSearchCounts()).days["2027-01-10"]["crypto-prices"][0] === 1, "and they are stored once it can be written");
  ok(heard(/zanzibar/i) === 0 && heard(/\[search-counts\] not stored/) === 1, "a failure is logged without a word of the search");
  const long = "bitcoin price and weather ".repeat(4000), t = oursMs();
  for (let i = 0; i < 200; i++) A.noteSearch(long, true, T0);
  const each = (oursMs() - t) / 200;
  ok(each < 5, `counting one very long search costs ${each.toFixed(3)} ms`);
}

// --- what the report shows ---------------------------------------------------------
const since = "2027-01-10", at = (n) => Date.parse(`${since}T00:00:00Z`) + n * DAY + 3_600_000;
const make = (days, f) => ({ since, days: Object.fromEntries(Array.from({ length: days }, (_, i) => [dayOf(at(i)), f(i)])) });
const text = (o) => JSON.stringify(o);
{
  const none = searchSection(searchTotals(null).view), first = searchSection(searchTotals({ since: null, days: {} }).view), young = searchTotals(make(8, () => ({ json: [9, 9] })), { now: at(7), windowDays: 180 });
  ok(/could not be read/.test(none.says) && !/undefined|null/.test(text(none)), `a store that can't be read is said (${none.says})`);
  ok(/only just begun/.test(first.says) && !/undefined|null/.test(text(first)), `before the first write it reads well (${first.says})`);
  const y = searchSection(young.view);
  ok(/2027-01-18/.test(y.says) && !y.topics && !young.enough.size && !/undefined|null|\b9\b/.test(text(y)), `in the first week it gives a date and no number (${y.says})`);
  ok(/record=false/.test(y.leftOut) && /own pages/.test(y.leftOut) && /can't recognise/.test(y.leftOut), "it says what is left out");
}
{
  // One search a day more each day: two reports a day apart must be the same, or differ by a whole week.
  const stored = make(40, (i) => ({ json: [i + 1, 0] }));
  const seen = [];
  for (let d = 8; d < 40; d++) seen.push(searchTotals(stored, { now: at(d), windowDays: 180 }).view);
  const single = new Set(Object.values(stored.days).map((t) => t.json[0]));
  let steps = 0;
  for (let i = 1; i < seen.length; i++) if (text(seen[i]) !== text(seen[i - 1])) { steps++; if (seen[i].searches - seen[i - 1].searches < 7 * 8) steps = NaN; }
  ok(steps === 4 && seen[0].weeks === 1 && seen[0].searches === 2 + 3 + 4 + 5 + 6 + 7 + 8 && seen[0].from === "2027-01-11" && single.size === 40, `a report bought every day changes once a week, never by one day (${steps} changes)`);
}
{
  const v = searchTotals({ since, days: { "2027-01-12": { json: [3, 1], units: [2, 9], dates: [30, 4], hashing: [0, 6], code: [6, 0], other: [0, 1] } } }, { now: at(9), windowDays: 180 }).view;
  const t = Object.fromEntries(v.topics.map((x) => [x.topic, x]));
  ok(v.fewerThan5.length === 2 && !v.topics.some((x) => /JSON/.test(x.topic)) && v.searches === 34 + 11 + 6 + 6, "a topic under five is named with no number, and left out of the total");
  ok(t["Dates, durations and calendars"].noToolMatched === "fewer than 5" && t["Running and checking code"].noToolMatched === "fewer than 5", "so is a small number with no tool");
  ok(t["Unit conversion"].noToolMatched === "7 or more", `and a small number that was matched can't be worked out by subtraction (${t["Unit conversion"].noToolMatched})`);
  ok(t["Hashes, checksums and integrity checks"].noToolMatched === "5 or more", "nor told from none");
}
{
  const now = at(60), r = searchTotals(make(60, (i) => ({ json: [i > 30 ? 4 : 1, 1], units: [i % 20 ? 0 : 3, 0] })), { now, windowDays: 180 });
  ok(r.view.weeks === 8 && r.view.topics[0].trend === "rising" && r.view.trend === "rising" && r.enough.get("json").missedCount === 56, `a trend comes after eight weeks (${text(r.view.topics)})`);
  ok(!r.enough.has("units") && !r.view.topics[1].trend, "and only on 20 searches or more");
  const early = searchTotals(make(30, () => ({ json: [9, 9] })), { now: at(23), windowDays: 180 });
  ok(early.view.weeks === 3 && !early.enough.size && !early.view.trend, "under four weeks the rest of the report does not use them");
  const old = searchTotals(make(400, () => ({ json: [1, 0] })), { now: at(399), windowDays: 180 }).view;
  ok(old.weeks === 24 && old.from >= dayOf(at(399 - 179)), `the totals never reach past what is kept (${old.from})`);
}
{
  const { radarAnswer } = await import("../src/demand-radar.js");
  const line = (id, callers, last) => ({ id, topic: id, count: callers, differentRequests: 1, callers, first: at(0), last, last30: 1, prev30: 0, trend: "new", servedHere: 0, closeHere: 0, notServedHere: 1, callersNotServed: callers, gaps: [], missing: { text: `A tool for ${id}.`, callers, last30: 1, last }, closestTools: [] });
  const kept = (searches) => ({ at: at(60), windowDays: 180, agg: { distinctClusters: 3, threshold: 5 }, topics: [line("dates", 2, at(50)), line("json", 2, at(40)), line("units", 3, at(30))], rows: [], leftOut: {}, clustersRead: 3, oneCaller: 0, notShown: {}, textSince: null, callers: { callers: 7, last30: 3, prev30: 0 }, searches });
  const without = radarAnswer(kept(searchTotals({ since: dayOf(at(59)), days: {} }, { now: at(60), windowDays: 180 }))), withThem = radarAnswer(kept(searchTotals(make(60, () => ({ json: [2, 1], dates: [0, 1] })), { now: at(60), windowDays: 180 })));
  const order = (a) => a.whatToBuild.map((x) => x.topic).join();
  ok(order(without) === "units,dates,json" && !/searches over/.test(text(without.whatToBuild)), `with no counts yet the order and the reasons are as before (${order(without)})`);
  ok(order(withThem) === "units,dates,json" || order(withThem) === "units,json,dates", "callers still come first");
  const more = radarAnswer(kept(searchTotals(make(60, () => ({ json: [2, 3], dates: [0, 1] })), { now: at(60), windowDays: 180 })));
  const json = more.whatToBuild.find((x) => x.topic === "json");
  ok(order(more) === "units,json,dates" && json.searchesInTopic.noToolMatched === 168 && json.callers === 2 && /Counted apart from those callers, the whole topic had 280 searches over 8 weeks, 168 of them/.test(json.why), `then the topic more searches missed in, said apart from the callers (${json.why})`);
  ok(more.summary.callers === 7 && more.topics[0].count <= 3 && more.searchesByTopic.searches === 336, "no count is added to the board's");
  ok(radarAnswer(kept(undefined)).searchesByTopic.says.length > 20, "a board kept without counts still answers");
}

// --- the three routes, on a running server ------------------------------------------
const file = join(dir, "live.json"), TOKEN = "search-counts-test-token-0123456789";
// The answer cache speaks to a small stand-in: strings by key, and nothing else.
const kv = new Map();
const cache = createServer((c) => {
  let buf = Buffer.alloc(0);
  c.on("error", () => {});
  c.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      let at = 0;
      const line = () => { const e = buf.indexOf("\r\n", at); if (e < 0) return null; const x = buf.toString("utf8", at, e); at = e + 2; return x; };
      const head = line(); if (head === null) return;
      const words = [];
      for (let i = Number(head.slice(1)); i > 0; i--) { const l = line(); if (l === null) return; const n = Number(l.slice(1)); if (buf.length < at + n + 2) return; words.push(buf.toString("utf8", at, at + n)); at += n + 2; }
      buf = buf.subarray(at);
      const [cmd, key, value] = [String(words[0]).toUpperCase(), words[1], words[2]];
      if (cmd === "GET") { const v = kv.get(key); c.write(v === undefined ? "$-1\r\n" : `$${Buffer.byteLength(v)}\r\n${v}\r\n`); }
      else if (cmd === "SET") { kv.set(key, value); c.write("+OK\r\n"); }
      else if (cmd === "CLIENT" || cmd === "PING" || cmd === "SELECT") c.write("+OK\r\n");
      else if (cmd === "HELLO") c.write("%1\r\n+proto\r\n:3\r\n");
      else c.write("-ERR not here\r\n");
    }
  });
});
await new Promise((r) => cache.listen(0, "127.0.0.1", r));
const env = { REDIS_URL: `redis://127.0.0.1:${cache.address().port}`, FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, SEARCH_COUNTS_FILE: file, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" };
const OUT = { "X-Forwarded-For": "203.0.113.77" }, today = () => dayOf(Date.now());
const stored = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { days: {} });
const total = () => Object.values(stored().days).reduce((n, t) => { for (const [id, x] of Object.entries(t)) { n[id] ||= [0, 0]; n[id][0] += x[0]; n[id][1] += x[1]; } return n; }, {});
let logs = "";
const boot = () => bootServer({ stores: "search-counts", env });
let srv = await boot();
const get = async (path, headers = {}, init = {}) => { const r = await fetch(`${srv.url}${path}`, { ...init, headers: { ...OUT, ...(init.headers || {}), ...headers } }); return { status: r.status, cache: r.headers.get("x-cache"), text: await r.text() }; };
const post = (path, body, headers = {}) => get(path, { "Content-Type": "application/json", ...headers }, { method: "POST", body: JSON.stringify(body) });
const call = (name, args, headers = {}) => post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { Accept: "application/json, text/event-stream", ...headers });
try {
  const q = encodeURIComponent("convert json to yaml quuxword");
  const one = await get(`/api/find?q=${q}`); await new Promise((r) => setTimeout(r, 300)); const two = await get(`/api/find?q=${q}`);
  ok(one.status === 200 && two.cache === "hit", `the second search is answered from the cache (${one.cache}, ${two.cache})`);
  await post("/api/find", { q: "qr code image" });
  await get(`/.well-known/search?q=${encodeURIComponent("sha256 hash of a string")}`);
  await get("/.well-known/search", { "Content-Type": "application/json" }, { method: "QUERY", body: JSON.stringify({ q: "sha256 hash of a file" }) });
  await call("catalog.find", { task: "bitcoin price now" });
  await call("catalog.find", { task: "hotel booking in zanzibar" });
  // None of these counts.
  await get(`/api/find?q=${encodeURIComponent("weather in paris")}&record=false`);
  await post("/api/find", { q: "weather in rome", record: false });
  await get("/.well-known/search", { "Content-Type": "application/json" }, { method: "QUERY", body: JSON.stringify({ q: "weather in oslo", record: false }) });
  await call("catalog.find", { task: "weather in lima", record: false });
  await get(`/api/find?q=${encodeURIComponent("weather in cairo")}`, { "X-Operator-Token": TOKEN });
  await call("catalog.find", { task: "weather in quito" }, { "X-Operator-Token": TOKEN });
  await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent("weather in accra")}`)).text(); // this machine, no proxy in front
  await get(`/api/find?q=${encodeURIComponent("weather in sofia")}`, {}, { method: "HEAD" });
  await get("/api/find"); await get("/.well-known/search");
  await call("catalog.search", { query: "weather in delhi" });
  await get(`/api/route?q=${encodeURIComponent("weather in minsk")}`);
} finally { await srv.stop(); logs = srv.log(); }
const first = total();
console.log(`stored: ${JSON.stringify(stored())}`);
const sums = (t) => Object.values(t).reduce((n, x) => n + x[0] + x[1], 0);
ok(sums(first) === 7, `one for each of the seven searches, and nothing for the rest (${sums(first)})`);
ok(first.json?.[0] + first.json?.[1] === 2, "a cached answer counts as the first one did");
ok(first.hashing?.[0] === 2 && first["images-codes"]?.[0] === 1 && first["crypto-prices"]?.[0] === 1, "each route counts, under its topic, as matched");
ok(first.travel?.[1] === 1 && !first.travel[0], "a search no tool matches is counted as that");
ok(!first.weather, "record=false in the query, a body or the connector, the operator, this machine, HEAD, catalog.search and /api/route are not counted");
ok(Object.keys(stored()).sort().join() === "days,since" && stored().since === today() && Object.values(stored().days).every((t) => Object.values(t).every((x) => Array.isArray(x) && x.length === 2 && x.every(Number.isInteger))), "the store holds a day, a topic and two numbers, and nothing else");
ok(!/quuxword|zanzibar|203\.0\.113|find|mcp|catalog/i.test(readFileSync(file, "utf8")), "no word, address or route is stored");
ok(!/quuxword|zanzibar/i.test(logs), "nor written to the server's log");
srv = await boot();
try { await get(`/api/find?q=${encodeURIComponent("yaml to json quuxword")}`); } finally { await srv.stop(); }
ok(sums(total()) === 8, `the counts survive a restart and go on (${sums(total())})`);

console.log(`\n${pass} passed, ${fail} failed`);
cache.close();
process.exit(fail ? 1 : 0);
