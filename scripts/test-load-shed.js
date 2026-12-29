// Admission control (src/load-shed.js + the gates in server.js) and the
// limiter's IPv6 /64 keying and key cap, offline and booted.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };

// --- unit
const { createComputeBudget, shouldShedFree } = await import("../src/load-shed.js");
{
  const saved = process.env.DISCOVERY_CPU_BUDGET_MS; delete process.env.DISCOVERY_CPU_BUDGET_MS;
  ok(createComputeBudget().budgetMs === 800, "the shared discovery budget defaults to 800 ms of search per rolling second");
  if (saved !== undefined) process.env.DISCOVERY_CPU_BUDGET_MS = saved;
}
const b = createComputeBudget({ budgetMs: 100, windowMs: 1000 });
b.record(60, 1000); ok(!b.over(1000), "under budget: not over");
b.record(50, 1100); ok(b.over(1100), "110 ms of compute inside the window is over a 100 ms budget");
ok(!b.over(2200), "the window rolls: a second later the budget is free again");
// The short wait at the shared budget (createBudgetGrace): a caller's own
// first search no longer refuses its next one. A fake clock; `sleep` advances it.
{
  const { createBudgetGrace } = await import("../src/load-shed.js");
  let t = 10_000;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const budget = createComputeBudget({ budgetMs: 800, windowMs: 1000 });
  const grace = createBudgetGrace({ budget, waitMs: 1500, maxWaiters: 2, stepMs: 50, reserveMs: 200, ...clock });
  ok(await grace.admit() === true && t === 10_000, "under budget: admitted at once, with no wait");
  // One caller's first search spent 900 ms: the budget reads over for the second that follows.
  budget.record(900, t);
  ok(budget.over(t), "precondition: one 900 ms search puts the 800 ms budget over");
  const started = t;
  ok(await grace.admit() === true, "the next search, sent at once, is held and then admitted (it was refused 503 before)");
  ok(t - started > 0 && t - started <= 1050, `it waited for the rolling window and no longer (${t - started} ms)`);
  ok(budget.spent(t) === 200, "a search admitted after a wait charges its reserve as it starts");
  ok(grace.status().admittedAfterWait === 1 && grace.status().waiting === 0, "the wait is counted and no waiter is left");
  // A budget that stays over (many callers) still refuses, after the wait.
  const busy = { over: () => true, record() {}, spent: () => 0 };
  const held = createBudgetGrace({ budget: busy, waitMs: 1500, maxWaiters: 2, stepMs: 50, ...clock });
  const t0 = t;
  ok(await held.admit() === false && t - t0 >= 1500 && t - t0 < 1600, "a budget still over after the wait refuses, as before");
  // At most maxWaiters are held: the next is refused at once.
  let release;
  const gate = new Promise((r) => { release = r; });
  const parked = createBudgetGrace({ budget: busy, waitMs: 1500, maxWaiters: 2, stepMs: 50, now: () => t, sleep: () => gate });
  const a1 = parked.admit(), a2 = parked.admit();
  await Promise.resolve();
  ok(parked.status().waiting === 2, "two searches are held");
  const t1 = t;
  ok(await parked.admit() === false && t === t1, "a third is refused at once: the held searches are bounded");
  t += 2000; release();
  ok(await a1 === false && await a2 === false && parked.status().waiting === 0, "the held ones end when their wait does");
  // Waiters are let through a few per window, never all together.
  const b2 = createComputeBudget({ budgetMs: 800, windowMs: 1000 });
  b2.record(900, t);
  const many = createBudgetGrace({ budget: b2, waitMs: 1500, maxWaiters: 16, stepMs: 50, reserveMs: 200, ...clock });
  const at = [];
  await Promise.all(Array.from({ length: 6 }, () => many.admit().then((okd) => { if (okd) at.push(t); })));
  at.sort((x, y) => x - y);
  ok(at.length === 4 && many.status().refused === 2 && b2.spent(t) <= 800, `six searches held together: four start as the window frees (their reserves fill it) and the others are refused, never all six at once (${at.length} started)`);
  const off = createBudgetGrace({ budget: busy, waitMs: 0, ...clock });
  const t2 = t;
  ok(await off.admit() === false && t === t2, "a wait of 0 refuses at once (the earlier behavior)");
  const src = serverSource();
  ok(/discoveryCpuBudget\.over\(\) && !\(await discoveryBudgetGrace\.admit\(\)\)/.test(src), "the search path waits at the shared budget before it sheds");
}
ok(shouldShedFree({ inFlight: 0, lagMs: 0 }) === null, "a healthy server sheds nothing");
ok(shouldShedFree({ inFlight: 0, lagMs: 5000, lateTicks: 4, now: Date.now() + 360_000 }) === "lag", "a saturated event loop sheds free traffic (after the boot warm-up)");
ok(shouldShedFree({ inFlight: 0, lagMs: 5000, lateTicks: 4 }) === null, "lag does not shed during the boot warm-up");
ok(shouldShedFree({ inFlight: 0, lagMs: 5000, lateTicks: 0, now: Date.now() + 360_000 }) === null, "one freeze that has ended (the next tick on time) sheds nothing: no 503s after a boot stall");
ok(shouldShedFree({ inFlight: 0, lagMs: 5000, lateTicks: 1, now: Date.now() + 360_000 }) === null, "the requests queued behind ONE stall are served, not shed (the stall tick itself is the only late one)");
ok(shouldShedFree({ inFlight: 0, lagMs: 5000, lateTicks: 2, now: Date.now() + 360_000 }) === null, "two late ticks are not saturation either");
ok(shouldShedFree({ inFlight: 10_000, lagMs: 0 }) === "inflight", "too many requests in flight sheds free traffic");
process.env.LOAD_SHED = "off"; ok(shouldShedFree({ inFlight: 10_000, lagMs: 5000, lateTicks: 4 }) === null, "LOAD_SHED=off disables it"); delete process.env.LOAD_SHED;

