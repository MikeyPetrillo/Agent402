#!/usr/bin/env node
// A seller below its paywallUptime minimum is read daily. The rotation reads a
// seller about once every (sellers / X402_PAYWALL_PROBES_PER_CYCLE) cycles,
// days apart across the index, so a seller with a working paywall and one
// reading waited weeks before its reputation record could score it. A seller
// that holds a reading and has fewer than MIN_SAMPLES.paywallUptime in the
// window is read again once a day has passed since its last reading, from a
// budget of its own per cycle (X402_PAYWALL_SCORING_PER_CYCLE), until it has
// the minimum (src/x402-index.js paywallScoringTurn). One whose entry holds no
// reading is read from up to half of that budget, at most once a day.
//
// What is pinned, on a fake clock over a stub fleet with the real reputation
// fold (src/seller-reputation.js foldEntry and its loaded state):
//   * a seller with 1 reading is read again 24 hours after it and reaches the
//     minimum in about 4 days; no scoring read comes within 24 hours of the
//     seller's last reading;
//   * a seller already at the minimum takes no scoring read, and its rotation
//     reads are the same as in a run with no scoring budget;
//   * the budget per cycle holds with many eligible sellers, and the rotated
//     visiting order reaches every one;
//   * through the real crawl (crawlSeller -> paywallForCrawl -> probePaywall),
//     the caller passes the seller's key, and a read that sends nothing gives
//     its place back;
//   * X402_PAYWALL_PROBES_PER_CYCLE=0 still stops every probe (a child).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("paywall-scoring"));
process.env.X402_INDEX_CRAWL = "off";
// One rotation read per cycle over a fleet of about 400: each seller's
// rotation turn comes about 8 days apart, the ratio production runs at.
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "1";
process.env.X402_PAYWALL_RECHECKS_PER_CYCLE = "25";
process.env.X402_PAYWALL_SCORING_PER_CYCLE = "5";
delete process.env.X402_PAYWALL_FAILED_RECHECK_HOURS;
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "paywall-scoring-")), "removed-origins.json");
}
const { spawnSync } = await import("node:child_process");
const { fileURLToPath } = await import("node:url");
const { createServer } = await import("node:http");
const { childJson } = await import("./lib/child-json.js");
const idx = await import("../src/x402-index.js");
const rep = await import("../src/seller-reputation.js");
const { PAYWALL_SCORING_PER_CYCLE, PAYWALL_SCORING_MIN_GAP_MS, CRAWL_INTERVAL_MS } = await import("../src/crawl-cadence.js");
const { __paywallProbeTurnForTest: turnOf, __paywallBudgetsForTest: budgets, __resetPaywallProbeForTest: resetBudgets, _cacheForTests, paywallScoringTurn } = idx;
const { foldEntry, MIN_SAMPLES, __setReputationEnabledForTest, __adoptReputationForTest, __resetReputationForTest } = rep;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const HOUR = 3_600_000, DAY = 24 * HOUR;
const MIN = MIN_SAMPLES.paywallUptime;
ok(PAYWALL_SCORING_PER_CYCLE === 5, `the budget reads its variable (${PAYWALL_SCORING_PER_CYCLE})`);
ok(PAYWALL_SCORING_MIN_GAP_MS === DAY, "the gap between scoring reads is a day");
ok(MIN === 5, `the paywall minimum this suite reasons about is 5 (${MIN})`);

