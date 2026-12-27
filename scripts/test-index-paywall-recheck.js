#!/usr/bin/env node
// A failed paywall verdict expires. The per-origin `paywall` reading is taken
// on a rotation that reaches each seller days apart across the index, and a
// stored failure was otherwise carried forward on every crawl, so a seller
// that fixed its paywall (or re-registered) kept the old failure until its
// rotation slot came round. Offline: documents go through the crawl seam and
// probes through the probe seam, against one loopback listener, so the REAL
// crawl pipeline (crawlSeller -> probePaywall) runs with no network.
//
// What is pinned:
//   * a failed verdict younger than the window is carried forward with its own
//     `at` (no probe); past the window the next crawl re-probes it and a seller
//     that now answers 402 reads ok with a new `at`;
//   * a seller that keeps failing is re-probed at most once per window;
//   * a re-registration (and a first registration) probes the paywall at once;
//   * the re-check budget per cycle holds, and the next cycle's budget reaches
//     the seller the last one could not;
//   * a documentation template route is never the probed URL, and a stored
//     failure measured on one is expired;
//   * the read a seller's re-check request asked for probes the paywall too,
//     from the same per-cycle re-check budget and under the same holds, and a
//     scheduled read nobody asked for still waits its turn.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
Object.assign(process.env, ownStoreEnv("paywall-recheck"));
process.env.X402_INDEX_CRAWL = "off";
// One rotation probe per cycle over a padded cache: the rotation never fires
// in this suite, so every probe seen is the re-check, the force, or nothing.
process.env.X402_PAYWALL_PROBES_PER_CYCLE = "1";
process.env.X402_PAYWALL_RECHECKS_PER_CYCLE = "2";
delete process.env.X402_PAYWALL_FAILED_RECHECK_HOURS;
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.REMOVED_ORIGINS_FILE = join(mkdtempSync(join(tmpdir(), "paywall-recheck-")), "removed-origins.json");
}
const { createServer } = await import("node:http");
const {
  paywallVerdictExpired, registerOrigin, sellerDetail, PAYWALL_REASONS, paywallWithReason,
  __setCrawlFetchForTest, __setProbeFetchForTest, __crawlSellerForTest, __testResetSubmitted, __resetRobotsCacheForTest,
  __resetForcedCrawlForTest, __resetPaywallProbeForTest, _cacheForTests,
  __crawlScheduledForTest, __paywallBudgetsForTest, __paywallProbeTurnForTest, PAYWALL_ASKED,
} = await import("../src/x402-index.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const DAY = 86_400_000;

// ---------------------------------------------------------------- pure rule
{
  const now = Date.now();
  ok(paywallVerdictExpired(null, now) === false, "no verdict is the rotation's business, not expired");
  ok(paywallVerdictExpired({ ok: true, status: 402, at: now - 30 * DAY, url: "https://a.example.test/v1/quote" }, now) === false, "a passing verdict is never expired here");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now - 23 * 3_600_000, url: "https://a.example.test/v1/quote" }, now) === false, "a failure younger than 24 hours stands");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now - 25 * 3_600_000, url: "https://a.example.test/v1/quote" }, now) === true, "a failure older than 24 hours is expired");
  ok(paywallVerdictExpired({ ok: false, status: 400, url: "https://a.example.test/v1/quote" }, now) === true, "a failure with no age is expired");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now, url: "https://a.example.test/v1/token/:param" }, now) === true, "a fresh failure measured on a :param template is expired");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now, url: "https://a.example.test/v1/token/%7Bsymbol%7D" }, now) === true, "a fresh failure measured on a {param} template is expired");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now, url: "https://a.example.test/v1/batch?payloads=%3Cjson-array%3E" }, now) === true, "a fresh failure measured on a query placeholder is expired");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now, url: "https://a.example.test/v1/batch?product=basic" }, now) === false, "a fresh failure on a real query value is not");
  ok(paywallVerdictExpired({ ok: false, status: 400, at: now - 2 * 3_600_000 }, now, 3_600_000) === true, "the window is a parameter");
}