// --- shed counts by kind, and which of them degrade serving health
{
  const { noteShed, shedStatus, resetShedCounters, shedVerdict, FREE_SHED_COUNTERS } = await import("../src/load-shed.js");
  resetShedCounters();
  const kinds = ["lag", "inflight", "discovery-budget", "discovery-inflight", "discovery-deadline", "chain-seller-view", "some-new-kind"];
  for (const k of kinds) noteShed(k);
  const st = shedStatus();
  ok(st.shed === kinds.length && st.shedLag === 1 && st.shedInflight === 1 && st.discoveryBudget === 1 && st.discoveryInflight === 1 && st.discoveryDeadline === 1 && st.chainSellerView === 1 && st.shedOther === 1, `every shed kind has a counter, and an unlisted kind is counted as other (${JSON.stringify(st)})`);
  ok(st.free === 4 && st.serving === 3 && st.free + st.serving === st.shed, `the free / serving split sums to the total (free ${st.free}, serving ${st.serving})`);
  ok(FREE_SHED_COUNTERS.every((k) => k in st), "every free counter is reported");
  const at = Date.now();
  const verdict = (o) => shedVerdict(o, 200, at);
  const base = { since: at - 1000 };
  const freeOnly = verdict({ ...base, shed: 5000, discoveryBudget: 3000, chainSellerView: 2000 });
  ok(freeOnly.reasons.length === 0 && freeOnly.info.join() === "free-shedding", `free-work sheds alone are informational: they do not degrade (${JSON.stringify(freeOnly)})`);
  const lag = verdict({ ...base, shed: 500, shedLag: 500 });
  ok(lag.reasons.join() === "shedding" && lag.info.length === 0, "lag sheds past the threshold degrade");
  const inflight = verdict({ ...base, shed: 500, shedInflight: 500 });
  ok(inflight.reasons.join() === "shedding", "in-flight sheds past the threshold degrade");
  const unknown = verdict({ ...base, shed: 500, shedOther: 500 });
  ok(unknown.reasons.join() === "shedding", "a shed of a kind no counter names still degrades: nothing new is hidden");
  const legacy = verdict({ ...base, shed: 500 });
  ok(legacy.reasons.join() === "shedding", "a status with only a total (no kinds) reads as serving shedding, as before");
  const both = verdict({ ...base, shed: 1000, shedLag: 300, discoveryInflight: 700 });
  ok(both.reasons.join() === "shedding" && both.info.join() === "free-shedding", "both at once: degraded, with the free word as info");
  ok(verdict({ ...base, shed: 150, shedLag: 150 }).reasons.length === 0, "under the threshold: no word");
  ok(shedVerdict({ shed: 5000, shedLag: 5000, since: at - 3_700_000 }, 200, at).reasons.length === 0, "counts older than an hour are not read");
  resetShedCounters();
  ok(shedStatus().shed === 0 && shedStatus().chainSellerView === 0 && shedStatus().shedOther === 0, "the hourly reset clears every counter");
  const src = serverSource();
  const fn = src.slice(src.indexOf("function servingHealth()"), src.indexOf("setInterval(() => { try { resetShedCounters(); }"));
  ok(/shedVerdict\(shed, SERVING\.shed1h\)/.test(fn) && /pushAll\(reasons, shedWords\.reasons\)/.test(fn) && /info: shedWords\.info/.test(fn) && !/reasons\.push\("shedding"\)/.test(fn), "serving health takes its shedding words from shedVerdict: degrading words in reasons, the rest in info");
  ok(/status: reasons\.length \? "degraded" : "ok"/.test(fn), "status still degrades on any reason");
}