// ---------------------------------------------------------------- the simulation
// A fleet in the index cache, a 30-minute cycle on a fake clock, the budgets
// refilled at each cycle's start and the visiting order rotated (as runCrawl
// does), a reading stamped whenever the crawl's decision says to probe, and
// the reputation pass folding the fleet every hour into the loaded record.
function simulate({ fleet, days, scoringPerCycle, t0 }) {
  const cache = _cacheForTests();
  cache.clear();
  __resetReputationForTest();
  __setReputationEnabledForTest(true);
  const body = { v: 1, since: t0, updatedAt: t0, sellers: {} };
  for (const s of fleet) {
    const entry = { manifest: null, tools: [], fetchedAt: t0, error: null, history: [1], paywall: null };
    cache.set(s.origin, entry);
    // Earlier readings, folded at their own times.
    // Oldest first: the fold keeps a reading only when it is newer than the last.
    for (const at of [...s.readings].sort((x, y) => x - y)) {
      entry.paywall = { ok: true, status: 402, url: `${s.origin}/v1/quote`, at, ms: 120, mpp: false };
      body.sellers[s.origin] = foldEntry(body.sellers[s.origin], entry, at);
    }
  }
  __adoptReputationForTest(body);
  const reads = new Map(fleet.map((s) => [s.origin, []])); // origin -> [{ at, kind }]
  const cycleCaps = [];
  let cursor = 0, rotate = 0;
  const cycles = Math.round((days * DAY) / CRAWL_INTERVAL_MS);
  for (let c = 0; c < cycles; c++) {
    const now = t0 + c * CRAWL_INTERVAL_MS;
    resetBudgets({ cursor, recheckBudget: 25, scoringBudget: scoringPerCycle });
    const order = [...cache.keys()];
    rotate = (rotate + 1) % order.length;
    const visit = order.slice(rotate).concat(order.slice(0, rotate));
    let scoredThisCycle = 0;
    for (const origin of visit) {
      const prev = cache.get(origin);
      const t = turnOf(prev, { now, origin, tools: null });
      if (!t) continue;
      if (t === "scoring") scoredThisCycle++;
      reads.get(origin).push({ at: now, kind: t === "scoring" ? "scoring" : "rotation" });
      prev.paywall = { ok: true, status: 402, url: `${origin}/v1/quote`, at: now, ms: 120, mpp: false };
    }
    cycleCaps.push(scoredThisCycle);
    cursor = budgets().cursor;
    // The hourly pass.
    if (c % 2 === 1) {
      for (const [origin, entry] of cache) body.sellers[origin] = foldEntry(body.sellers[origin], entry, now);
      __adoptReputationForTest({ ...body, updatedAt: now });
    }
  }
  return { reads, cycleCaps, body };
}

const t0 = Date.UTC(2026, 10, 2, 0, 0, 0);
const fleetOf = () => {
  const fleet = [];
  // One seller with one reading taken at the start.
  fleet.push({ origin: "https://one.example.test", readings: [t0] });
  // Sellers already at the minimum: one reading on each of the last 5 days.
  for (let i = 0; i < 6; i++) fleet.push({ origin: `https://full${i}.example.test`, readings: [1, 2, 3, 4, 5].map((d) => t0 - d * DAY + i * HOUR) });
  // A seller with no reading at all.
  fleet.push({ origin: "https://none.example.test", readings: [] });
  // Padding the cache so the rotation reads each seller days apart, as in production.
  for (let i = 0; i < 400; i++) fleet.push({ origin: `https://pad${i}.pad.test`, readings: [1, 2, 3, 4, 5].map((d) => t0 - d * DAY) });
  return fleet;
};

{
  const { reads, cycleCaps } = simulate({ fleet: fleetOf(), days: 6, scoringPerCycle: PAYWALL_SCORING_PER_CYCLE, t0 });
  const one = reads.get("https://one.example.test");
  const scoring = one.filter((r) => r.kind === "scoring");
  ok(scoring.length >= 1 && scoring[0].at >= t0 + DAY && scoring[0].at < t0 + DAY + 2 * CRAWL_INTERVAL_MS,
    `a seller with 1 reading is read again 24 hours after it (${scoring.length ? (scoring[0].at - t0) / HOUR : "none"} h)`);
  // Readings in the window, the start one included: the minimum is reached by about day 4.
  const times = [t0, ...one.map((r) => r.at)];
  const fifth = times[MIN - 1];
  ok(fifth != null && fifth - t0 <= 4 * DAY + 4 * CRAWL_INTERVAL_MS, `it reaches ${MIN} readings in about 4 days (${fifth != null ? ((fifth - t0) / DAY).toFixed(2) : "never"} days)`);
  ok(scoring.every((r) => r.at <= fifth), `no scoring read after it reached the minimum (${scoring.length} scoring reads)`);
  let minGap = Infinity;
  for (let i = 1; i < times.length; i++) if (one[i - 1].kind === "scoring") minGap = Math.min(minGap, times[i] - times[i - 1]);
  ok(minGap >= DAY, `no scoring read within 24 hours of its last reading (smallest gap ${minGap / HOUR} h)`);
  // Across the whole fleet, the same 24-hour rule.
  let fleetGapOk = true;
  for (const [, rs] of reads) for (let i = 1; i < rs.length; i++) if (rs[i].kind === "scoring" && rs[i].at - rs[i - 1].at < DAY) fleetGapOk = false;
  ok(fleetGapOk, "no seller in the fleet takes a scoring read within 24 hours of its previous read");
  const fullScoring = [...reads].filter(([o]) => /full\d|pad\d/.test(o)).flatMap(([, rs]) => rs).filter((r) => r.kind === "scoring");
  ok(fullScoring.length === 0, `a seller at the minimum takes no scoring read (${fullScoring.length})`);
  const none = reads.get("https://none.example.test");
  ok(none.length >= MIN && none[0].at < t0 + DAY && none.slice(1, MIN).every((r, k) => r.at - none[k].at < DAY + 2 * CRAWL_INTERVAL_MS), `a seller with no reading gets its first within the day, then one a day to the minimum (${none.slice(0, MIN).map((r) => ((r.at - t0) / HOUR).toFixed(1))} h)`);
  ok(maxOf(cycleCaps) <= PAYWALL_SCORING_PER_CYCLE, `no cycle exceeds the budget (${maxOf(cycleCaps)})`);

  // The same fleet with no scoring budget: the full sellers' reads are identical.
  const base = simulate({ fleet: fleetOf(), days: 6, scoringPerCycle: 0, t0 });
  const key = (rs) => JSON.stringify(rs.map((r) => r.at));
  const fulls = [...reads.keys()].filter((o) => /full\d|pad\d/.test(o));
  const same = fulls.every((o) => key(reads.get(o)) === key(base.reads.get(o)));
  const totalFull = fulls.reduce((n, o) => n + reads.get(o).length, 0);
  const totalBase = fulls.reduce((n, o) => n + base.reads.get(o).length, 0);
  ok(same && totalFull === totalBase && totalFull > 0, `sellers at the minimum keep exactly the rotation's reads (${totalFull} vs ${totalBase} with no budget)`);
  ok(base.reads.get("https://one.example.test").every((r) => r.kind === "rotation"), "with no budget the seller below the minimum waits on the rotation");
}

