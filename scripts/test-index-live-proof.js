#!/usr/bin/env node
// The seven-day live-proof rule, enforced. The seller view's legend says a
// route the seller does not declare must answer a live 402 at least every 7
// days, and needsLiveProof measured exactly that, but nothing read it: a
// registry row whose route had stopped selling stayed listed for good as long
// as it answered something other than 404, 405 or 410.
//
// Now an undeclared row past its proof window whose own verb answers our
// unpaid read without a 402 starts a clock (noteUnprovenRead); a read that
// still gets no 402 once the clock is LIVE_PROOF_MAX_AGE_MS old marks the
// route a miss, which takes it out of the listing (and lapses, and is cleared
// by a re-registration) like a confirmed 404.
//
// Offline, on a fake clock (Date.now), through the real enrichLiveQuotes with
// a stubbed fetch, as scripts/test-gone-routes.js drives it. Pinned:
//   * an undeclared, unproven route answering 500 is kept on the first read
//     (the clock starts), still kept three days later, and dropped by the
//     first read after seven days, then stays out of the rebuilt listing;
//   * CONTROLS: a declared route that answers the same is never dropped; a
//     route with a live 402 inside 7 days starts no clock; a route that
//     answers a 402 at the end is kept and its clock is gone; an answer to
//     our request's shape (400) or a 429 starts no clock;
//   * a re-registration (clearGoneMarks) clears the clock.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import assert from "node:assert/strict";
process.env.X402_INDEX_CRAWL = "off";
const {
  enrichLiveQuotes, isRouteGone, _resetGoneRoutes, LIVE_PROOF_MAX_AGE_MS, needsLiveProof, proofClockOf, clearGoneMarks,
  noteUnprovenRead, _proofClockCount, PROOF_CLOCKS_MAX,
  _goneSaveCount, flushGoneRoutesSave, GONE_CLOCK_SAVE_DELAY_MS, __setGoneClockSaveDelayForTest, _applyGoneRoutesForTest, _goneMarksSize, goneMark, markRouteGone,
} = await import("../src/x402-index.js");
const { waitUntil } = await import("./lib/wait-until.js");

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const DAY = 86_400_000;
const realNow = Date.now.bind(Date);
let clock = realNow();
Date.now = () => clock;