process.env.RATE_LIMIT_MAX_KEYS = "3";
const { createLimiter, limiterKey } = await import("../src/rate-limit.js?cap");
ok(limiterKey("2001:db8:1:2:aaaa::1") === limiterKey("2001:db8:1:2:ffff::9") && limiterKey("2001:db8:1:3::1") !== limiterKey("2001:db8:1:2::1"), "IPv6 addresses fold to their /64 (and different /64s stay apart)");
ok(limiterKey("1.2.3.4") === "1.2.3.4" && limiterKey("::ffff:1.2.3.4") === "1.2.3.4", "an IPv4 address is unchanged and its mapped spelling is the same key");
const lim = createLimiter("t", { perMin: 1, perHour: 10 });
ok(!lim.check("2001:db8:1:2::a").limited && lim.check("2001:db8:1:2::b").limited, "rotating addresses inside one /64 shares one budget");
for (const k of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4", "5.5.5.5"]) lim.check(k);
ok(lim.size() <= 3, `the key table is capped (${lim.size()} keys at a cap of 3)`);
ok(limiterKey("2001:db8:1:2:aaaa::1|hash") === "2001:db8:1:2:aaaa::1|hash", "a composite key (ip|tool) is used as given, never folded into a different bucket");

// --- booted: every free request sheds when the in-flight ceiling is 1; the
// protected ones do not, and the discovery CPU budget refuses before computing.
// Our side of the AWS Marketplace setting, on a key made here.
const AWS_ENV = {
  AWS_MARKETPLACE_QUOTE_KEY: Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
  AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-shed-1", AWS_MARKETPLACE_PRODUCT_ID: "prod-shedtest12345", AWS_MARKETPLACE_SLUGS: "hash",
  AWS_MARKETPLACE_PAYMENT_JWKS_URL: "http://127.0.0.1:1",
};
let srv = null;
const bootOpts = {
  stores: "load-shed",
  timeoutMs: 60_000,
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", AGENT402_OPERATOR_TOKEN: "shed-test-operator-token-0123456789", SHED_INFLIGHT: "1" },
};
let base = "";
const from = (ip, extra = {}) => ({ headers: { "x-forwarded-for": ip, ...extra } });
try {
  srv = await bootServer(bootOpts);
  base = srv.url;
  ok(true, "server booted (/health is never shed)");
  const ready = await fetch(`${base}/health/ready`, from("203.0.113.5"));
  const readyQ = await fetch(`${base}/health?ready=1`, from("203.0.113.5"));
  ok(ready.status === 200 && readyQ.status === 200, `the readiness check (/health/ready, /health?ready=1) is never shed (${ready.status}, ${readyQ.status})`);
  const free = await fetch(`${base}/api/find?q=hash`, from("203.0.113.5"));
  ok(free.status === 503 && free.headers.get("retry-after") === "2" && /paid calls keep flowing/.test((await free.json()).error), `a free request past the ceiling is shed with 503 + Retry-After (${free.status})`);
  // A browser's page load is shed with the site's error page, not a JSON file:
  // the same 503, Retry-After and no-store, the sentence word for word and a
  // way to try again. Every other request keeps the JSON body byte for byte.
  const { SHED_ERROR } = await import("../src/load-shed.js");
  const shedJson = JSON.stringify({ error: SHED_ERROR, retryAfterSeconds: 2 });
  // fetch writes its own Sec-Fetch-Mode (cors), so a browser's navigation is sent with node:http.
  const { request: httpRequest } = await import("node:http");
  const raw = (method, path, headers) => new Promise((resolve, reject) => {
    const u = new URL(`${base}${path}`);
    const rq = httpRequest({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { "x-forwarded-for": "203.0.113.5", ...headers } }, (rs) => {
      const chunks = []; rs.on("data", (c) => chunks.push(c)); rs.on("end", () => resolve({ status: rs.statusCode, headers: { get: (k) => rs.headers[k.toLowerCase()] ?? null }, body: Buffer.concat(chunks).toString("utf8") }));
    });
    rq.on("error", reject); rq.end();
  });
  const navHeaders = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "*/*" };
  const nav = await raw("GET", "/revenue", navHeaders);
  const navText = nav.body;
  ok(nav.status === 503 && /^text\/html/.test(nav.headers.get("content-type") || "") && nav.headers.get("retry-after") === "2" && nav.headers.get("cache-control") === "no-store" && navText.includes(SHED_ERROR) && /<a [^>]*href=""[^>]*>Try again<\/a>/.test(navText) && /^<!DOCTYPE html>/i.test(navText),
    `a navigation (Sec-Fetch-Mode navigate, Sec-Fetch-Dest document) is shed with an HTML page: 503, Retry-After, no-store, the sentence and a Try again link (${nav.status} ${nav.headers.get("content-type")})`);
  const csp = nav.headers.get("content-security-policy") || "";
  ok(/style-src 'self'/.test(csp) && !/unsafe-inline/.test(csp), `the shed page carries the site's strict CSP (${csp.slice(0, 60)})`);
  const browserAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const acc = await fetch(`${base}/revenue`, from("203.0.113.5", { accept: browserAccept }));
  ok(acc.status === 503 && /^text\/html/.test(acc.headers.get("content-type") || "") && (await acc.text()).includes(SHED_ERROR), `an Accept that ranks text/html first gets the HTML page too (${acc.status})`);
  const head = await raw("HEAD", "/revenue", navHeaders);
  ok(head.status === 503 && /^text\/html/.test(head.headers.get("content-type") || "") && head.headers.get("retry-after") === "2" && head.headers.get("cache-control") === "no-store" && head.body === "", `HEAD of a navigation is the same 503 with no body (${head.status})`);
  const notDoc = await raw("GET", "/revenue", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe", accept: "application/json" });
  ok(notDoc.status === 503 && /^application\/json/.test(notDoc.headers.get("content-type") || "") && notDoc.body === shedJson, `a navigation into a frame that asks for JSON keeps the JSON shed body (${notDoc.status})`);
  for (const [label, headers] of [["Accept: application/json", { accept: "application/json" }], ["Accept: */*", { accept: "*/*" }], ["no Accept and fetch's own cors mode (the sweeps)", {}], ["a browser Accept on a POST", { accept: browserAccept }]]) {
    const r = await fetch(`${base}/revenue`, { ...(label.includes("POST") ? { method: "POST" } : {}), ...from("203.0.113.5", headers) });
    const text = await r.text();
    ok(r.status === 503 && /^application\/json/.test(r.headers.get("content-type") || "") && text === shedJson && r.headers.get("retry-after") === "2" && r.headers.get("cache-control") === "no-store", `${label} keeps the JSON shed body byte for byte (${r.status} ${text.slice(0, 40)})`);
  }
  // A payment header counts only when it decodes to a payload naming an offered network.
  const PAID_HEADER = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} })).toString("base64");
  const paid = await fetch(`${base}/api/hash`, { method: "POST", ...from("203.0.113.5", { "content-type": "application/json", "payment-signature": PAID_HEADER }), body: JSON.stringify({ text: "a" }) });
  ok(paid.status !== 503, `a priced route carrying a payment credential is not shed (${paid.status})`);
  const alias = await fetch(`${base}/api/hash`, { ...from("203.0.113.5", { "payment-signature": PAID_HEADER }) });
  ok(alias.status !== 503, `...through the method alias too (GET on a POST tool: ${alias.status})`);
  const gw = await fetch(`${base}/v1/metered/v1/messages`, { method: "POST", ...from("203.0.113.5", { "content-type": "application/json", authorization: "Bearer a402_" + "k".repeat(24) }), body: "{}" });
  // Without the private cost table the metered tier itself answers 503
  // (src/upstream-costs.js); that is a refusal by the route, not a shed.
  const gwBody = gw.status === 503 ? await gw.text() : "";
  ok(gw.status !== 503 || /metered tier is temporarily unavailable/.test(gwBody), `a payment-bearing /v1 gateway call (SDK path alias) is not shed (${gw.status})`);
  const forgedFree = await fetch(`${base}/api/find?q=hash`, from("203.0.113.5", { "payment-signature": PAID_HEADER }));
  ok(forgedFree.status === 503 && /server is busy/.test(await forgedFree.text()), "a payment header on a FREE route buys nothing: still shed (the shed body, the control for the alias check below)");
  const chainAlias = await fetch(`${base}/api/chain/eth_blocknumber`, from("203.0.113.5"));
  // The tool itself may answer 503 (its RPC unreachable from here); a shed is
  // the gate's own answer, named by its body.
  const chainBody = chainAlias.status === 503 ? await chainAlias.text() : "";
  ok(chainAlias.status !== 503 || !/server is busy/.test(chainBody), `an /api/chain/<verb> alias of a priced tool is not shed (${chainAlias.status})`);
  const mcp = await fetch(`${base}/mcp`, { method: "POST", ...from("203.0.113.5", { "content-type": "application/json", accept: "application/json, text/event-stream" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  ok(mcp.status !== 503, `/mcp (which carries paid tool calls in its body) is not shed (${mcp.status})`);
  await fetch(`${base}/r/cs_live_supersecretsessionid`, from("203.0.113.5"));
  const perfKeys = await (await fetch(`${base}/__operator/perf.json?min=1&top=200`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }))).json();
  ok(!JSON.stringify(perfKeys).includes("supersecretsessionid"), "a report link's id (its credential) never reaches a timing key");
  await fetch(`${base}/tools/some-tool-slug`, from("203.0.113.5"));
  const keys2 = (await (await fetch(`${base}/__operator/perf.json?min=1&top=200`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }))).json()).routes.map((r) => r.route);
  ok(keys2.includes("GET /tools/*") && !keys2.some((k) => k.includes("some-tool-slug")), "a page outside /api and /v1 collapses to its first segment");
  await fetch(`${base}/www.caller-chosen.example`, from("203.0.113.5"));
  await fetch(`${base}/api/0xAbCdEf0123456789abcdef0123456789abcdef01`, from("203.0.113.5"));
  const keys3 = (await (await fetch(`${base}/__operator/perf.json?min=1&top=200`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }))).json()).routes.map((r) => r.route);
  ok(keys3.includes("GET /(other)") && keys3.includes("GET /api/(other)") && !keys3.some((k) => /caller-chosen|0xAbCd/i.test(k)), `a path no route serves never reaches a timing key, a stall line or the public issue text (${keys3.filter((k) => k.includes("other")).join(", ")})`);
  const unpaidPriced = await fetch(`${base}/api/hash`, { method: "POST", ...from("203.0.113.5", { "content-type": "application/json" }), body: JSON.stringify({ text: "a" }) });
  ok(unpaidPriced.status !== 503, `an UNPAID call to a priced route is not shed either: the 402 is the first step of a purchase (${unpaidPriced.status})`);
  const op = await fetch(`${base}/__operator/perf.json`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }));
  const perf = await op.json();
  ok(op.status === 200 && perf.shed.shed >= 2, `operator reads are never shed, and the shed count is visible (${JSON.stringify(perf.shed)})`);
  const sh = await (await fetch(`${base}/__operator/serving-health.json`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }))).json();
  ok(["ok", "degraded"].includes(sh.status) && typeof sh.responses1h.total === "number" && sh.responses1h.s5xx === (gw.status === 503 ? 1 : 0) + (chainAlias.status >= 500 ? 1 : 0) && sh.responses1h.paid >= 1, `serving health counts responses; shed 503s are not counted as 5xx (a metered refusal without the cost table is, as is the chain tool's own 5xx when its RPC cannot be reached); paid calls are counted (${JSON.stringify(sh.responses1h)})`);
  ok(Array.isArray(sh.reasons) && sh.thresholds && sh.loop && "stalls1h" in sh.loop, "the verdict carries its reasons, thresholds and loop counts");
  ok(Array.isArray(sh.info) && !sh.reasons.includes("free-shedding") && typeof sh.shed.free === "number" && typeof sh.shed.serving === "number", `informational words are apart from the reasons, and the shed counts carry the split (${JSON.stringify({ reasons: sh.reasons, info: sh.info, free: sh.shed.free, serving: sh.shed.serving })})`);
  ok(sh.thresholds.stallMs === 5000 && Array.isArray(sh.recentStalls) && sh.stallCulprits && Array.isArray(sh.stallCulprits.routes) && Array.isArray(sh.stallCulprits.jobs), `serving health carries the single-stall threshold, the stall ring and the culprit names (${JSON.stringify({ stallMs: sh.thresholds.stallMs, culprits: sh.stallCulprits })})`);
  ok(Array.isArray(perf.recentStalls) && Array.isArray(perf.activeJobs), "perf.json carries the stall ring and the running jobs");
  const unauth = await fetch(`${base}/__operator/serving-health.json`, from("203.0.113.5"));
  ok(unauth.status === 404, "serving health is operator-only");
  // The gate counts the searches it turned away with the discovery rules'
  // own refusals, under "load-gate": the two /api/find sheds above plus one
  // /api/route here, and none of the other shed paths (/r/*, /tools/*).
  const shedRoute = await fetch(`${base}/api/route?q=hash`, from("203.0.113.5"));
  const refusals = await (await fetch(`${base}/__operator/discovery-refusals.json`, from("203.0.113.5", { authorization: "Bearer shed-test-operator-token-0123456789" }))).json();
  const day = (refusals.days || []).find((d) => d.day === new Date().toISOString().slice(0, 10));
  ok(shedRoute.status === 503 && day?.byRule?.["load-gate"] === 3 && day.refused === 3 && day.byRouteAndRule?.find?.["load-gate"] === 2 && day.byRouteAndRule?.route?.["load-gate"] === 1, `a search the load gate sheds is counted under the load-gate rule in the discovery-refusals view, and no other shed path is (${JSON.stringify({ byRule: day?.byRule, byRoute: day?.byRoute })})`);
} finally { srv?.child.kill("SIGKILL"); }