// Many eligible sellers: the cap holds each cycle and the rotated order reaches them all.
{
  const fleet = [];
  for (let i = 0; i < 40; i++) fleet.push({ origin: `https://many${i}.example.test`, readings: [t0 - 2 * DAY] });
  for (let i = 0; i < 400; i++) fleet.push({ origin: `https://pad${i}.pad.test`, readings: [1, 2, 3, 4, 5].map((d) => t0 - d * DAY) });
  const { reads, cycleCaps } = simulate({ fleet, days: 1, scoringPerCycle: PAYWALL_SCORING_PER_CYCLE, t0 });
  ok(cycleCaps.slice(0, 7).every((n) => n === PAYWALL_SCORING_PER_CYCLE), `with 40 eligible sellers each early cycle spends exactly the budget (${cycleCaps.slice(0, 7).join(",")})`);
  ok(maxOf(cycleCaps) <= PAYWALL_SCORING_PER_CYCLE, `and none exceeds it (${maxOf(cycleCaps)})`);
  // A seller the rotation happened to read that day needs no scoring read.
  const reached = [...reads].filter(([o, rs]) => o.includes("many") && rs.length > 0).length;
  const byScoring = [...reads].filter(([o, rs]) => o.includes("many") && rs.some((r) => r.kind === "scoring")).length;
  ok(reached === 40 && byScoring >= 40 - 2, `the rotated order reaches every eligible seller within the day (${reached}/40, ${byScoring} by scoring reads)`);
  const twice = [...reads].filter(([o, rs]) => o.includes("many") && rs.filter((r) => r.kind === "scoring").length > 1).length;
  ok(twice === 0, `and none twice inside the day (${twice})`);
}

