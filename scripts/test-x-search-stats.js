#!/usr/bin/env node
// x-search-recent author and post histogram (src/x-search-stats.js), offline.
//
// Proves the caller path: a local express app with the real request-scope
// middleware (src/request-timing.js) in front of the real x-search-recent
// handler (X stubbed), and a settlement stand-in that, like the x402
// middleware, turns the handler's 200 into a 402 after the handler ran. A
// call is counted by the distinct authors in `includes.users` and the posts
// in `data` only on a FINAL 200; a settle failure, an upstream error and a
// call outside a request count nothing there. The day's author reads
// (`authorReads`) count every page X answered, a settle failure and a call
// outside a request included, since X bills them either way. The answer is
// unchanged by the counting. The xSearchAuthors word shares one bounded store
// read across concurrent requests and keeps a flushed batch in its figure. The counts land in the state document (file backend here),
// survive a fresh module state, never hold a username, id or query text, and
// days past the keep window are pruned.
//
//   node scripts/test-x-search-stats.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { waitUntil } from "./lib/wait-until.js";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

const dir = mkdtempSync(join(tmpdir(), "a402-x-search-stats-"));
const STATS_FILE = join(dir, "x-search-author-stats.json");
process.env.X_SEARCH_STATS_FILE = STATS_FILE;
process.env.X_BEARER_TOKEN = "test-bearer-token-0123456789";
process.env.X_DATA_DAILY_MAX_USD = "1000";
// Counts, not margins: the placeholder cost table is enough for X's card to
// load (without one every read refuses 503), and no figure is printed.
delete process.env.UPSTREAM_COSTS_JSON;
process.env.UPSTREAM_COSTS_FILE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url));

const { X_DATA_TOOLS } = await import("../src/tools/x-data-kit.js");
const { requestTimingMiddleware, currentRequestScope } = await import("../src/request-timing.js");
const stats = await import("../src/x-search-stats.js");

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
// One sold call, as the handler records it: author reads, then the final 200.
const sale = (o) => { stats.noteXSearchAuthorReads(o); return stats.noteXSearchCall({ status: 200, ...o }); };

// --- the bucket rule, pure ----------------------------------------------------
const B = (n) => stats.bucketOf(n);
ok(B(0) === "0" && B(1) === "1" && B(2) === "2-3" && B(3) === "2-3" && B(4) === "4-6" && B(6) === "4-6" && B(7) === "7-10" && B(10) === "7-10" && B(11) === "11+" && B(100) === "11+", "buckets 0, 1, 2-3, 4-6, 7-10, 11+");
ok(B(-1) === "0" && B("x") === "0", "a malformed count lands in 0");
const c0 = stats.countsOf({ data: [{ id: "1" }, { id: "2" }], includes: { users: [{ id: "a" }, { id: "a" }, { id: "b" }] } });
ok(c0.authors === 2 && c0.posts === 2, `distinct authors are counted once (${JSON.stringify(c0)})`);
ok(JSON.stringify(stats.countsOf({})) === JSON.stringify({ authors: 0, posts: 0 }), "an empty page counts zero authors and zero posts");
ok(stats.noteXSearchCall({ status: 402, authors: 1, posts: 1 }) === false && stats.noteXSearchCall({ status: 499, authors: 1, posts: 1 }) === false, "a 402 (settle failed) or a hang-up is not counted");

// --- X, stubbed -------------------------------------------------------------------
const realFetch = globalThis.fetch;
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const page = (posts, authors) => ({
  data: Array.from({ length: posts }, (_, i) => ({ id: `19000000000000000${10 + i}`, text: `post ${i}`, author_id: `u${i % Math.max(1, authors)}`, created_at: "2026-11-07T00:00:00.000Z" })),
  includes: { users: Array.from({ length: authors }, (_, i) => ({ id: `u${i}`, username: `secrethandle${i}`, name: `Name ${i}` })) },
  meta: { result_count: posts },
});
let answer = null;
globalThis.fetch = async (url, init = {}) => {
  const host = (() => { try { return new URL(String(url)).hostname; } catch { return ""; } })();
  if (host !== "api.x.com" && host !== "api.twitter.com") return realFetch(url, init);
  return answer();
};