// The AWS gate is built only on a server that takes payment, so this one is
// booted with a stub facilitator and sheds all the same.
{
  const kinds = { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} };
  const fac = createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(kinds)); });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  let srv3 = null;
  try {
    srv3 = await bootServer({ stores: "load-shed-aws", timeoutMs: 80_000, env: {
      FREE_MODE: "", TARGET_URL: "", TRUST_PROXY_HOPS: "1", SHED_INFLIGHT: "1", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: `http://127.0.0.1:${fac.address().port}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", REDIS_URL: "",
      X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", STATS_ALLOW_EPHEMERAL: "true", ...AWS_ENV } });
    const b3 = srv3.url;
    const shed = await fetch(`${b3}/api/find?q=hash`, from("203.0.113.5"));
    ok(shed.status === 503, `control: this server is shedding free requests (${shed.status})`);
    // The two documents an AWS buyer's client reads (issue 2233): never shed, by either verb, with a query or without.
    for (const [path, reads] of [["/aws/.well-known/jwks.json", (j) => j.keys?.[0]?.kid === "quote-shed-1"], ["/aws/openapi.json", (j) => Boolean(j.openapi) && JSON.stringify(j.paths).includes("hash")]]) {
      const r = await fetch(`${b3}${path}`, from("203.0.113.5")), body = r.status === 200 ? await r.json() : {};
      const again = await fetch(`${b3}${path}?a=1`, from("203.0.113.5")), h = await fetch(`${b3}${path}`, { method: "HEAD", ...from("203.0.113.5") });
      ok(r.status === 200 && reads(body) && /^application\/json/.test(r.headers.get("content-type") || "") && again.status === 200 && JSON.stringify(await again.json()) === JSON.stringify(body) && h.status === 200, `${path} is answered while everything free is shed (${r.status}, ${again.status}, HEAD ${h.status})`);
    }
  } finally { srv3?.child.kill("SIGKILL"); fac.close(); }
}

let srv2 = null;
const bootOpts2 = {
  stores: "load-shed-2",
  timeoutMs: 60_000,
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", DISCOVERY_CPU_BUDGET_MS: "1" },
};
try {
  srv2 = await bootServer(bootOpts2);
  const base2 = srv2.url;
  const search = (i) => fetch(`${base2}/api/route?q=${encodeURIComponent(`json csv convert ${i}`)}`, from(`198.51.100.${i}`));
  // One search puts the 1 ms budget over. The next, sent at once by another
  // address, is held until the window frees and served (it was refused before).
  const one = (await search(0)).status;
  const heldStarted = Date.now();
  const two = await search(1);
  ok(one === 200 && two.status === 200 && Date.now() - heldStarted < 1500, `a search sent while the shared budget is over is held briefly and served (${one},${two.status} after ${Date.now() - heldStarted} ms)`);
  // A burst past the budget is still refused: the first held search takes the
  // freed window (its reserve fills this 1 ms budget) and the others end their wait refused.
  const statuses = (await Promise.all([2, 3, 4, 5, 6].map((i) => search(i)))).map((r) => r.status);
  ok(statuses.includes(503) && statuses.includes(200), `past the global CPU budget, a burst of uncached searches from DIFFERENT addresses is refused (${statuses.join(",")})`);
  {
    const refusedOne = await Promise.all([7, 8, 9].map((i) => search(i)));
    const shedBody = await refusedOne.find((r) => r.status === 503)?.json();
    ok(shedBody?.reason === "discovery-budget" && shedBody.retryAfterSeconds === 2, "the refusal names the shared budget as its reason");
  }
  // With the crawler off the index never reads ready, and answers computed then
  // are deliberately not cached, so the ordering is pinned from source instead.
  const src = serverSource();
  const body = src.slice(src.indexOf("async function serveCachedDiscovery("), src.indexOf('app.get("/api/find"'));
  // The lookup is cacheGet or cacheGetAnswer (src/cache.js); it must be found.
  const lookup = body.search(/cacheGet(?:Answer)?\(cacheKey\b/);
  ok(lookup > 0 && lookup < body.indexOf("discoveryCpuBudget.over()") && body.indexOf("discoveryCpuBudget.over()") < body.indexOf("computeFn("), "the CPU budget is checked after the cache lookup and before the compute, so a cache hit is never refused");
  // The in-flight ceiling: sliced router queries can overlap, and a burst
  // passes the CPU budget before any of it is charged, so a count of computes
  // in progress bounds them. Checked after the cache, before the compute; the
  // slot is released in a finally so a throwing compute cannot leak it, and the
  // count admission reads is the gauge's live count, so a slot a deadline missed
  // stops refusing anyone once it is that old (scripts/test-discovery-deadline.js
  // pins the deadline itself).
  const inflightCheck = body.indexOf("discoveryInFlight.live() >= DISCOVERY_MAX_INFLIGHT");
  ok(lookup > 0 && inflightCheck > lookup && inflightCheck < body.indexOf("computeFn("), "the in-flight ceiling is checked after the cache lookup and before the compute");
  ok(/const releaseSlot = discoveryInFlight\.enter\(\{ slug: analyticsSlug \}\);\s*let result, syncMs, pastDeadline = false[^;]*;\s*try \{[\s\S]*?\} finally \{\s*releaseSlot\(\);/.test(body), "...and the in-flight slot is released in a finally");
  ok(/const meter = \(ms\) => \{[^}]*discoveryCpuBudget\.record\(ms\)/.test(body), "each router slice is charged to the CPU budget as it runs");
} finally { srv2?.child.kill("SIGKILL"); }

// --- the heartbeat leg that reads this endpoint ------------------------------
// The issue it opens is public. The operator response carries counts (responses,
// 5xx, paid calls, shed), and those belong in the run log and the operator view,
// not in an issue body: the body carries the reason words only.
{
  const { readFileSync } = await import("node:fs");
  const yml = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
  const at = yml.indexOf("- name: Serving health check");
  ok(at > 0, "heartbeat.yml has the serving health step");
  const step = yml.slice(at, yml.indexOf("\n      - name:", at + 10));
  const bodies = [...step.matchAll(/--(?:body|comment) "([^"]*)"/g)].map((m) => m[1]);
  // The issue is filed by the shared opener (scripts/check-issue.js), whose
  // text is the fixed opening sentence: the step hands it the title only.
  const opens = [...step.matchAll(/node scripts\/check-issue\.js([^\n]*)/g)].map((m) => m[1]);
  ok(opens.length >= 1 && opens.every((a) => /^ --title "\$TITLE"(?: --trust-owner)?(?: |$)/.test(a) && !/--body|\$\{?(SUMMARY|REASONS|CULPRIT)/.test(a)), "the step files its issue through the shared opener with the title alone");
  ok(bodies.length >= 2, `the step writes ${bodies.length} issue bodies of its own (comment, close)`);
  ok(bodies.every((b) => !/\$\{?SUMMARY/.test(b)), "no issue body quotes the figures line");
  ok(bodies.every((b) => !/\$\{?REASONS/.test(b)), "no issue body carries the reason words");
  ok(/echo "serving health: \$STATUS \(\$SUMMARY\)"/.test(step), "the figures still reach the run log");
  ok(/REASONS=.*\.reasons/.test(step) && !/REASONS=.*responses1h/.test(step), "the reasons variable reads the reason words and nothing counted");
  ok(!/REASONS=.*\.info/.test(step) && /STATUS=\$\(echo "\$J" \| jq -r '\.status/.test(step) && /if \[ "\$STATUS" = "degraded" \]/.test(step), "the alarm pages on .status alone; informational words never open an issue");
  ok(/info=\\\(\(\.info \/\/ \[\]\)\|join\(","\)\)/.test(step), "the informational words reach the run log");
  // A long stall's alarm names what it was running: route keys and job names
  // from .stallCulprits, never a figure, so the issue says where to look.
  ok(/CULPRITS=\$\(echo "\$J" \| jq -r '.*\.stallCulprits\.routes.*\.stallCulprits\.jobs/.test(step) && !/CULPRITS=.*(responses1h|recentStalls|\.ms\b|Ms\b)/.test(step), "the culprit variable reads the route and job names and nothing counted");
  ok(bodies.every((b) => !/CULPRIT/.test(b)) && /echo "stall culprits: /.test(step), "no issue body names the culprits; they reach the run log");
  ok(/CULPRIT_NOTE=" Running during the long stalls: \$CULPRITS\."/.test(step), "the culprit note is a sentence of names");
}

console.log(`test-load-shed: ${n} passed`);
