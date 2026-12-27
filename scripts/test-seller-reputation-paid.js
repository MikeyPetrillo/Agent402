// Seller reputation: free summary, paid detail.
//
//   A. Offline: the free summary (reputationSummaryOf, toolReputationSummaryOf)
//      carries a verdict and one word per metric and no count of any kind (no
//      score, sample size, price read or excluded-sample figure), over every
//      record shape; the words follow the bands; the paid tool's handler
//      answers the detail (scores, sample sizes, latency buckets, history,
//      route rows) for a listed seller, a 200 that says so for this host and
//      for a seller the index does not hold, a 503 while the index loads, and a
//      400 naming the field for a missing or oversized value. The tool is
//      wallet-only and off the free tier.
//   B. A paid-mode boot (stub facilitator, port 0): the detail route answers
//      402 to an unpaid GET with the payment challenge, while
//      /api/reputation?seller= stays free (never 402); the owner route serves an
//      unproven caller nothing, and a proof header on the paid route still meets the 402.
import "./lib/offline-stores.js";
import { waitUntil } from "./lib/wait-until.js";
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";

const R = await import("../src/seller-reputation.js");
const { buildSellerReputationTool, SELLER_REPUTATION_SLUG, SELLER_REPUTATION_ROUTE } = await import("../src/tools/seller-reputation-kit.js");
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The numeric leaves the free summary may carry.
const SUMMARY_NUMBERS = /^(?:windowDays|metrics\.(?:manifestUptime|paywallUptime|responsiveness|priceMatchesListing)\.readings|metrics\.[A-Za-z]+\.readingsNeeded)$/;
// Every numeric leaf of a value, with its path.
const numbers = (v, path = "", out = []) => {
  if (typeof v === "number") out.push(path);
  else if (Array.isArray(v)) v.forEach((x, i) => numbers(x, `${path}[${i}]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) numbers(x, path ? `${path}.${k}` : k, out);
  return out;
};
const COUNT_KEY = /score|sample|count|settle|payer|buyer|calls|^n$|listedPrice|livePrice|excluded|observedDays/i;
const keys = (v, out = []) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); keys(x, out); } return out; };

// ---------------------------------------------------------------- A. offline
const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 1, 12), today = Math.floor(NOW / DAY);
const series = (good, n) => { const s = []; for (let i = n - 1; i >= 0; i--) s.push(today - i, i < good ? 1 : 0, 1); return s; };
const shapes = {
  empty: {},
  low: { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(2, 20), p: series(1, 10), l: [today, 9000, today, 9000, today, 9000, today, 9000, today, 9000], q: [10, 1, NOW] }, delivery: { d: series(1, 10) } },
  high: { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(20, 20), p: series(10, 10), l: [today, 100, today, 200, today, 300, today, 400, today, 500], q: [10, 10, NOW], rk: NOW }, delivery: { d: series(10, 10) }, recheck: { requestedAt: NOW - 1000 } },
  issueDays: { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(15, 20), p: series(5, 10), l: [], q: [4, 3, NOW] }, ourSideDays: [today, today - 1] },
};
for (const [name, sh] of Object.entries(shapes)) {
  const full = R.reputationOf({ ...sh, now: NOW });
  const sum = R.reputationSummaryOf(full);
  // The only numbers: the window, and per metric the readings it holds and
  // the minimum it needs; the delivery metric (a count of the router's
  // purchases from the seller) never gives the number it holds.
  const nums = numbers(sum).filter((p) => !SUMMARY_NUMBERS.test(p));
  ok(nums.length === 0, `summary (${name}): no number but the window and each metric's readings held and needed (${nums.join(", ") || "none"})`);
  ok(!("readings" in sum.metrics.delivery) && typeof sum.metrics.delivery.moreNeeded === "boolean" && !/\d/.test(sum.metrics.delivery.state), `summary (${name}): delivery says whether more are needed and never how many it holds (${sum.metrics.delivery.state})`);
  for (const k of ["manifestUptime", "paywallUptime", "responsiveness", "priceMatchesListing"]) {
    const m = sum.metrics[k], f = full.metrics[k];
    ok(m.readings === f.sampleSize && m.readingsNeeded === f.minSampleSize && m.moreNeeded === (f.status !== "scored") && typeof m.state === "string" && m.state.includes(String(m.readings === 0 ? m.readingsNeeded : m.readings)), `summary (${name}): ${k} says its readings and what it needs (${m.state})`);
  }
  ok(typeof sum.verdictState === "string" && (sum.verdict === "not-enough-data") === /waiting for|not scored/.test(sum.verdictState), `summary (${name}): the verdict says what it waits for (${sum.verdictState})`);
  const bad = keys(sum).filter((k) => COUNT_KEY.test(k));
  ok(bad.length === 0, `summary (${name}): no score, sample, count, price or settlement key (${bad.join(", ") || "none"})`);
  ok(["high", "medium", "low", "not-enough-data"].includes(sum.verdict), `summary (${name}): the verdict is a word (${sum.verdict})`);
  ok(Object.keys(sum.metrics).join() === Object.keys(full.metrics).join(), `summary (${name}): every metric is named`);
  // A control: the full record does carry the counts the summary drops.
  if (name !== "empty") ok(numbers(full).some((p) => /sampleSize/.test(p)), `control (${name}): the full record carries sample sizes`);
}
{
  const high = R.reputationSummaryOf(R.reputationOf({ ...shapes.high, now: NOW }));
  const low = R.reputationSummaryOf(R.reputationOf({ ...shapes.low, now: NOW }));
  ok(high.verdict === "high" && high.metrics.manifestUptime.level === "high" && high.metrics.delivery.level === "high", "a record scored 1 everywhere reads high");
  ok(low.metrics.manifestUptime.level === "low" && low.metrics.paywallUptime.level === "low" && low.metrics.delivery.level === "low", "a record scored low reads low");
  ok(R.levelOf(0.9) === "high" && R.levelOf(0.899) === "medium" && R.levelOf(0.6) === "medium" && R.levelOf(0.599) === "low" && R.levelOf(null) === null, "the bands: 0.9 high, 0.6 medium, under low");
  ok(high.metrics.delivery.label === R.DELIVERY_LABEL, "the delivery word keeps its label");
  const issue = R.reputationSummaryOf(R.reputationOf({ ...shapes.issueDays, now: NOW }));
  ok(issue.measurementIssue?.days?.length === 2 && !("excludedSamples" in issue.metrics.manifestUptime), "issue days are named; their excluded samples are not counted on the summary");
}
{
  const row = { method: "GET", route: "/api/x", price: 0.002, originDeclaredPrice: 0.001, quoteObservedAt: NOW - DAY };
  const s = R.toolReputationSummaryOf(row, { routes: { "GET /api/x": series(5, 5) }, url: "https://s.example/api/x", now: NOW });
  ok(s.price.status === "differs" && numbers(s).length === 0 && s.delivery.level === "high", `a route row's summary: a price word and a delivery word, no number (${JSON.stringify(s)})`);
}

// The tool, with its lookups injected.
{
  const SELLER = "https://s.example";
  const state = { ...shapes.high };
  const tool = buildSellerReputationTool({
    resolveKey: (raw) => (/s\.example/.test(raw) ? SELLER : null),
    getEntry: () => ({ tools: [{ method: "GET", route: "/api/x", price: 0.001, originDeclaredPrice: 0.001, quoteObservedAt: NOW - DAY }] }),
    getDetail: () => ({ reputation: R.reputationOf({ ...state, now: NOW }), latency: R.latencyBucketsOf(state.rec.l, NOW), history: R.historyOf({ rec: state.rec, delivery: state.delivery, now: NOW }) }),
    getRoutes: () => ({ "GET /api/x": series(5, 5) }),
    routeUrl: (k, r) => `${k}${r}`,
    isSelf: (raw) => /agent402\.tools/.test(raw),
    readiness: () => ({ ready: true }),
    now: () => NOW,
  });
  ok(tool.slug === SELLER_REPUTATION_SLUG && tool.route === SELLER_REPUTATION_ROUTE && tool.route.startsWith("GET "), `the tool is ${tool.route}`);
  ok(WALLET_ONLY_SLUGS.has(tool.slug) && !FREE_TIER_SLUGS.has(tool.slug), "wallet-only and off the free tier");
  const d = tool.handler({ seller: "s.example" });
  ok(d.listed === true && d.seller === SELLER && d.reputation?.metrics?.manifestUptime?.sampleSize === 20 && d.reputation.metrics.delivery.score === 1, "the detail carries each metric's score and sample size");
  ok(d.summary?.verdict === "high" && numbers(d.summary).filter((p) => !SUMMARY_NUMBERS.test(p)).length === 0, "and the same summary the free route serves");
  ok(d.latency?.samples === 5 && d.latency.medianMs === 300 && Array.isArray(d.latency.buckets) && d.latency.buckets.reduce((a, b) => a + b.samples, 0) === 5 && d.latency.buckets.at(-1).overMs > 0, `latency in buckets with the median (${JSON.stringify(d.latency?.buckets)})`);
  ok(Array.isArray(d.history?.days) && d.history.days.length === 20 && d.history.days.at(-1).manifest.n === 1 && !("delivery" in d.history.days.at(-1)), `the day-by-day history (${d.history?.days?.length} days)`);
  {
    // Delivery in the history is a word on a scored day, never a count: no number
    // under any day's delivery, in the served answer or the published example.
    const dayNums = (days) => (days || []).flatMap((x) => (x.delivery ? numbers(x.delivery) : []));
    ok(!d.history.days.some((x) => "delivery" in x), "a day under the delivery minimum carries no delivery entry at all");
    const scoredDays = R.historyOf({ rec: state.rec, delivery: { d: [today - 1, 4, 5, today, 1, 1, today - 40, 9, 9] }, now: NOW });
    ok(scoredDays.find((x) => x.day === new Date((today - 1) * DAY).toISOString().slice(0, 10))?.delivery?.level === "medium" && !("delivery" in scoredDays.at(-1)) && dayNums(scoredDays).length === 0, `only a scored day carries a delivery word, and no number (${JSON.stringify(scoredDays.slice(-2))})`);
    const onlyRouter = R.historyOf({ delivery: { d: [today, 1, 1, today - 1, 1, 2] }, now: NOW });
    ok(onlyRouter.length === 0, "a day with only unscored router calls adds no row, so the history never shows the router bought that day");
    ok(dayNums(tool.discovery.output.example.history.days).length === 0 && tool.discovery.output.example.history.days.some((x) => x.delivery?.level), "the published example's delivery days carry a word, no number");
    const w = R.deliveryDayWord;
    ok(JSON.stringify(w(5, 5)) === '{"status":"scored","level":"high"}' && w(3, 5).level === "medium" && w(1, 5).level === "low" && w(1, 1) === null && w(4, 4) === null && numbers(w(9, 9)).length === 0, "a day's delivery word: the metric's bands, no word under its minimum sample");
  }
  ok(d.routes?.rows?.[0]?.reputation?.delivery?.sampleSize === 5 && d.routes.rows[0].reputation.price.status === "matches" && d.routes.complete === true, "each route's outcome with its sample");
  const leaked = keys(d).filter((k) => /payer|buyer|settle|callsSettled|uniqueBuyers/i.test(k));
  ok(leaked.length === 0, `no payment, buyer or settlement key on the detail (${leaked.join(",") || "none"})`);
  // Every documented top-level key is answered.
  const documented = Object.keys(tool.discovery.output.example);
  ok(documented.every((k) => k in d), `the detail answers every documented key (${documented.filter((k) => !(k in d)).join(",") || "all"})`);
  const self = tool.handler({ seller: "agent402.tools" });
  ok(self.self === true && self.listed === false && documented.every((k) => k in self), "this host: a 200 that says it does not score itself, every documented key present");
  const unknown = tool.handler({ seller: "nobody.example" });
  ok(unknown.listed === false && /not in this server's index/.test(unknown.reason) && documented.every((k) => k in unknown), "an unindexed seller: a 200 that says the index holds nothing");
  const throws = (f) => { try { f(); return null; } catch (e) { return e; } };
  const e1 = throws(() => tool.handler({}));
  const e2 = throws(() => tool.handler({ seller: "a".repeat(600) }));
  ok(e1?.statusCode === 400 && /seller/.test(e1.message) && e2?.statusCode === 400, "a missing or oversized seller is a 400 that names the field");
  const loading = buildSellerReputationTool({ ...{ resolveKey: () => null, getEntry: () => null, getDetail: () => ({}), getRoutes: () => null, routeUrl: () => null, isSelf: () => false }, readiness: () => ({ ready: false, state: "warm-start", retryAfterSeconds: 7 }) });
  const e3 = throws(() => loading.handler({ seller: "x.example" }));
  ok(e3?.statusCode === 503 && e3.retryAfter === 7, "while the index loads: a 503 (never charged), never a claim that it holds nothing");
}

// ---------------------------------------------------------------- B. paid-mode boot
{
  const fac = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  let srv = null;
  try {
    srv = await bootServer({ stores: "reputation-paid", env: {
      FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: `http://127.0.0.1:${fac.address().port}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", REDIS_URL: "", STATE_DATABASE_URL: "",
    } });
    let paid = null;
    await waitUntil(async () => { paid = await fetch(`${srv.url}/api/seller-reputation?seller=seller.example`); return paid.status === 402; }, { stepMs: 500 });
    ok(paid?.status === 402 && !!paid.headers.get("payment-required"), `the detail route refuses an unpaid call: 402 with PAYMENT-REQUIRED (${paid?.status})`);
    const free = await fetch(`${srv.url}/api/reputation?seller=seller.example`);
    ok(free.status !== 402 && [200, 404, 503].includes(free.status), `/api/reputation stays free (${free.status}, never 402)`);
    // The owner route (src/seller-owner-proof.js) serves the detail only to a
    // proven owner: an unproven caller is never served it, and the paid route
    // still asks for payment.
    const owner = await fetch(`${srv.url}/api/reputation/owner?seller=seller.example`, { headers: { "X-Agent402-Owner-Proof": "x".repeat(40) } });
    ok([403, 404, 503].includes(owner.status) && /no-store/.test(owner.headers.get("cache-control") || ""), `the owner route serves nothing to an unproven caller (${owner.status})`);
    const again = await fetch(`${srv.url}/api/seller-reputation?seller=seller.example`, { headers: { "X-Agent402-Owner-Proof": "x".repeat(40) } });
    ok(again.status === 402, `a proof header on the paid route buys nothing: still 402 (${again.status})`);
  } catch (e) {
    ok(false, `paid-mode boot (${String(e?.message || e).slice(0, 300)})`);
  } finally {
    await srv?.stop();
    fac.close();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