// ---------------------------------------------------------------- loopback seller
// One listener stands in for every seller host: the probe seam sends
// https://<host>/<path> to /<host>/<path> on it, and it answers 500 (a broken
// paid route), 400 (our bare request's shape) or 402 by the host's current mode. The live-quote enrichment asks the same routes, so
// paywall probes are counted at the seam by their caller.
const mode = new Map();   // host -> status (402 default)
const hits = new Map();   // host -> paywall probes
const server = createServer((req, res) => {
  const [, host] = req.url.split("/");
  const status = mode.get(host) || 402;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(status === 402 ? { error: "payment required" } : { error: "bad request" }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const loop = `http://127.0.0.1:${server.address().port}`;
const asked = [];
__setProbeFetchForTest((url, opts) => {
  asked.push(url);
  const u = new URL(url);
  if (/\bprobePaywall\b/.test(String(new Error().stack))) hits.set(u.hostname, (hits.get(u.hostname) || 0) + 1);
  if (!u.hostname.endsWith(".example.test")) return Promise.reject(Object.assign(new Error(`left the test hosts: ${url}`), { code: "ENOTFOUND" }));
  // Fixed loopback origin; the stubbed host only picks a path on it.
  const target = new URL(loop);
  target.pathname = `/${u.hostname}${u.pathname}`;
  target.search = u.search;
  return fetch(target, { ...opts, redirect: "manual" });
});
const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "b2".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const manifestFor = (origin, { template = false } = {}) => ({
  x402Version: 2, name: "Quote seller",
  resources: [
    // A template listed FIRST: the probe must not pick it.
    ...(template ? [{ resource: `${origin}/v1/token/{symbol}`, method: "GET", description: "One token.", price: "$0.005", accepts }] : []),
    { resource: `${origin}/v1/quote`, method: "GET", description: "One quote.", price: "$0.005", accepts },
  ],
});
const served = new Map();
__setCrawlFetchForTest(async (url) => {
  if (url.endsWith("/robots.txt")) return { html: "User-agent: *\nAllow: /\n", finalUrl: url, validators: null };
  const hit = served.get(url);
  if (!hit) throw Object.assign(new Error(`Upstream returned HTTP 404 for ${url}`), { statusCode: 422 });
  return { html: JSON.stringify(hit), finalUrl: url, validators: null };
});

__testResetSubmitted();
// Pad the cache so the rotation's turn (every cache.size-th call) never comes.
const pad = () => { for (let i = 0; i < 2000; i++) _cacheForTests().set(`https://pad${i}.pad.test`, { manifest: null, tools: [], fetchedAt: Date.now(), error: null, history: [1] }); };
pad();
__resetPaywallProbeForTest({ cursor: 1 });
const seller = (name, opts) => { const o = `https://${name}.example.test`; served.set(`${o}/.well-known/x402`, manifestFor(o, opts)); return o; };
const hostOf = (o) => new URL(o).hostname;
const crawl = async (origin, opts) => { __resetRobotsCacheForTest(); await __crawlSellerForTest(origin, opts); return _cacheForTests().get(origin); };
const age = (origin, ms) => { const v = _cacheForTests().get(origin); v.paywall = { ...v.paywall, at: v.paywall.at - ms }; return v.paywall.at; };

// 1. Answers 500, then 402. A fresh failure stands; an expired one flips.
{
  const o = seller("flip");
  mode.set(hostOf(o), 500);
  const first = await crawl(o, { forcePaywall: true });
  ok(first?.paywall?.ok === false && first.paywall.status === 500, `the first reading is the 500 (${JSON.stringify(first?.paywall)})`);
  mode.set(hostOf(o), 402);
  const at0 = first.paywall.at;
  hits.set(hostOf(o), 0);
  const second = await crawl(o);
  ok(second?.paywall?.ok === false && second.paywall.at === at0, "a failure inside the window is carried forward with its own at");
  ok((hits.get(hostOf(o)) || 0) === 0, "and no paywall probe was sent for it");
  const aged = age(o, 25 * 3_600_000);
  const third = await crawl(o);
  ok(third?.paywall?.ok === true && third.paywall.status === 402, `past the window the next crawl re-probes and reads the 402 (${JSON.stringify(third?.paywall)})`);
  ok(third.paywall.at > aged && Date.now() - third.paywall.at < 60_000, "with a new at");
  ok(sellerDetail(hostOf(o))?.paywall?.ok === true, "the seller detail reads the fresh verdict");
}

// 2. Keeps failing: re-probed once per window, not on every crawl.
{
  __resetPaywallProbeForTest({ cursor: 1 });
  const o = seller("stuck");
  mode.set(hostOf(o), 500);
  await crawl(o, { forcePaywall: true });
  const aged = age(o, 25 * 3_600_000);
  hits.set(hostOf(o), 0);
  const a = await crawl(o);
  ok(a?.paywall?.ok === false && a.paywall.at > aged, "an expired failure is re-probed and stamped again");
  ok(hits.get(hostOf(o)) === 1, `one paywall probe for it (${hits.get(hostOf(o))})`);
  const b = await crawl(o);
  const c = await crawl(o);
  ok(b.paywall.at === a.paywall.at && c.paywall.at === a.paywall.at, "the next crawls inside the window carry it forward");
  ok(hits.get(hostOf(o)) === 1, `no further paywall probe inside the window (${hits.get(hostOf(o))})`);
}

// 3. A re-registration re-probes at once, whatever the verdict's age.
{
  __resetPaywallProbeForTest({ cursor: 1 });
  __resetForcedCrawlForTest();
  const o = seller("reregister");
  mode.set(hostOf(o), 500);
  const r0 = await registerOrigin(o, {});
  ok(r0?.listed === true, `a first registration lists it (${JSON.stringify({ listed: r0?.listed, error: r0?.error })})`);
  const v0 = _cacheForTests().get(o);
  ok(v0?.paywall?.ok === false && v0.paywall.status === 500, `and probes the paywall on its first crawl (${JSON.stringify(v0?.paywall)})`);
  mode.set(hostOf(o), 402);
  __resetForcedCrawlForTest();
  const r1 = await registerOrigin(o, {});
  const v1 = _cacheForTests().get(o);
  ok(r1?.listed === true && v1?.paywall?.ok === true && v1.paywall.status === 402, `a re-registration re-probes a fresh failure at once (${JSON.stringify(v1?.paywall)})`);
  ok(v1.paywall.at >= v0.paywall.at, "with a new at");
}

// 4. The re-check budget holds per cycle; the next cycle reaches the rest.
{
  const names = ["budget-a", "budget-b", "budget-c"];
  const origins = names.map((n) => seller(n));
  for (const o of origins) { mode.set(hostOf(o), 500); await crawl(o, { forcePaywall: true }); }
  const before = origins.map((o) => age(o, 25 * 3_600_000));
  __resetPaywallProbeForTest({ cursor: 1, recheckBudget: 2 });
  for (const o of origins) await crawl(o);
  const reprobed = origins.filter((o, i) => _cacheForTests().get(o).paywall.at > before[i]);
  ok(reprobed.length === 2, `a budget of 2 re-probes 2 of 3 expired sellers in one cycle (${reprobed.length})`);
  const left = origins.find((o) => !reprobed.includes(o));
  __resetPaywallProbeForTest({ cursor: 1, recheckBudget: 2 });
  await crawl(left);
  ok(_cacheForTests().get(left).paywall.at > before[origins.indexOf(left)], "the next cycle's budget reaches the one left over");
  __resetPaywallProbeForTest({ cursor: 1, recheckBudget: 0 });
  const o = origins[0];
  const held = age(o, 25 * 3_600_000);
  await crawl(o);
  ok(_cacheForTests().get(o).paywall.at === held, "a spent budget leaves an expired failure for a later cycle");
}

// 5. A template route is never the probed URL; a failure taken on one expires.
{
  __resetPaywallProbeForTest({ cursor: 1 });
  const o = seller("template", { template: true });
  mode.set(hostOf(o), 402);
  const v = await crawl(o, { forcePaywall: true });
  ok(v?.paywall?.ok === true && v.paywall.url === `${o}/v1/quote`, `the concrete route is probed, not the template listed first (${v?.paywall?.url})`);
  v.paywall = { ok: false, status: 400, url: `${o}/v1/token/:param`, at: Date.now(), mpp: false };
  const w = await crawl(o);
  ok(w?.paywall?.ok === true && w.paywall.url === `${o}/v1/quote`, `a fresh failure measured on a template is re-probed at once (${JSON.stringify(w?.paywall)})`);
}

// 6. OUR PROBE IS NOT THE SELLER'S VERDICT. A 400 or 422 to our bare unpaid
// request (no parameters, or an empty `{}` body) answers our request's
// shape, and a probe that never completed (our time limit, a connection
// that did not finish) read nothing: both are no verdict (ok null), never
// "not answering 402". A stored status-0 failure from an earlier build is
// re-probed at once.
{
  for (const st of [400, 422]) {
    __resetPaywallProbeForTest({ cursor: 1 });
    const o = seller(`shape${st}`);
    mode.set(hostOf(o), st);
    const v = await crawl(o, { forcePaywall: true });
    ok(v?.paywall?.ok === null && v.paywall.unknown === true && v.paywall.status === st && /not a well-formed request/.test(v.paywall.error || ""), `a ${st} to our bare probe is no verdict, never a failure (${JSON.stringify(v?.paywall)})`);
    ok(paywallVerdictExpired(v.paywall, Date.now()) === false && paywallVerdictExpired(v.paywall, Date.now() + 25 * 3_600_000) === true, "no verdict is re-read after the failure window, not every crawl");
  }
  {
    __resetPaywallProbeForTest({ cursor: 1 });
    const o = "https://postshape.example.test";
    served.set(`${o}/.well-known/x402`, { x402Version: 2, name: "Post seller", resources: [{ resource: `${o}/v1/run`, method: "POST", description: "Run one job.", price: "$0.005", accepts }] });
    mode.set(hostOf(o), 422);
    const v = await crawl(o, { forcePaywall: true });
    ok(v?.paywall?.ok === null && v.paywall.unknown === true && /an empty JSON body/.test(v.paywall.error || ""), `a 422 to our empty-body POST probe is no verdict (${JSON.stringify(v?.paywall)})`);
  }
  __resetPaywallProbeForTest({ cursor: 1 });
  const t = seller("timeout");
  const realProbe = (url, opts) => Promise.reject(Object.assign(new Error("Source URL did not respond within 8s - host may be slow or unreachable"), { statusCode: 504, hint: "source-timeout" }));
  __setProbeFetchForTest(realProbe);
  const vt = await crawl(t, { forcePaywall: true });
  ok(vt?.paywall?.ok === null && vt.paywall.unknown === true && vt.paywall.status === 0 && /did not complete/.test(vt.paywall.error || ""), `a probe of ours that timed out is no verdict (${JSON.stringify(vt?.paywall)})`);
  ok(paywallVerdictExpired({ ok: false, status: 0, at: Date.now(), url: `${t}/v1/quote`, error: "timeout" }, Date.now()) === true, "a stored status-0 failure (our probe, an earlier build) is re-probed at once");
}

// 7. EVERY VERDICT OTHER THAN A 402 SAYS WHY, in a fixed vocabulary, on the
// stored verdict and on ?seller= (with the code's sentence); a 402 carries none.
{
  __setProbeFetchForTest((url, opts) => {
    const u = new URL(url);
    const target = new URL(loop);
    target.pathname = `/${u.hostname}${u.pathname}`;
    return fetch(target, { ...opts, redirect: "manual" });
  });
  const cases = [[200, "answered_free"], [204, "answered_free"], [302, "redirected"], [401, "auth_required"], [403, "auth_required"], [404, "client_error"], [429, "client_error"], [500, "server_error"], [503, "server_error"], [400, "probe_malformed"], [402, null]];
  for (const [st, want] of cases) {
    __resetPaywallProbeForTest({ cursor: 1 });
    const o = seller(`reason${st}`);
    mode.set(hostOf(o), st);
    const v = await crawl(o, { forcePaywall: true });
    ok(v?.paywall?.status === st && (v.paywall.reason ?? null) === want, `HTTP ${st} stores reason ${want} (${JSON.stringify(v?.paywall)})`);
    const d = sellerDetail(hostOf(o))?.paywall;
    ok((d?.reason ?? null) === want && (want ? d.reasonNote === PAYWALL_REASONS[want] : d.reasonNote === undefined), `?seller= reads reason ${want} with its sentence for HTTP ${st}`);
  }
  __setProbeFetchForTest(() => Promise.reject(Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" })));
  __resetPaywallProbeForTest({ cursor: 1 });
  const vi = await crawl(seller("reasonreset"), { forcePaywall: true });
  ok(vi?.paywall?.ok === null && vi.paywall.reason === "probe_incomplete", `a probe that did not complete is probe_incomplete (${JSON.stringify(vi?.paywall)})`);
  // A verdict stored before reasons were recorded is read with one.
  ok(paywallWithReason({ ok: false, status: 503, url: "https://a.example.test/x", at: 1 })?.reason === "server_error", "a stored failure without a reason reads one from its status");
  ok(paywallWithReason({ ok: false, status: 0, url: "https://a.example.test/x", at: 1 })?.reason === "probe_incomplete", "a stored status-0 failure reads probe_incomplete");
  ok(paywallWithReason({ ok: null, unknown: true, status: 422, url: "https://a.example.test/x", at: 1 })?.reason === "probe_malformed", "a stored no-verdict with a status reads probe_malformed");
  ok(paywallWithReason({ ok: true, status: 402, at: 1 })?.reason === undefined && paywallWithReason(null) === null, "a passing verdict and none carry no reason");
  ok(Object.keys(PAYWALL_REASONS).length === 7 && Object.isFrozen(PAYWALL_REASONS), "the vocabulary is fixed");
}

// 8. The read a re-check request asked for takes the paywall reading.
{
  // The loopback seller again (the section above ends on a probe that never completes).
  __setProbeFetchForTest((url, opts) => {
    const u = new URL(url);
    if (/\bprobePaywall\b/.test(String(new Error().stack))) hits.set(u.hostname, (hits.get(u.hostname) || 0) + 1);
    const target = new URL(loop);
    target.pathname = `/${u.hostname}${u.pathname}`;
    return fetch(target, { ...opts, redirect: "manual" });
  });
  // Each seller here is its own operator, so one's daily allowance (spent by
  // the sections above on example.test) never holds another's read.
  const own = (name) => { const o = `https://quote.${name}.test`; served.set(`${o}/.well-known/x402`, manifestFor(o)); return o; };
  const scheduledRead = async (o, opts) => { __resetRobotsCacheForTest(); const skip = await __crawlScheduledForTest(o, opts); return { skip, v: _cacheForTests().get(o) }; };
  // A seller with a passing verdict: nothing is expired, the rotation is not due.
  const o = own("asked");
  const first = await crawl(o, { forcePaywall: true });
  ok(first?.paywall?.ok === true, "control: the seller holds a passing verdict");
  const at0 = age(o, 2 * 3_600_000);
  __resetPaywallProbeForTest({ cursor: 1 });
  hits.set(hostOf(o), 0);
  const plain = await crawl(o, { scheduled: true });
  ok((hits.get(hostOf(o)) || 0) === 0 && plain.paywall.at === at0, "control: a scheduled read nobody asked for sends no paywall probe");
  ok(__paywallBudgetsForTest().recheck === 2, "and spends none of the re-check budget");
  const asked1 = await scheduledRead(o, { asked: true });
  ok(asked1.skip === null && (hits.get(hostOf(o)) || 0) === 1, `the asked read sends one paywall probe (skip ${asked1.skip}, probes ${hits.get(hostOf(o)) || 0})`);
  ok(asked1.v.paywall.ok === true && asked1.v.paywall.at > at0 && asked1.v.fetchedAt <= asked1.v.paywall.at + 60_000, "and stores a verdict taken after the request");
  ok(__paywallBudgetsForTest().recheck === 1, `from the per-cycle re-check budget (${__paywallBudgetsForTest().recheck} left of 2)`);

  // A seller that holds no reading at all: the asked read takes its first.
  const n = own("askednew");
  await crawl(n);
  ok(_cacheForTests().get(n)?.paywall == null, "control: a seller read off its rotation turn holds no paywall reading");
  __resetPaywallProbeForTest({ cursor: 1 });
  const asked2 = await scheduledRead(n, { asked: true });
  ok(asked2.v?.paywall?.ok === true && asked2.v.paywall.status === 402, `the asked read takes its first reading (skip ${asked2.skip}, ${JSON.stringify(asked2.v?.paywall)})`);

  // The budget is the cycle's: with none left the asked read sends no probe.
  const b = own("askedspent");
  await crawl(b, { forcePaywall: true });
  const atB = age(b, 2 * 3_600_000);
  __resetPaywallProbeForTest({ cursor: 1, recheckBudget: 0, scoringBudget: 0 });
  hits.set(hostOf(b), 0);
  const spent = await scheduledRead(b, { asked: true });
  ok(spent.skip === null && (hits.get(hostOf(b)) || 0) === 0 && spent.v.paywall.at === atB, `with the cycle's re-check budget spent the asked read sends no probe and keeps the verdict it held (skip ${spent.skip}, probes ${hits.get(hostOf(b)) || 0})`);

  // The holds stand: a route that refused the shape of our request is not asked again inside its interval.
  const h = own("askedheld");
  mode.set(hostOf(h), 400);
  const refused = await crawl(h, { forcePaywall: true });
  ok(refused?.paywall?.ok === null && refused.paywall.status === 400, `control: the route refused our request's shape (${JSON.stringify(refused?.paywall)})`);
  __resetPaywallProbeForTest({ cursor: 1 });
  hits.set(hostOf(h), 0);
  const held = await scheduledRead(h, { asked: true });
  ok(held.skip === null && (hits.get(hostOf(h)) || 0) === 0 && held.v.paywall.at === refused.paywall.at, `an asked read does not repeat a probe the route refused inside the per-route interval (skip ${held.skip}, probes ${hits.get(hostOf(h)) || 0}, ${JSON.stringify(held.v.paywall)})`);
  ok(__paywallBudgetsForTest().recheck === 2, "and a held probe spends no budget");

  // The decision itself: asked is not a registration's force.
  __resetPaywallProbeForTest({ cursor: 1, recheckBudget: 1 });
  const passing = { paywall: { ok: true, status: 402, at: Date.now() - 3_600_000, url: "https://a.example.test/v1/quote" } };
  ok(__paywallProbeTurnForTest(passing, { force: PAYWALL_ASKED, origin: "https://a.example.test" }) === true && __paywallBudgetsForTest().recheck === 0, "the decision: asked takes a turn and one unit of the budget");
  ok(__paywallProbeTurnForTest(passing, { force: PAYWALL_ASKED, origin: "https://a.example.test" }) === false, "asked with the budget spent takes none");
  ok(__paywallProbeTurnForTest(passing, { force: true, origin: "https://a.example.test" }) === true && __paywallBudgetsForTest().recheck === 0, "a registration still probes at once, outside the budget");
  __resetPaywallProbeForTest({ cursor: 1 });
}

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