// --- the caller path: request scope, handler, settlement stand-in ---------------
const tool = X_DATA_TOOLS.find((t) => t.slug === "x-search-recent");
const app = express();
app.use(requestTimingMiddleware((req) => req.path));
app.use(express.json());
app.use((req, res, next) => {
  if (req.headers["x-synthetic"] === "1") { const s = currentRequestScope(); if (s) s.synthetic = true; }
  // Like @x402/express: the handler's answer is held, then settled; a failed
  // settle discards it and answers 402.
  const orig = res.json.bind(res);
  res.json = (body) => (res.statusCode < 400 && req.headers["x-settle"] === "fail" ? orig.call(res.status(402), { error: "settlement failed" }) : orig(body));
  next();
});
app.post("/api/x-search-recent", async (req, res) => {
  try { res.json(await tool.handler(req.body)); }
  catch (e) { res.status(e.statusCode || 502).json({ error: e.message }); }
});
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (fn, headers = {}) => {
  answer = fn;
  const r = await realFetch(`${base}/api/x-search-recent`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query: "secretquery -is:retweet" }) });
  const body = await r.json();
  await new Promise((res) => setTimeout(res, 20)); // the finish hook runs after the body is sent
  return { status: r.status, body };
};

try {
  const a = await call(() => J(200, page(10, 3)));
  ok(a.status === 200 && a.body.count === 10 && a.body.tweets[0].author?.username === null && typeof a.body.tweets[0].authorId === "string", `a 10-post page answers 200 with author ids, no author read (${a.status})`);
  const b = await call(() => J(200, page(10, 10)));
  ok(b.status === 200, "a 10-post, 10-author page answers 200");
  const c = await call(() => J(200, page(1, 1)));
  ok(c.status === 200, "a 1-post, 1-author page answers 200");
  const empty = await call(() => J(200, { meta: { result_count: 0 } }));
  ok(empty.status === 200 && empty.body.count === 0, "an empty page answers 200");
  const fail = await call(() => J(200, page(10, 5)), { "x-settle": "fail" });
  ok(fail.status === 402, `a handler 200 whose settlement fails is a final 402 (${fail.status})`);
  const up = await call(() => J(500, {}));
  ok(up.status >= 500, `an upstream 5xx is not a 200 (${up.status})`);
  const syn = await call(() => J(200, page(10, 7)), { "x-synthetic": "1" });
  ok(syn.status === 200, "a synthetic call answers 200");
  // A call outside any request is not counted.
  answer = () => J(200, page(10, 4));
  await tool.handler({ query: "x402" });

  let rep = await stats.xSearchStatsReport();
  const o = rep.totals.outside, s = rep.totals.synthetic;
  ok(o.calls === 4, `outside lane: four final 200s; the settle failure, the 5xx and the out-of-request call add nothing (${o.calls})`);
  ok(o.authors["2-3"] === 1 && o.authors["7-10"] === 1 && o.authors["1"] === 1 && o.authors["0"] === 1 && o.authors["4-6"] === 0, `outside authors histogram (${JSON.stringify(o.authors)})`);
  ok(o.posts["7-10"] === 2 && o.posts["1"] === 1 && o.posts["0"] === 1 && o.posts["11+"] === 0, `outside posts histogram (${JSON.stringify(o.posts)})`);
  ok(s.calls === 1 && s.authors["7-10"] === 1 && s.posts["7-10"] === 1, `synthetic lane counted apart (${JSON.stringify(s)})`);
  ok(rep.days.length === 1 && rep.days[0].day === new Date().toISOString().slice(0, 10), "counts sit under today's UTC day");
  ok(JSON.stringify(rep.buckets) === JSON.stringify(["0", "1", "2-3", "4-6", "7-10", "11+"]), "the report names its buckets");

  // Stored, then read back by a fresh module state (a deploy).
  const f = await stats.flushXSearchStats();
  ok(f.ok && f.flushed && existsSync(STATS_FILE), "a flush writes the state document");
  const raw = readFileSync(STATS_FILE, "utf8");
  ok(!/secret|Name |u0|1900000|retweet|x402/i.test(raw), "the stored document holds counts only (no username, id or query text)");
  stats._resetXSearchStats();
  rep = await stats.xSearchStatsReport();
  ok(rep.totals.outside.calls === 4 && rep.totals.synthetic.calls === 1 && rep.scope === "stored", "the counts survive a fresh process state");

  // Increments from two writers add up (read-modify-write, never a whole-body replace).
  sale({ authors: 12, posts: 12 });
  await stats.flushXSearchStats();
  sale({ authors: 5, posts: 10 });
  rep = await stats.xSearchStatsReport();
  ok(rep.totals.outside.calls === 6 && rep.totals.outside.authors["11+"] === 1 && rep.totals.outside.authors["4-6"] === 1, `stored and unflushed counts merge on read (${rep.totals.outside.calls})`);
  await stats.flushXSearchStats();

  // The xSearchAuthors word: today's exact author reads (both lanes, stored
  // and unflushed) against X_SEARCH_AUTHOR_DAILY_ALERT; an alarm only.
  ok(stats.X_SEARCH_AUTHOR_DAILY_ALERT_DEFAULT === 500 && stats.xSearchAuthorDailyAlert() === 500, "the alert mark defaults to 500 author reads a day");
  // Stored so far: outside 3+10+1+0, plus 5 from the settle failure and 4
  // from the out-of-request call (X billed both), plus 12+5 = 40; synthetic 7.
  rep = await stats.xSearchStatsReport();
  ok(rep.totals.outside.authorReads === 40 && rep.totals.synthetic.authorReads === 7, `each lane keeps the exact author reads beside the histogram, every page X answered included (${rep.totals.outside.authorReads}, ${rep.totals.synthetic.authorReads})`);
  ok(rep.totals.outside.calls === 6, `the settle failure and the out-of-request call still add no call (${rep.totals.outside.calls})`);
  let w = await stats.xSearchAuthorsStatus();
  ok(JSON.stringify(w) === JSON.stringify({ status: "ok" }), `under the mark the public word is ok, with no figure (${JSON.stringify(w)})`);
  w = await stats.xSearchAuthorsStatus({ full: true });
  ok(w.status === "ok" && w.authorReadsToday === 47 && w.alertAbove === 500 && w.scope === "stored", `the operator view counts both lanes, stored and unflushed (${JSON.stringify(w)})`);
  process.env.X_SEARCH_AUTHOR_DAILY_ALERT = "47";
  ok((await stats.xSearchAuthorsStatus()).status === "ok", "at the mark the word stays ok");
  sale({ authors: 1, posts: 1 });
  ok((await stats.xSearchAuthorsStatus()).status === "alert", "one author read past the mark reads alert (unflushed counts included)");
  await stats.flushXSearchStats();
  stats._resetXSearchStats();
  ok((await stats.xSearchAuthorsStatus()).status === "alert", "a fresh process reads alert from the stored day");
  ok((await stats.xSearchAuthorsStatus({ now: Date.now() + 86_400_000 })).status === "ok", "the next UTC day reads ok");
  // The answer path is never refused for it: a call past the mark still answers 200 and is counted.
  const past = await call(() => J(200, page(10, 10)));
  ok(past.status === 200 && past.body.count === 10, `a call past the mark is served as usual (${past.status})`);
  process.env.X_SEARCH_AUTHOR_DAILY_ALERT = "0";
  ok(stats.xSearchAuthorDailyAlert() === 500, "a zero or malformed mark falls back to the default");
  delete process.env.X_SEARCH_AUTHOR_DAILY_ALERT;
  await stats.flushXSearchStats();

  // One store read serves every concurrent status request, and it is bounded.
  {
    const noon = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
    stats._resetXSearchStats();
    const d = stats._xSearchStatsDoc();
    const realRead = d.read.bind(d);
    let reads = 0;
    d.read = (...a) => { reads++; return new Promise((r) => setTimeout(r, 30)).then(() => realRead(...a)); };
    const first = await Promise.all(Array.from({ length: 200 }, () => stats.xSearchAuthorsStatus({ now: noon })));
    ok(reads === 1 && first.every((x) => x.status === "ok"), `200 concurrent status requests make one store read (${reads})`);
    const lapsed = await Promise.all(Array.from({ length: 200 }, () => stats.xSearchAuthorsStatus({ now: noon + 31_000 })));
    await (stats._xSearchStatusReadForTest?.() ?? Promise.resolve());
    ok(reads === 2 && lapsed.every((x) => x.status === "ok"), `after the 30 s reuse, 200 concurrent requests make one more read (${reads})`);
    d.read = () => new Promise(() => {});
    const t0 = Date.now();
    const hung = await Promise.race([stats.xSearchAuthorsStatus({ now: noon + 62_000 }), new Promise((r) => setTimeout(() => r({ status: "still waiting" }), 3_000).unref())]);
    ok(hung.status === "ok" && Date.now() - t0 < 2_000, `a store read that never answers is cut at its deadline; the good read 31 s before still stands (${hung.status}, ${Date.now() - t0} ms)`);
    // The status request did not wait for it: the read runs in the background
    // while a good figure stands, and is cut at its deadline there.
    await (stats._xSearchStatusReadForTest?.() ?? Promise.resolve());
    let full = await stats.xSearchAuthorsStatus({ now: noon + 63_000, full: true });
    ok(full.status === "ok" && full.scope === "last-good" && full.lastGoodAgeMs === 32_000, `the operator view names the last good read and its age (${JSON.stringify(full)})`);
    // A failed read is asked again after the short retry, not the 30 s reuse.
    let tries = 0;
    d.read = () => { tries++; return Promise.reject(new Error("statement timeout")); };
    await stats.xSearchAuthorsStatus({ now: noon + 62_000 + stats.X_SEARCH_STATUS_RETRY_MS + 1 });
    await (stats._xSearchStatusReadForTest?.() ?? Promise.resolve());
    ok(tries === 1, `a failed read is retried after ${stats.X_SEARCH_STATUS_RETRY_MS} ms (${tries})`);
    // A landed batch and unflushed counts still add to the last good figure.
    stats.noteXSearchAuthorReads({ authors: 3, now: noon });
    full = await stats.xSearchAuthorsStatus({ now: noon + 70_000, full: true });
    const base = full.authorReadsToday - 3;
    process.env.X_SEARCH_AUTHOR_DAILY_ALERT = String(base + 2);
    ok((await stats.xSearchAuthorsStatus({ now: noon + 71_000 })).status === "alert", "on the last good figure, this process's own counts still raise alert");
    delete process.env.X_SEARCH_AUTHOR_DAILY_ALERT;
    // Past the last good read's age the word reads unknown.
    const stale = await stats.xSearchAuthorsStatus({ now: noon + 31_000 + stats.X_SEARCH_STATUS_LAST_GOOD_MS + 1, full: true });
    ok(stale.status === "unknown" && stale.scope === "unread", `a last good read older than ${stats.X_SEARCH_STATUS_LAST_GOOD_MS} ms no longer stands (${stale.status})`);
    // Under load: a store that takes a second to answer (a pool full of other
    // statements) never holds a status request while a good figure stands.
    // The request answers from that figure at once and the read lands in the
    // background; only a request with no standing figure waits, bounded.
    {
      stats._resetXSearchStats();
      const dl = stats._xSearchStatsDoc();
      dl.read = realRead;
      ok((await stats.xSearchAuthorsStatus({ now: noon })).status === "ok", "under load: a good first read");
      let slowReads = 0;
      dl.read = (...a) => { slowReads++; return new Promise((r) => setTimeout(r, 1_000)).then(() => realRead(...a)); };
      const t1 = performance.now();
      const loaded = await Promise.all(Array.from({ length: 200 }, () => stats.xSearchAuthorsStatus({ now: noon + 31_000 })));
      const loadedMs = performance.now() - t1;
      ok(loaded.every((x) => x.status === "ok") && loadedMs < 200 && slowReads === 1, `under load: 200 status requests over a store that answers in 1 s answer in ${loadedMs.toFixed(0)} ms from the standing figure, with one read in the background (${slowReads})`);
      await (stats._xSearchStatusReadForTest?.() ?? Promise.resolve());
      const after = await stats.xSearchAuthorsStatus({ now: noon + 32_000, full: true });
      ok(after.scope === "last-good" && after.readFailures.counts.deadline === 1, `under load: the background read past its deadline is recorded as before, and the figure stands as the last good one (${after.scope}, ${JSON.stringify(after.readFailures.counts)})`);
      stats._resetXSearchStats();
      const dc = stats._xSearchStatsDoc();
      dc.read = (...a) => new Promise((r) => setTimeout(r, 50)).then(() => realRead(...a));
      const t2 = performance.now();
      const cold = await stats.xSearchAuthorsStatus({ now: noon });
      ok(cold.status === "ok" && performance.now() - t2 >= 45, `control: with no standing figure (a fresh process) the request waits for the read (${(performance.now() - t2).toFixed(0)} ms)`);
      dc.read = realRead;
    }
    // With no good read since boot a failed read reads unknown.
    stats._resetXSearchStats();
    const d0 = stats._xSearchStatsDoc();
    d0.read = () => Promise.reject(new Error("statement timeout"));
    ok((await stats.xSearchAuthorsStatus({ now: noon })).status === "unknown", "with no good read since boot, a failed read reads unknown");
    // The first read after boot opens the store's connection: it alone gets
    // the cold budget, so a first read slower than the warm deadline still
    // answers from the store instead of unknown; a later read as slow is cut.
    stats._resetXSearchStats();
    const dc = stats._xSearchStatsDoc();
    const slow = (ms) => (...a) => new Promise((r) => setTimeout(r, ms)).then(() => realRead(...a));
    dc.read = slow(stats.X_SEARCH_STATUS_READ_MS + 600);
    const cold = await stats.xSearchAuthorsStatus({ now: noon, full: true });
    ok(stats.X_SEARCH_STATUS_COLD_READ_MS > stats.X_SEARCH_STATUS_READ_MS + 600 && cold.status === "ok" && cold.scope === "stored",
      `the first read after a cold start, slower than the warm deadline, answers from the store (${cold.status}, ${cold.scope})`);
    // A later read runs in the background while the request answers from the
    // standing figure; wait for that read's outcome, then read the word again.
    const standing = await stats.xSearchAuthorsStatus({ now: noon + 31_000, full: true });
    ok(standing.status === "ok" && standing.scope === "stored", `control: the later request answers from the standing figure while its read runs (${standing.status}, ${standing.scope})`);
    const cut = await waitUntil(() => stats.xSearchReadFailures().counts.deadline === 1, { deadlineMs: 10_000 });
    await stats._xSearchStatusReadForTest();
    ok(cut, "the later read's outcome lands");
    const warm = await stats.xSearchAuthorsStatus({ now: noon + 31_001, full: true });
    ok(warm.status === "ok" && warm.scope === "last-good" && warm.readFailures.counts.deadline === 1, `control: a later read as slow is cut at the warm deadline; the cold read stands (${warm.scope}, ${JSON.stringify(warm.readFailures.counts)})`);
    // Control: a good read after failures returns the stored scope.
    d0.read = realRead;
    stats._resetXSearchStats();
    full = await stats.xSearchAuthorsStatus({ now: noon, full: true });
    ok(full.status === "ok" && full.scope === "stored", `control: a good read reads stored (${full.scope})`);
    ok(full.readFailures && full.readFailures.counts.deadline === 0 && full.readFailures.counts.error === 0 && full.readFailures.recent.length === 0, `control: a good read records no failure (${JSON.stringify(full.readFailures)})`);
    stats._xSearchStatsDoc().read = realRead;
  }

  // Why a status read failed: each failure is recorded with its cause class,
  // its phase and its timings, on the operator view only.
  {
    const noon = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
    stats._resetXSearchStats();
    const d = stats._xSearchStatsDoc();
    const realRead = d.read.bind(d);
    const step = stats.X_SEARCH_STATUS_RETRY_MS + 1;
    // deadline: the store never answers.
    d.read = () => new Promise(() => {});
    await stats.xSearchAuthorsStatus({ now: noon });
    // error: the read throws.
    d.read = () => Promise.reject(Object.assign(new Error("Connection terminated unexpectedly to postgres://user:secret@host/db"), {}));
    await stats.xSearchAuthorsStatus({ now: noon + step });
    // error: the store answers ok:false.
    d.read = () => Promise.resolve({ ok: false, error: "postgres://user:secret@host/db" });
    await stats.xSearchAuthorsStatus({ now: noon + 2 * step });
    // deadline with the loop held during the wait: the hold shows as loop active time.
    d.read = () => new Promise((r) => setTimeout(r, 5_000).unref());
    setTimeout(() => { const until = Date.now() + 150; while (Date.now() < until) { /* hold the loop */ } }, 20);
    await stats.xSearchAuthorsStatus({ now: noon + 3 * step });
    const pub = await stats.xSearchAuthorsStatus({ now: noon + 3 * step + 1 });
    ok(JSON.stringify(Object.keys(pub)) === '["status"]', `the public word carries no failure figures (${JSON.stringify(pub)})`);
    const f = (await stats.xSearchAuthorsStatus({ now: noon + 3 * step + 2, full: true })).readFailures;
    ok(f.counts.deadline === 2 && f.counts.error === 2, `failures are counted by cause class (${JSON.stringify(f.counts)})`);
    const [hung, threw, notOk, held] = f.recent;
    ok(hung.cause === "deadline" && hung.phase === "pending" && hung.wallMs >= stats.X_SEARCH_STATUS_READ_MS - 10 && !("errorClass" in hung), `a read that never answers is a deadline, its phase and wait named (${JSON.stringify(hung)})`);
    ok(threw.cause === "error" && threw.errorClass === "terminated", `a read that throws is an error with its class, never its message (${JSON.stringify(threw)})`);
    ok(notOk.cause === "error" && notOk.errorClass === "store", `a store that answers ok:false is an error of class store (${JSON.stringify(notOk)})`);
    ok(held.cause === "deadline" && held.loopActiveMs >= 120, `the loop's held time during the wait is recorded (${held.loopActiveMs} ms)`);
    ok(!JSON.stringify(f).includes("secret") && !JSON.stringify(f).includes("postgres://"), "no message or connection string reaches the figures");
    ok(["connectMs", "queryMs", "statements", "poolWaitingAtConnect", "at"].every((k) => k in hung), "each failure carries the connection wait, the query time and the pool's waiters");
    for (let i = 0; i < stats.READ_FAILURES_KEEP + 5; i++) {
      d.read = () => Promise.reject(new Error("x"));
      await stats.xSearchAuthorsStatus({ now: noon + (4 + i) * step });
    }
    const g = stats.xSearchReadFailures();
    ok(g.recent.length === stats.READ_FAILURES_KEEP && g.counts.error === 2 + stats.READ_FAILURES_KEEP + 5 && g.recent.at(-1).errorClass === "other", `the last ${stats.READ_FAILURES_KEEP} failures are kept, the counts run on (${g.recent.length}, ${g.counts.error})`);
    d.read = realRead;
    stats._resetXSearchStats();
  }

  // A status read that starts before the test reset and lands after it never
  // writes into the state after the reset: not its failure count, not the
  // day's figure (the next request reads the store anew). Held with a gate,
  // released by hand: no timer decides the order.
  {
    const noon2 = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
    stats._resetXSearchStats();
    const ds = stats._xSearchStatsDoc();
    let release;
    const gate = new Promise((r) => { release = r; });
    ds.read = () => gate.then(() => { throw new Error("statement timeout"); });
    const staleStatus = stats.xSearchAuthorsStatus({ now: noon2 });
    const staleRead = stats._xSearchStatusReadForTest();
    stats._resetXSearchStats();
    const dn = stats._xSearchStatsDoc();
    const realReadN = dn.read.bind(dn);
    let newReads = 0;
    dn.read = (...a) => { newReads++; return realReadN(...a); };
    release();
    await staleRead;
    await staleStatus;
    const counts = stats.xSearchReadFailures();
    ok(counts.counts.error === 0 && counts.counts.deadline === 0 && counts.recent.length === 0, `a read started before the reset and failing after it is not counted in the new state (${JSON.stringify(counts.counts)})`);
    const fresh = await stats.xSearchAuthorsStatus({ now: noon2, full: true });
    ok(newReads === 1 && fresh.scope === "stored", `after a stale read lands, the next request reads the store anew (${newReads} read, ${fresh.scope})`);
    // Control: a read that starts after the reset and fails is counted.
    stats._resetXSearchStats();
    const dc2 = stats._xSearchStatsDoc();
    dc2.read = () => Promise.reject(new Error("statement timeout"));
    await stats.xSearchAuthorsStatus({ now: noon2 });
    ok(stats.xSearchReadFailures().counts.error === 1, `control: a read started after the reset that fails is counted (${JSON.stringify(stats.xSearchReadFailures().counts)})`);
    stats._resetXSearchStats();
  }

  // A flush keeps the flushed reads in the word: no alert -> ok -> alert flap.
  {
    const day = Date.parse(`${new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)}T12:00:00.000Z`);
    process.env.X_SEARCH_AUTHOR_DAILY_ALERT = "500";
    stats._resetXSearchStats();
    stats.noteXSearchAuthorReads({ authors: 490, now: day });
    await stats.flushXSearchStats({ now: day });
    stats._resetXSearchStats();
    let f = await stats.xSearchAuthorsStatus({ now: day, full: true });
    ok(f.status === "ok" && f.authorReadsToday === 490, `490 stored reads under a mark of 500 read ok (${JSON.stringify(f)})`);
    stats.noteXSearchAuthorReads({ authors: 20, now: day });
    f = await stats.xSearchAuthorsStatus({ now: day + 1_000, full: true });
    ok(f.status === "alert" && f.authorReadsToday === 510, `490 stored and 20 unflushed read alert (${JSON.stringify(f)})`);
    // While the batch is being written it still counts.
    const d = stats._xSearchStatsDoc();
    const realUpdate = d.update.bind(d);
    let release;
    const gate = new Promise((r) => { release = r; });
    d.update = (...a) => gate.then(() => realUpdate(...a));
    const flushing = stats.flushXSearchStats({ now: day });
    f = await stats.xSearchAuthorsStatus({ now: day + 2_000, full: true });
    ok(f.status === "alert" && f.authorReadsToday === 510, `a batch being written still counts (${JSON.stringify(f)})`);
    release();
    const fr = await flushing;
    d.update = realUpdate;
    ok(fr.ok && fr.flushed, "the flush lands");
    f = await stats.xSearchAuthorsStatus({ now: day + 3_000, full: true });
    ok(f.status === "alert" && f.authorReadsToday === 510, `after the flush, inside the 30 s reuse, it still reads alert (${JSON.stringify(f)})`);
    f = await stats.xSearchAuthorsStatus({ now: day + 40_000, full: true });
    ok(f.status === "alert" && f.authorReadsToday === 510, `the next store read agrees, with no double count (${JSON.stringify(f)})`);
    // A status read that started before a flush landed and answers after it
    // may hold the row from before the write: the larger figure stands.
    const day2 = day + 86_400_000;
    stats._resetXSearchStats();
    stats.noteXSearchAuthorReads({ authors: 490, now: day2 });
    await stats.flushXSearchStats({ now: day2 });
    stats._resetXSearchStats();
    ok((await stats.xSearchAuthorsStatus({ now: day2 })).status === "ok", "the second day starts at 490 stored, ok");
    stats.noteXSearchAuthorReads({ authors: 20, now: day2 });
    const d2 = stats._xSearchStatsDoc();
    const realRead2 = d2.read.bind(d2);
    let releaseRead;
    const readGate = new Promise((r) => { releaseRead = r; });
    let snapshotTaken;
    const taken = new Promise((r) => { snapshotTaken = r; });
    d2.read = async (...a) => { const before = await realRead2(...a); snapshotTaken(); await readGate; return before; };
    const overlapping = stats.xSearchAuthorsStatus({ now: day2 + 40_000, full: true });
    await taken;
    await stats.flushXSearchStats({ now: day2 });
    releaseRead();
    f = await overlapping;
    d2.read = realRead2;
    ok(f.status === "alert" && f.authorReadsToday === 510, `a status read from before a flush landed keeps the flushed reads (${JSON.stringify(f)})`);
    // A status read that lands after the flush's write committed but before the
    // flush returns already holds the batch: it is counted once, not twice.
    const day3 = day2 + 86_400_000;
    stats._resetXSearchStats();
    stats.noteXSearchAuthorReads({ authors: 470, now: day3 });
    await stats.flushXSearchStats({ now: day3 });
    stats._resetXSearchStats();
    ok((await stats.xSearchAuthorsStatus({ now: day3, full: true })).authorReadsToday === 470, "the third day starts at 470 stored");
    stats.noteXSearchAuthorReads({ authors: 20, now: day3 });
    const d3 = stats._xSearchStatsDoc();
    const realUpdate3 = d3.update.bind(d3);
    let midRead;
    d3.update = async (...a) => { const r = await realUpdate3(...a); midRead = await stats.xSearchAuthorsStatus({ now: day3 + 40_000, full: true }); return r; };
    await stats.flushXSearchStats({ now: day3 });
    d3.update = realUpdate3;
    ok(midRead && midRead.authorReadsToday === 490 && midRead.status === "ok", `a read between the write and the flush's return counts the batch once (${JSON.stringify(midRead)})`);
    f = await stats.xSearchAuthorsStatus({ now: day3 + 41_000, full: true });
    ok(f.authorReadsToday === 490 && f.status === "ok", `after that flush returns the day is not counted twice (${JSON.stringify(f)})`);
    // A cold cache (first read after boot) whose read predates this process's
    // landed write still counts the landed batch.
    const day4 = day3 + 86_400_000;
    stats._resetXSearchStats();
    stats.noteXSearchAuthorReads({ authors: 470, now: day4 });
    await stats.flushXSearchStats({ now: day4 });
    stats._resetXSearchStats();
    stats.noteXSearchAuthorReads({ authors: 20, now: day4 });
    const d4 = stats._xSearchStatsDoc();
    const realRead4 = d4.read.bind(d4);
    let releaseRead4, snap4;
    const gate4 = new Promise((r) => { releaseRead4 = r; });
    const taken4 = new Promise((r) => { snap4 = r; });
    d4.read = async (...a) => { const before = await realRead4(...a); snap4(); await gate4; return before; };
    process.env.X_SEARCH_AUTHOR_DAILY_ALERT = "480";
    const cold = stats.xSearchAuthorsStatus({ now: day4 + 1_000, full: true });
    await taken4;
    await stats.flushXSearchStats({ now: day4 });
    releaseRead4();
    f = await cold;
    d4.read = realRead4;
    ok(f.authorReadsToday === 490 && f.status === "alert", `a cold read that predates a landed write still counts it (${JSON.stringify(f)})`);
    process.env.X_SEARCH_AUTHOR_DAILY_ALERT = "500";
    delete process.env.X_SEARCH_AUTHOR_DAILY_ALERT;
  }

  // Days past the keep window are pruned on the next write.
  const old = Date.now() - (stats.X_SEARCH_STATS_KEEP_DAYS + 5) * 86_400_000;
  sale({ authors: 1, posts: 1, now: old });
  await stats.flushXSearchStats();
  const body = JSON.parse(readFileSync(STATS_FILE, "utf8"));
  const days = Object.keys((body.body ?? body).days || {});
  ok(days.length === 5 && !days.includes(new Date(old).toISOString().slice(0, 10)), `a day past the keep window is pruned (${days.join(", ")})`);
} finally {
  server.close();
  globalThis.fetch = realFetch;
  stats._resetXSearchStats();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