// The pure rule.
{
  __resetReputationForTest();
  __setReputationEnabledForTest(true);
  const now = t0 + 10 * DAY;
  const o = "https://pure.example.test";
  const prev = { paywall: { ok: true, status: 402, at: now - 25 * HOUR } };
  __adoptReputationForTest({ v: 1, since: t0, updatedAt: now, sellers: { [o]: foldEntry(null, prev, now) } });
  ok(paywallScoringTurn(prev, o, now) === true, "one reading, a day old: due");
  ok(paywallScoringTurn({ paywall: { ...prev.paywall, at: now - 23 * HOUR } }, o, now) === false, "one reading, 23 hours old: not due");
  // No reading held: read from at most half the budget, and not again inside a
  // day of the last try, whether or not that try read anything.
  {
    resetBudgets({ cursor: 1, recheckBudget: 0, scoringBudget: 4 });
    const none = { paywall: null }, turns = [];
    for (let i = 0; i < 6; i++) turns.push(turnOf(none, { now, origin: `https://unread${i}.example.test`, tools: null }));
    ok(turns.filter((t) => t === "scoring").length === 2 && budgets().scoring === 2, `sellers with no reading take at most half the budget (${turns.map(String)})`);
    ok(turnOf(prev, { now, origin: o, tools: null }) === "scoring", "and the rest is left for a seller part way to its score");
    resetBudgets({ cursor: 1, recheckBudget: 0, scoringBudget: 50 });
    const again = (at) => paywallScoringTurn(none, "https://unread0.example.test", at);
    ok(again(now) === true && turnOf(none, { now, origin: "https://unread0.example.test", tools: null }) === "scoring" && again(now + 23 * HOUR) === false && again(now + DAY) === true, "one that was tried is not tried again for a day, though it still holds no reading");
    // The entry lost its reading, the reputation record did not: still a day apart.
    const lost = "https://lost.example.test", readAt = now - 2 * HOUR;
    __adoptReputationForTest({ v: 1, since: t0, updatedAt: now, sellers: { [lost]: foldEntry(null, { paywall: { ok: true, status: 402, at: readAt } }, readAt) } });
    ok(paywallScoringTurn(none, lost, now) === false && paywallScoringTurn(none, lost, readAt + DAY) === true, "a reading the entry no longer holds, but the reputation record does, is counted from");
    __adoptReputationForTest({ v: 1, since: t0, updatedAt: now, sellers: { [o]: foldEntry(null, prev, now) } });
    resetBudgets({ cursor: 1, recheckBudget: 0, scoringBudget: 0 });
    ok(turnOf(none, { now, origin: "https://unread9.example.test", tools: null }) === false, "no budget: none is read");
  }
  ok(paywallScoringTurn(prev, null, now) === false, "no seller key: not due");
  __setReputationEnabledForTest(false);
  ok(paywallScoringTurn(prev, o, now) === false, "reputation not recorded in this process: not due");
  __setReputationEnabledForTest(true);
  __resetReputationForTest();
  __setReputationEnabledForTest(true);
  ok(paywallScoringTurn(prev, o, now) === false, "reputation not loaded yet: not due");
}