const ORIGIN = "https://example.com"; // resolves: the SSRF guard checks the host before the (stubbed) fetch
const accepts = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", payTo: "0x9fb365E4E9385E2a39FeBAd70368267e6f571d9A", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
const header = Buffer.from(JSON.stringify(accepts)).toString("base64");
const asked = [];
let rules = {};
const orig = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url)); const m = String(init.method || "GET").toUpperCase();
  asked.push(`${m} ${u.pathname}`);
  const status = rules[`${m} ${u.pathname}`] ?? 404;
  return new Response("{}", { status, headers: new Headers(status === 402 ? { "payment-required": header } : {}) });
};
const logs = [];
const origLog = console.log;
console.log = (...a) => { const s = a.join(" "); if (s.startsWith("[")) logs.push(s); else origLog(s); };
// A crawl rebuilds its rows from the registry and the documents each time:
// fresh objects, the proof carried as carry-forward would carry it.
const row = (route, extra = {}) => ({ seller: "example.com", route, method: "POST", slug: route.slice(1).replace(/\//g, "-"), price: 0.01, paid: true, networks: ["eip155:8453"], provenance: "bazaar", ...extra });
const routes = (arr) => arr.map((t) => t.route).join(",");
const T0 = clock;
const stale = T0 - LIVE_PROOF_MAX_AGE_MS - DAY;
const proofs = new Map(); // route -> liveProvenAt learned by a read
const crawlRows = () => [
  row("/v1/dead", { declared: false, liveProvenAt: stale }),
  row("/v1/documented", { declared: true, liveProvenAt: stale }),
  row("/v1/fresh", { declared: false, liveProvenAt: proofs.get("/v1/fresh") || T0 - DAY }),
  row("/v1/revives", { declared: false, liveProvenAt: proofs.get("/v1/revives") || stale }),
  row("/v1/shape", { declared: false, liveProvenAt: stale }),
  row("/v1/busy", { declared: false, liveProvenAt: stale }),
];
const crawl = async () => {
  const rows = crawlRows();
  await enrichLiveQuotes(rows, ORIGIN, { ignoreBudget: true });
  for (const t of rows) if (Number(t.liveProvenAt) > (proofs.get(t.route) || 0) && t.route !== "/v1/dead") proofs.set(t.route, t.liveProvenAt);
  return rows;
};

try {
  _resetGoneRoutes();
  rules = { "POST /v1/dead": 500, "POST /v1/documented": 500, "POST /v1/fresh": 500, "POST /v1/revives": 500, "POST /v1/shape": 400, "POST /v1/busy": 429 };
  ok(needsLiveProof(row("/v1/dead", { declared: false, liveProvenAt: stale })) && !needsLiveProof(row("/v1/fresh", { declared: false, liveProvenAt: T0 - DAY })), "precondition: the dead route needs a proof, the fresh one does not");

  // Day 0: every row is read; the clock starts only on the undeclared, unproven route.
  let rows = await crawl();
  ok(routes(rows) === "/v1/dead,/v1/documented,/v1/fresh,/v1/revives,/v1/shape,/v1/busy", `the first read past the window drops nothing (left ${routes(rows)})`);
  ok(proofClockOf(ORIGIN, "POST", "/v1/dead")?.at === T0, "the undeclared route answering without a 402 starts its clock");
  ok(proofClockOf(ORIGIN, "POST", "/v1/documented") == null, "CONTROL: a declared route starts no clock");
  ok(proofClockOf(ORIGIN, "POST", "/v1/fresh") == null, "CONTROL: a route with a live proof inside 7 days starts no clock");
  ok(proofClockOf(ORIGIN, "POST", "/v1/shape") == null && proofClockOf(ORIGIN, "POST", "/v1/busy") == null, "CONTROL: a 400 to our request's shape and a 429 start no clock");
  ok(!isRouteGone(ORIGIN, "POST", "/v1/dead"), "and nothing is marked gone yet");

  // Day 3: still inside the window.
  clock = T0 + 3 * DAY;
  rows = await crawl();
  ok(rows.some((t) => t.route === "/v1/dead"), "three days on, the route is still listed");
  ok(proofClockOf(ORIGIN, "POST", "/v1/dead")?.at === T0, "and its clock keeps its start");

  // Day 7 and an hour: the dead route goes; the reviving one answers a 402.
  clock = T0 + LIVE_PROOF_MAX_AGE_MS + 3600_000;
  rules["POST /v1/revives"] = 402;
  rows = await crawl();
  ok(!rows.some((t) => t.route === "/v1/dead"), `seven days without a live 402 takes the undeclared route out (left ${routes(rows)})`);
  ok(isRouteGone(ORIGIN, "POST", "/v1/dead") && proofClockOf(ORIGIN, "POST", "/v1/dead") == null, "it is marked a miss and its clock is cleared");
  ok(goneMark(ORIGIN, "POST", "/v1/dead")?.via === "live-proof", "the miss the clock set is tagged via live-proof");
  markRouteGone(ORIGIN, "POST", "/v1/not-found", { kind: "miss" });
  ok(goneMark(ORIGIN, "POST", "/v1/not-found")?.kind === "miss" && goneMark(ORIGIN, "POST", "/v1/not-found")?.via === undefined, "CONTROL: a miss from two 404 reads carries no via");
  ok(logs.some((l) => /live-proof: .*\/v1\/dead is not in the seller's documents and answered POST no live 402 for 7 days; dropped the row/.test(l)), "and the drop is logged");
  ok(rows.some((t) => t.route === "/v1/documented"), "CONTROL: the declared route answering the same stays");
  ok(rows.some((t) => t.route === "/v1/revives") && proofClockOf(ORIGIN, "POST", "/v1/revives") == null, "CONTROL: a route that answers a live 402 stays and holds no clock");
  ok(rows.some((t) => t.route === "/v1/shape") && rows.some((t) => t.route === "/v1/busy"), "CONTROL: the 400 and 429 routes stay");
  // The fresh route's proof (day -1) is now past the window: its own clock starts here.
  ok(proofClockOf(ORIGIN, "POST", "/v1/fresh")?.at === clock && rows.some((t) => t.route === "/v1/fresh"), "a proof that ages past the window starts a clock of its own, and the route stays");

  // The next crawl rebuilds the dead row; it is dropped before any read.
  clock += DAY;
  asked.length = 0;
  rows = await crawl();
  ok(!rows.some((t) => t.route === "/v1/dead") && !asked.includes("POST /v1/dead"), "the rebuilt row stays out and is not asked again");

  // A re-registration clears every clock and mark on the origin.
  ok(proofClockOf(ORIGIN, "POST", "/v1/fresh") != null, "precondition: a clock is held");
  clearGoneMarks(ORIGIN);
  ok(proofClockOf(ORIGIN, "POST", "/v1/fresh") == null && !isRouteGone(ORIGIN, "POST", "/v1/dead"), "a re-registration clears the clocks and the miss");

  // The clock store is bounded: past PROOF_CLOCKS_MAX no clock starts and the route stays.
  _resetGoneRoutes();
  const t = row("/v1/cap", { declared: false, liveProvenAt: stale });
  for (let i = 0; _proofClockCount() < PROOF_CLOCKS_MAX; i++) noteUnprovenRead("https://cap.example.test", "POST", row(`/c/${i}`, { declared: false, liveProvenAt: stale }));
  ok(noteUnprovenRead(ORIGIN, "POST", t) === false && proofClockOf(ORIGIN, "POST", "/v1/cap") == null, `with ${PROOF_CLOCKS_MAX} clocks held, no new clock starts`);

  // Clock changes are saved together: many clock starts (and a drop) in one
  // pass make one whole-store save, after a delay or at a flush. The delay
  // is tens of seconds (each save reads the whole store), shortened here.
  ok(GONE_CLOCK_SAVE_DELAY_MS >= 30_000, `clock changes wait at least thirty seconds for their save (${GONE_CLOCK_SAVE_DELAY_MS} ms)`);
  __setGoneClockSaveDelayForTest(300);
  _resetGoneRoutes();
  flushGoneRoutesSave();
  const before = _goneSaveCount();
  for (let i = 0; i < 50; i++) noteUnprovenRead("https://batch.example.test", "POST", row(`/b/${i}`, { declared: false, liveProvenAt: stale }));
  ok(_proofClockCount() === 50 && _goneSaveCount() === before, `50 clock starts in one pass save nothing yet (${_goneSaveCount() - before} saves)`);
  Date.now = realNow;
  await waitUntil(() => _goneSaveCount() > before, { deadlineMs: 5300 });
  __setGoneClockSaveDelayForTest(null);
  ok(_goneSaveCount() === before + 1, `and then one save carries them all (${_goneSaveCount() - before})`);
  flushGoneRoutesSave();
  ok(_goneSaveCount() === before + 1, "a flush with nothing pending saves nothing");
  Date.now = () => clock;
  const later = clock + LIVE_PROOF_MAX_AGE_MS + 1;
  for (let i = 0; i < 50; i++) noteUnprovenRead("https://batch.example.test", "POST", row(`/b/${i}`, { declared: false, liveProvenAt: stale }), later);
  flushGoneRoutesSave();
  ok(_proofClockCount() === 0 && _goneSaveCount() === before + 2, `50 clock drops make one save at the flush (${_goneSaveCount() - before - 1})`);

  // A full store starts no clock: a clock there would evict the oldest mark, a seller's 410.
  _resetGoneRoutes();
  const { max } = _goneMarksSize();
  const fill = {};
  for (let i = 0; i < max; i++) fill[`https://full.example.test GET /r/${i}`] = { at: clock - 1000 + i, kind: "410" };
  _applyGoneRoutesForTest(fill);
  ok(_goneMarksSize().size === max, `precondition: the store is full (${_goneMarksSize().size} of ${max})`);
  ok(noteUnprovenRead(ORIGIN, "POST", row("/v1/full", { declared: false, liveProvenAt: stale })) === false && proofClockOf(ORIGIN, "POST", "/v1/full") == null, "with the store full, no clock starts");
  ok(isRouteGone("https://full.example.test", "GET", "/r/0") && _goneMarksSize().size === max, "and the oldest 410 is still held");
} finally {
  globalThis.fetch = orig;
  console.log = origLog;
  Date.now = realNow;
  _resetGoneRoutes();
}
// The rule in words: a route is read about once a week, so one that stops
// answering with a 402 leaves about two weeks or more later; the seller
// legend and the changelog say that, never a fixed day count past the rule.
{
  const { readFileSync } = await import("node:fs");
  const { indexSource } = await import("./lib/server-source.js");
  const idx = indexSource();
  const legend = (idx.match(/listingLegend: "([^"]*)"/) || [])[1] || "";
  ok(/without a 402 for 7 days leaves the listing \(we read a route about once a week, so that takes about two weeks or more\)/.test(legend), "the seller legend says the leave takes about two weeks or more");
  ok(legend.includes("A 410 removes even a declared route; while your own documents still list it we usually ask it again about once a week, and it returns when it answers a live 402."), "the seller legend says how a declared route comes back after a 410");
  for (const f of ["../src/changelog.js", "../CHANGELOG.md"]) {
    const t = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\s*\n\s*/g, " ");
    ok(/leaves the index; in practice that takes about two weeks or more\./.test(t) && !/up to about 14 days/.test(t), `${f.slice(3)} says about two weeks or more`);
  }
}
console.log(`test-index-live-proof: ${n} passed`);