// ---------------------------------------------------------------- the real crawl
{
  const mode = new Map(); // host -> status
  const hits = new Map();
  const server = createServer((req, res) => {
    const [, host] = req.url.split("/");
    const status = mode.get(host) || 402;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: status === 402 ? "payment required" : "bad request" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const loop = `http://127.0.0.1:${server.address().port}`;
  idx.__setProbeFetchForTest((url, opts) => {
    const u = new URL(url);
    if (/\bprobePaywall\b/.test(String(new Error().stack))) hits.set(u.hostname, (hits.get(u.hostname) || 0) + 1);
    if (!u.hostname.endsWith(".example.test")) return Promise.reject(Object.assign(new Error(`left the test hosts: ${url}`), { code: "ENOTFOUND" }));
    const target = new URL(loop);
    target.pathname = `/${u.hostname}${u.pathname}`;
    target.search = u.search;
    return fetch(target, { ...opts, redirect: "manual" });
  });
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "b2".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
  const served = new Map();
  idx.__setCrawlFetchForTest(async (url) => {
    if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
    const hit = served.get(url);
    if (!hit) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
    return { html: JSON.stringify(hit), finalUrl: url, validators: null };
  });
  idx.__testResetSubmitted();
  const cache = _cacheForTests();
  cache.clear();
  for (let i = 0; i < 2000; i++) cache.set(`https://pad${i}.pad.test`, { manifest: null, tools: [], fetchedAt: Date.now(), error: null, history: [1] });
  const seller = (name, { paid = true } = {}) => {
    const o = `https://${name}.example.test`;
    served.set(`${o}/.well-known/x402`, { x402Version: 2, name: "Quote seller", resources: [{ resource: `${o}/v1/quote`, method: "GET", description: "One quote.", ...(paid ? { price: "$0.005", accepts } : { price: "$0" }) }] });
    return o;
  };
  const host = (o) => new URL(o).hostname;
  const crawl = async (o) => { idx.__resetRobotsCacheForTest(); await idx.__crawlSellerForTest(o); return cache.get(o); };
  const adoptFor = (entries) => {
    const now = Date.now();
    const sellers = {};
    for (const [o, readings] of entries) for (const at of [...readings].sort((x, y) => x - y)) sellers[o] = foldEntry(sellers[o], { paywall: { ok: true, status: 402, at, ms: 100 } }, at);
    __resetReputationForTest();
    __setReputationEnabledForTest(true);
    __adoptReputationForTest({ v: 1, since: now - 10 * DAY, updatedAt: now, sellers });
  };

  // One reading, 25 hours old: the next crawl reads it, the one after does not.
  const a = seller("crawl-one");
  resetBudgets({ cursor: 1, scoringBudget: 5 });
  await crawl(a); // first crawl: the registration-less scheduled read, no reading yet (rotation's)
  const first = cache.get(a);
  const at0 = Date.now() - 25 * HOUR;
  first.paywall = { ok: true, status: 402, url: `${a}/v1/quote`, at: at0, ms: 100, mpp: false };
  adoptFor([[a, [at0]]]);
  hits.set(host(a), 0);
  resetBudgets({ cursor: 1, scoringBudget: 5 });
  const r1 = await crawl(a);
  ok(hits.get(host(a)) === 1 && r1.paywall.at > at0, `through the real crawl a seller below the minimum is read a day after its last reading (${hits.get(host(a))} probe)`);
  ok(budgets().scoring === 4, `and it spent one scoring place (${budgets().scoring} left)`);
  adoptFor([[a, [at0, r1.paywall.at]]]);
  resetBudgets({ cursor: 1, scoringBudget: 5 });
  await crawl(a);
  ok(hits.get(host(a)) === 1, `the next crawl inside 24 hours does not read it (${hits.get(host(a))} probe)`);

  // At the minimum: the crawl leaves it to the rotation.
  const b = seller("crawl-full");
  await crawl(b);
  const atB = Date.now() - 25 * HOUR;
  cache.get(b).paywall = { ok: true, status: 402, url: `${b}/v1/quote`, at: atB, ms: 100, mpp: false };
  adoptFor([[b, [1, 2, 3, 4, 5].map((d) => atB - d * HOUR)]]);
  hits.set(host(b), 0);
  resetBudgets({ cursor: 1, scoringBudget: 5 });
  await crawl(b);
  ok(hits.get(host(b)) === 0 && budgets().scoring === 5, `a seller at the minimum is not read by the crawl (${hits.get(host(b))} probes, ${budgets().scoring} places left)`);

  // A scoring read that sends nothing gives its place back.
  const c = seller("crawl-free", { paid: false });
  await crawl(c);
  const atC = Date.now() - 25 * HOUR;
  cache.get(c).paywall = { ok: true, status: 402, url: `${c}/v1/quote`, at: atC, ms: 100, mpp: false };
  adoptFor([[c, [atC]]]);
  hits.set(host(c), 0);
  resetBudgets({ cursor: 1, scoringBudget: 5 });
  await crawl(c);
  ok(hits.get(host(c)) === 0 && budgets().scoring === 5, `a seller with no paid route to ask keeps the budget whole (${hits.get(host(c))} probes, ${budgets().scoring} left)`);
  server.close();
}

// ---------------------------------------------------------------- probes off
{
  const here = fileURLToPath(new URL(".", import.meta.url));
  const code = `
    import "./lib/offline-stores.js";
    const idx = await import("../src/x402-index.js");
    const rep = await import("../src/seller-reputation.js");
    const o = "https://off.example.test";
    const now = Date.now();
    const prev = { paywall: { ok: true, status: 402, at: now - 3 * 86400000 } };
    rep.__setReputationEnabledForTest(true);
    rep.__adoptReputationForTest({ v: 1, since: now, updatedAt: now, sellers: { [o]: rep.foldEntry(null, prev, now) } });
    idx._cacheForTests().set(o, prev);
    idx.__resetPaywallProbeForTest({ cursor: 0, scoringBudget: 25 });
    const turns = [];
    for (let i = 0; i < 5; i++) turns.push(idx.__paywallProbeTurnForTest(prev, { now, origin: o }));
    console.log(JSON.stringify({ rule: idx.paywallScoringTurn(prev, o, now), turns, forced: idx.__paywallProbeTurnForTest(prev, { now, origin: o, force: true }) }));
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: here, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ...ownStoreEnv("paywall-scoring-off"), X402_PAYWALL_PROBES_PER_CYCLE: "0", X402_PAYWALL_SCORING_PER_CYCLE: "25" },
  });
  let out = null;
  try { out = childJson(r.stdout); } catch (e) { console.log(r.stderr?.slice(-2000)); }
  ok(out?.rule === true, `the seller is below its minimum and a day past its reading (${JSON.stringify(out)})`);
  ok(out && out.turns.every((t) => t === false) && out.forced === false, "X402_PAYWALL_PROBES_PER_CYCLE=0 still stops every paywall probe, scoring reads and registrations included");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
