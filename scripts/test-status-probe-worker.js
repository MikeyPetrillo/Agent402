#!/usr/bin/env node
// Offline test for workers/status-probe — the Cloudflare cron observer.
//
// This Worker decides what /status reports about production, so the failure
// that matters is not "it crashed", it is "it recorded a broken component as
// operational". Every check below drives the real probe() against a stubbed
// fetch and asserts the mapping, including the cases where production answers
// but answers WRONG (a 200 where a 402 is required, a collapsed catalog, a
// rail silently missing from the offer) — the quiet regressions a plain
// reachability check would wave through.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { probe, observe, run, solvePow, checkPaidCall, probeTarget, DEFAULT_PROD, PAID_CALL_MAX_DIFFICULTY, SOLVE_CAP_FACTOR } from "../workers/status-probe/src/index.js";
import { createServer } from "node:http";
import { OPEN_BODY } from "./lib/monitor-issue-text.js";
import { isHost } from "./lib/url-host.js";
const OPENER_CALL = 'node scripts/check-issue.js --title "$TITLE"';

const PROD = "https://prod.test";
const NATIVE_FETCH = globalThis.fetch;
let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const offer = (nets) => btoa(JSON.stringify({ accepts: nets.map((n) => ({ network: n })) }));

// The paid-call legs, modelled on the server: a probe challenge at 4 bits, and
// a /api/hash that CHECKS the submitted nonce really meets the difficulty (so a
// green run proves the Worker's solver, not just its plumbing) and answers the
// sha256 of the text it was sent, through the PoW gate.
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
let issued = new Map(); // challenge -> difficulty
const challengeAt = (difficulty) => () => {
  const c = randomBytes(16).toString("hex");
  issued.set(c, difficulty);
  return Response.json({ algorithm: "sha256", challenge: c, difficulty, slug: "hash", token: `${c}.1.${difficulty}.hash.probe.sig`, ttlSeconds: 120 });
};
const healthyHash = (_u, init) => {
  const sol = init?.headers?.["X-Pow-Solution"] || "";
  const nonce = sol.slice(sol.lastIndexOf(":") + 1);
  const c = sol.split(".")[0];
  const d = issued.get(c);
  if (d === undefined || lz(createHash("sha256").update(`${c}:${nonce}`).digest()) < d) {
    return new Response("{}", { status: 402, headers: { "x-pow-error": "insufficient work" } });
  }
  const text = JSON.parse(init.body).text;
  return new Response(JSON.stringify({ algo: "sha256", hex: createHash("sha256").update(text).digest("hex") }), { status: 200, headers: { "x-pow-accepted": "true" } });
};

/** Install a fetch stub. `over` overrides any leg of a healthy production. */
let seen = [];
function stub(over = {}) {
  issued = new Map();
  seen = [];
  const healthy = {
    health: () => new Response("ok", { status: 200 }),
    pricing: () => Response.json({ endpoints: new Array(516).fill({}) }),
    mcp: () => new Response(JSON.stringify({ result: { serverInfo: { name: "agent402" } } }), { status: 200 }),
    extract: () => new Response("", { status: 402, headers: { "payment-required": offer(["eip155:8453", "solana:mainnet"]) } }),
    record: () => new Response("{}", { status: 200 }),
    challenge: challengeAt(4),
    hash: healthyHash,
  };
  const legs = { ...healthy, ...over };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    seen.push({ u, init });
    if (u.endsWith("/health")) return legs.health(u, init);
    if (u.endsWith("/api/pricing")) return legs.pricing(u, init);
    if (u.endsWith("/mcp")) return legs.mcp(u, init);
    if (u.endsWith("/api/extract")) return legs.extract(u, init);
    if (u.endsWith("/api/status/probe")) return legs.record(u, init);
    if (u.includes("/api/pow/challenge?")) return legs.challenge(u, init);
    if (u.endsWith("/api/hash")) return legs.hash(u, init);
    throw new Error("unexpected url " + u);
  };
}
const TOKEN = "status-probe-only-token-bbbbbbbbbbbb";

console.log("status-probe worker — observation mapping");

{
  stub();
  const { components, fails } = await probe(PROD);
  check("healthy production: all five components operational", () => {
    for (const k of ["api", "catalog", "mcp", "paywall", "rails"]) {
      assert.equal(components[k]?.ok, true, `${k} should be ok`);
    }
    assert.equal(fails.length, 0);
  });
  check("with the paid-call check off, paid-call is never claimed", () => {
    assert.equal(components["paid-call"], undefined,
      "no check ran; claiming the component would be a fabricated observation");
    assert.ok(!seen.some((x) => x.u.includes("/api/pow/")), "and nothing was asked of the PoW route");
  });
}

{
  // The dangerous one: production answers 200 instead of 402. A reachability
  // check calls that healthy; it is actually paid tools being given away.
  stub({ extract: () => new Response("{}", { status: 200 }) });
  const { components } = await probe(PROD);
  check("paywall serving 200 instead of 402 is an outage, not a success", () => {
    assert.equal(components.paywall.ok, false);
    assert.match(components.paywall.detail, /200/);
  });
  check("an unreadable offer marks rails down rather than guessing", () => {
    assert.equal(components.rails.ok, false);
  });
}

{
  stub({ extract: () => new Response("", { status: 402, headers: { "payment-required": offer(["solana:mainnet"]) } }) });
  const { components } = await probe(PROD);
  check("Base dropping out of the offer is caught even though the 402 is correct", () => {
    assert.equal(components.paywall.ok, true, "the paywall itself is fine");
    assert.equal(components.rails.ok, false, "but the rail is gone");
  });
}

// The unpaid-quote budget's 429 (src/unpaid-quote-budget.js): this Worker
// reads from Cloudflare's shared addresses, so a refusal by that budget says
// nothing about the paywall. One re-read after Retry-After (capped); two
// budget refusals leave paywall and rails unobserved, never failed. Any other
// non-402, a plain 429 included, still fails.
{
  const budget429 = () => new Response(JSON.stringify({ ok: false, error: "rate-limited", reason: "unpaid-quote-budget", retryAfterSeconds: 1800 }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1800" } });
  const healthy402 = () => new Response("", { status: 402, headers: { "payment-required": offer(["eip155:8453"]) } });
  const { PAYWALL_BUDGET_WAIT_MAX_MS } = await import("../workers/status-probe/src/index.js");

  let n = 0;
  stub({ extract: () => (++n === 1 ? budget429() : healthy402()) });
  const waits = [];
  const once = await probe(PROD, { sleep: async (ms) => { waits.push(ms); } });
  check("a budget 429 then a 402: re-read once after a capped Retry-After, paywall and rails ok", () => {
    assert.equal(n, 2, "exactly one re-read");
    assert.deepEqual(waits, [PAYWALL_BUDGET_WAIT_MAX_MS], "the hour-long Retry-After is capped");
    assert.ok(PAYWALL_BUDGET_WAIT_MAX_MS <= 10_000, "the wait stays well inside a run");
    assert.equal(once.components.paywall.ok, true);
    assert.equal(once.components.rails.ok, true);
    assert.equal(once.fails.length, 0);
    assert.equal(once.paywall.observed, true);
  });

  n = 0;
  stub({ extract: () => { n++; return budget429(); } });
  const twice = await probe(PROD, { sleep: async () => {} });
  check("a budget 429 twice: paywall and rails unobserved, no failure", () => {
    assert.equal(n, 2, "one re-read, no more");
    assert.equal(twice.components.paywall, undefined, "an unobserved paywall is not recorded");
    assert.equal(twice.components.rails, undefined, "nor are the rails");
    assert.equal(twice.fails.length, 0, `no fail: ${twice.fails.join(" ")}`);
    assert.equal(twice.paywall.observed, false);
  });
  stub({ extract: budget429 });
  let recordedBody = null;
  const recordLeg = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith("/api/status/probe")) { recordedBody = JSON.parse(init.body); return new Response("{}", { status: 200 }); }
    return recordLeg(url, init);
  };
  const out = await run({ PROD, STATUS_PROBE_TOKEN: TOKEN }, { sleep: async () => {} });
  check("a budget 429 twice through run(): recorded without paywall or rails, no retry pass, no page", () => {
    assert.equal(out.fails.length, 0);
    assert.ok(recordedBody && !("paywall" in recordedBody.components) && !("rails" in recordedBody.components), JSON.stringify(recordedBody?.components));
    assert.equal(recordedBody.components.api.ok, true, "the rest is still recorded");
    assert.notEqual(out.outage?.action, "opened");
    assert.deepEqual(out.alarms?.opened || [], []);
  });

  for (const [label, leg] of [
    ["a plain 429", () => Response.json({ ok: false, error: "rate-limited" }, { status: 429, headers: { "retry-after": "5" } })],
    ["a 429 naming another reason", () => Response.json({ ok: false, error: "rate-limited", reason: "something-else" }, { status: 429 })],
    ["a 500", () => new Response("boom", { status: 500 })],
  ]) {
    n = 0;
    stub({ extract: () => { n++; return leg(); } });
    const r = await probe(PROD, { sleep: async () => {} });
    check(`${label} still fails the paywall as before, with no re-read`, () => {
      assert.equal(n, 1);
      assert.equal(r.components.paywall.ok, false);
      assert.equal(r.components.rails.ok, false);
      assert.ok(r.fails.some((f) => f.startsWith("paywall(")));
    });
  }
}

{
  stub({ pricing: () => Response.json({ endpoints: new Array(12).fill({}) }) });
  const { components } = await probe(PROD);
  check("a collapsed catalog is caught (12 routes is not a catalog)", () => {
    assert.equal(components.catalog.ok, false);
    assert.match(components.catalog.detail, /12/);
  });
  check("a collapsed catalog does not drag unrelated components down", () => {
    assert.equal(components.api.ok, true);
    assert.equal(components.mcp.ok, true);
  });
}

{
  stub({ mcp: () => new Response(JSON.stringify({ result: {} }), { status: 200 }) });
  const { components } = await probe(PROD);
  check("a 200 from /mcp without the server identity is still a failure", () => {
    assert.equal(components.mcp.ok, false);
  });
}

{
  stub({ health: () => { throw new Error("ECONNREFUSED"); } });
  const { components } = await probe(PROD);
  check("a thrown request records a failure, never a silent pass", () => {
    assert.equal(components.api.ok, false);
    assert.match(components.api.detail, /ECONNREFUSED/);
  });
  check("one dead endpoint does not abort the remaining checks", () => {
    assert.equal(components.catalog.ok, true, "catalog should still have been probed");
    assert.equal(components.paywall.ok, true, "paywall should still have been probed");
  });
}

{
  // Total outage: every leg throws. Nothing may come back ok.
  const dead = () => { throw new Error("down"); };
  stub({ health: dead, pricing: dead, mcp: dead, extract: dead });
  const { components } = await probe(PROD);
  check("total outage marks every observed component down", () => {
    for (const [k, v] of Object.entries(components)) assert.equal(v.ok, false, `${k} claimed ok during a total outage`);
    assert.ok(Object.keys(components).length >= 5);
  });
}

{
  // Deploy-blip retry (2026-07-29): a single failed attempt that recovers by
  // the retry is recorded CLEAN — one probe landing inside a deploy restart
  // must not amber the whole day's bar on /status.
  let calls = 0;
  const blip = () => { calls++; if (calls === 1) throw new Error("connection reset"); return new Response("ok", { status: 200 }); };
  stub({ health: blip });
  const result = await observe(PROD, { sleep: async () => {} });
  check("transient blip: retry succeeds and is recorded clean", () => {
    assert.equal(result.retried, true, "should have retried");
    assert.equal(result.fails.length, 0, `expected no recorded fails, got: ${result.fails.join(" ")}`);
    assert.equal(result.components.api.ok, true);
  });
}

{
  // A failure that SURVIVES the retry is a real outage and must be recorded —
  // the retry may never soften a sustained failure.
  const dead = () => { throw new Error("down"); };
  stub({ health: dead });
  const result = await observe(PROD, { sleep: async () => {} });
  check("sustained failure: recorded down even after the retry", () => {
    assert.equal(result.retried, true);
    assert.equal(result.components.api.ok, false, "a real outage must never be retried away");
    assert.ok(result.fails.some((f) => f.startsWith("api(")));
  });
}

{
  // Healthy path never pays the retry pause.
  stub();
  let slept = false;
  const result = await observe(PROD, { sleep: async () => { slept = true; } });
  check("healthy production: no retry, no pause", () => {
    assert.equal(result.retried, false);
    assert.equal(slept, false, "healthy path must not sleep");
  });
}


// --- paid-call ---------------------------------------------------------------
// The proof-of-work path, walked with the probe-only challenge. What matters is
// the same as everywhere else in this file (never record a broken path as
// operational) plus one thing specific to this check: it must never solve a
// challenge it cannot afford, because blowing the Worker's CPU limit kills the
// whole run and every other observation with it.
{
  stub();
  const { components, fails, paidCall } = await probe(PROD, { paidCallToken: TOKEN });
  check("healthy paid path: paid-call is observed operational", () => {
    assert.equal(components["paid-call"]?.ok, true, JSON.stringify(components["paid-call"]));
    assert.equal(paidCall.observed, true);
    assert.equal(fails.length, 0);
  });
  check("it asks for the challenge with the probe token and names itself", () => {
    const c = seen.find((x) => x.u.includes("/api/pow/challenge?slug=hash"));
    assert.ok(c, "no challenge request");
    assert.equal(c.init.headers["X-Operator-Token"], TOKEN);
    assert.match(c.init.headers["User-Agent"], /^agent402-status-probe\//);
  });
  check("the call carries a solution that really meets the difficulty (the stub checked it)", () => {
    const h = seen.find((x) => x.u.endsWith("/api/hash"));
    assert.ok(h && /\.probe\.sig:\d+$/.test(h.init.headers["X-Pow-Solution"]), JSON.stringify(h?.init?.headers));
  });
  check("the text it hashes is unique per call, so no cached answer can pass", () => {
    const h = seen.find((x) => x.u.endsWith("/api/hash"));
    assert.match(JSON.parse(h.init.body).text, /^status-probe [0-9a-f]{32}$/);
  });
}

{
  stub();
  const { components, paidCall } = await probe(PROD, { paidCallToken: "" });
  check("no STATUS_PROBE_TOKEN: skipped, never claimed, and no request made", () => {
    assert.equal(components["paid-call"], undefined);
    assert.equal(paidCall.observed, false);
    assert.match(paidCall.reason, /no STATUS_PROBE_TOKEN/);
    assert.ok(!seen.some((x) => x.u.includes("/api/pow/")));
  });
}

{
  // What an older server, or one without STATUS_PROBE_TOKEN, hands back: the
  // normal 16-bit challenge. Solving it would take hundreds of milliseconds of
  // CPU and kill the run. It must be refused before a single hash, and reported
  // as not observed - the paid path itself may be perfectly healthy.
  stub({ challenge: challengeAt(16) });
  let digests = 0;
  const real = crypto.subtle.digest.bind(crypto.subtle);
  Object.defineProperty(crypto.subtle, "digest", { value: (...a) => { digests++; return real(...a); }, configurable: true });
  const { components, fails, paidCall } = await probe(PROD, { paidCallToken: TOKEN });
  delete crypto.subtle.digest;
  check("a normal 16-bit challenge is REFUSED, not solved", () => {
    assert.equal(digests, 0, `hashed ${digests} times`);
    assert.ok(!seen.some((x) => x.u.endsWith("/api/hash")), "made the call anyway");
  });
  check("and it is reported as not observed, never as an outage", () => {
    assert.equal(components["paid-call"], undefined);
    assert.equal(fails.length, 0);
    assert.equal(paidCall.observed, false);
    assert.match(paidCall.reason, /16 bits/);
  });
}

{
  // The hard cap. A digest that never yields a zero bit forces the worst case.
  // (Past 4x the cap it gives in and returns an all-zero digest, so a solver
  // with no cap FAILS here quickly instead of spinning until the CI timeout.)
  stub();
  let digests = 0;
  const giveIn = SOLVE_CAP_FACTOR * 2 ** 4 * 4;
  Object.defineProperty(crypto.subtle, "digest", { value: async () => { digests++; return new Uint8Array(32).fill(digests > giveIn ? 0 : 0xff).buffer; }, configurable: true });
  const r = await checkPaidCall(PROD, TOKEN);
  delete crypto.subtle.digest;
  const cap = SOLVE_CAP_FACTOR * 2 ** 4;
  check(`an unlucky solve stops at the cap (${cap} hashes) and is not observed`, () => {
    assert.equal(digests, cap);
    assert.match(r.skip || "", /no nonce within/);
    assert.ok(!seen.some((x) => x.u.endsWith("/api/hash")));
  });
}

// Each broken shape of the path is a FAILURE, with a detail that says which.
const failCases = [
  ["challenge route erroring", { challenge: () => new Response("{}", { status: 500 }) }, /challenge 500/],
  ["challenge route unreachable", { challenge: () => { throw new Error("ECONNRESET"); } }, /challenge ECONNRESET/],
  ["challenge unreadable", { challenge: () => Response.json({ nope: true }) }, /challenge unreadable/],
  ["challenge for the wrong slug", { challenge: () => Response.json({ challenge: "ab", token: "t", difficulty: 4, slug: "uuid" }) }, /challenge unreadable/],
  ["solution refused", { hash: () => new Response("{}", { status: 402, headers: { "x-pow-error": "challenge already used" } }) }, /call 402 \(challenge already used\)/],
  ["a 200 that did not come through the PoW gate", { hash: (u, init) => { const r = healthyHash(u, init); return new Response(r.body, { status: r.status }); } }, /without X-Pow-Accepted/],
  ["a wrong payload", { hash: () => new Response(JSON.stringify({ hex: "00" }), { status: 200, headers: { "x-pow-accepted": "true" } }) }, /payload is not the hash/],
  ["the call throwing", { hash: () => { throw new Error("socket hang up"); } }, /call socket hang up/],
];
for (const [name, over, detail] of failCases) {
  stub(over);
  const { components, fails } = await probe(PROD, { paidCallToken: TOKEN });
  check(`paid-call: ${name} is recorded down`, () => {
    assert.equal(components["paid-call"]?.ok, false, JSON.stringify(components["paid-call"]));
    assert.match(components["paid-call"].detail, detail);
    assert.ok(fails.some((f) => f.startsWith("paid-call(")));
    assert.equal(components.api.ok, true, "and nothing else is dragged down");
  });
}

{
  // A Worker holding only the ROOT operator token does not use it at all: the
  // probe token is STATUS_PROBE_TOKEN or nothing, so nothing is sent anywhere.
  stub();
  const out = await run({ PROD, OPERATOR_TOKEN: "operator-root-token-aaaaaaaaaaaaaaaa" }, { sleep: async () => {} });
  check("with only OPERATOR_TOKEN, the Worker refuses to probe and the root token never leaves", () => {
    assert.equal(out.ok, false);
    assert.equal(out.error, "no probe token");
    const leaked = seen.filter((x) => JSON.stringify(x.init?.headers || {}).includes("operator-root-token"));
    assert.deepEqual(leaked.map((x) => x.u), []);
  });
}

{
  // The single-retry rule covers paid-call like every other check.
  let n = 0;
  stub({ challenge: (u, i) => (++n === 1 ? new Response("{}", { status: 502 }) : challengeAt(4)(u, i)) });
  const r = await observe(PROD, { sleep: async () => {}, paidCallToken: TOKEN });
  check("paid-call blip: the retry succeeds and it is recorded clean", () => {
    assert.equal(r.retried, true);
    assert.equal(r.components["paid-call"].ok, true);
    assert.equal(r.fails.length, 0);
  });
  stub({ hash: () => new Response("{}", { status: 500 }) });
  const r2 = await observe(PROD, { sleep: async () => {}, paidCallToken: TOKEN });
  check("paid-call sustained failure: recorded down after the retry", () => {
    assert.equal(r2.retried, true);
    assert.equal(r2.components["paid-call"].ok, false);
  });
}

{
  // The budget, as arithmetic, so raising either knob fails HERE with the
  // reason instead of in production as a killed run. Measured 2026-09-28:
  // about 10 us of CPU per crypto.subtle.digest in Node 22 (the SLOWER of Node
  // and workerd), against a 10 ms per-invocation CPU limit, with at least 3x
  // headroom required for the solve.
  const NODE_US_PER_HASH = 10;
  const worstHashes = SOLVE_CAP_FACTOR * 2 ** PAID_CALL_MAX_DIFFICULTY;
  const powSrc = await readFile(new URL("../src/pow.js", import.meta.url), "utf8");
  const serverDifficulty = Number(powSrc.match(/export const PROBE_POW_DIFFICULTY = (\d+);/)?.[1]);
  check(`worst-case solve (${worstHashes} hashes, ~${(worstHashes * NODE_US_PER_HASH / 1000).toFixed(1)} ms) leaves >= 3x headroom under 10 ms`, () => {
    assert.ok(worstHashes * NODE_US_PER_HASH * 3 <= 10_000, `${worstHashes} hashes x ${NODE_US_PER_HASH} us x 3 > 10 ms`);
  });
  check(`the server's probe difficulty (${serverDifficulty}) is one the Worker will solve (<= ${PAID_CALL_MAX_DIFFICULTY})`, () => {
    assert.ok(Number.isInteger(serverDifficulty) && serverDifficulty >= 1, "PROBE_POW_DIFFICULTY not found in src/pow.js");
    assert.ok(serverDifficulty <= PAID_CALL_MAX_DIFFICULTY, "the Worker would refuse every challenge and never observe the path");
  });
  // Informational: the solve as this machine runs it (not asserted - CI
  // runners are too noisy for a timing gate; the arithmetic above is the gate).
  const t0 = performance.now();
  await solvePow("0123456789abcdef0123456789abcdef", 256, worstHashes);
  console.log(`       (this runner: ${worstHashes} hashes in ${(performance.now() - t0).toFixed(2)} ms wall)`);
}

{
  // Subrequests. The worst run this Worker can make: every probe leg on both
  // attempts (a failure forces the retry, the paid-call reaches its call both
  // times), the record, a confirmed alarm reading, and every other alarm
  // closing an open issue (a comment and a PATCH each), and the paywall read
  // refused by the unpaid-quote budget once per attempt (one re-read each).
  let calls = 0;
  const HEALTHY_GW = { status: "ok", revenueLive: { status: "fresh" }, upstreamBuyer: { status: "low", trend: "ok" }, upstreamBuyerAvm: { status: "ok" }, upstreamBuyerEvm: { status: "ok" }, upstreamBuyerTempo: { status: "ok" }, subscriptionFeePayer: { status: "ok", ceiling: "ok" }, databases: { leads: { status: "ok" }, analytics: { status: "ok" } }, operatorAuth: { status: "ok" }, tweetQueue: { status: "ok" }, circlePending: { status: "ok" }, gatewayPending: { status: "ok" }, lateSettlements: { status: "ok" }, chargedFailures: { status: "ok", windowHours: 6 }, refundsOwed: { status: "ok" }, ledgerDeadLetter: { status: "none" }, redisPersistence: { status: "on" }, backup: { status: "ok" }, outboundDestinations: { status: "ok" },
    upstreamBuyerSvm: { status: "ok" }, stellarFacilitator: { status: "ok" }, upstreamBudgets: { status: "ok" }, upstreamHardCaps: { status: "ok" }, xDataSpend: { status: "ok" }, routerSpendWindow: { status: "ok" }, gatewayBalance: { status: "ok" }, sharedLimits: { status: "on", alert: "ok" }, replayStore: { status: "ok", alert: "ok" }, jevSpend: { status: "ok" }, externalSpendGlobal: { status: "ok" }, solanaHistory: { status: "publics" }, evmLogs: { status: "publics" }, speechUpstream: { status: "ok" }, firstCallAllowance: { status: "on" }, xSearchAuthors: { status: "ok" }, mppSubscriptions: { status: "off" }, openMeteo: { status: "ok" }, crawlParse: { status: "ok" }, referralSettlement: { status: "ok" }, coverageReads: { status: "ok", alert: "ok" }, stateDb: { status: "on" }, sanctions: { status: "ok" }, sanctionsScreen: { status: "fresh" }, email: { status: "ok" }, upstreamCosts: { status: "ok" },
    mppReconcile: { status: "ok", window7d: "ok", chargedFailedStatus: "ok", run: "ok" },
    toolFailures: { status: "ok" }, upstreamHealth: { status: "ok" }, facilitatorFunds: { status: "ok" }, toolAnswers: { status: "ok" }, containedTurns: { status: "ok" }, brokenListings: { status: "ok" }, sellerEye: { status: "ok" }, submissionSlots: { status: "ok" }, directorySaving: { status: "ok" }, railWatch: { status: "ok" }, acceptsWithheld: { status: "none" }, topBuyerFailures: { status: "ok" }, onchainSqlBusy: { status: "ok" }, buyerRefusals: { status: "ok" }, settleFailures: { status: "ok" }, unsettledReports: { status: "ok" }, unpaidBatches: { status: "ok" }, robinhoodSettler: { status: "ok" }, cashcatQuote: { status: "off" }, lightning: { status: "ok" }, lightningRate: { status: "fresh" }, lightningBalance: { status: "ok" }, subscriptionRenewals: { status: "ok" }, directUpstream: { status: "ok" }, directUpstreamSpend: { status: "ok" }, directUpstreamBalance: { status: "ok" }, creditsRefunds: { status: "ok" }, creditsPurchases: { status: "ok" }, creditsGuards: { status: "ok" }, receiptPostQuantum: { status: "on" }, svmStructure: { status: "observe", alert: "ok" }, cdnOrigin: { status: "ok" }, sanctionsReport: { status: "clear" }, childSafetyReport: { status: "clear" }, unclaimedReport: { status: "ok" }, formInboxSweep: { status: "ok" }, sellerFaults: { status: "ok" }, upstreamCaps: "ok", stockTokenHistory: { status: "ok" }, capDropped: { status: "none" } };
  const { ALARMS, MAX_ISSUE_WRITES } = await import("../workers/status-probe/src/index.js");
  let extractReads = 0;
  stub({
    health: () => new Response("down", { status: 503 }),
    extract: () => (++extractReads % 2 === 1
      ? Response.json({ ok: false, error: "rate-limited", reason: "unpaid-quote-budget" }, { status: 429, headers: { "retry-after": "60" } })
      : new Response("", { status: 402, headers: { "payment-required": offer(["eip155:8453"]) } })),
  });
  const prodStub = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls++;
    const u = String(url);
    if (u.endsWith("/api/gateway-status")) return Response.json(HEALTHY_GW);
    if (u.endsWith("/api/status")) return Response.json({ components: [{ key: "settlement", current: { state: "operational" } }] });
    if (u === "https://api.github.com/user") return Response.json({ login: "probe-bot" });
    if (u.includes("/actions/workflows/scheduled-checks.yml/runs?")) return Response.json({ workflow_runs: [{ created_at: new Date().toISOString() }] });
    if (u.includes("/issues?state=open")) return Response.json(ALARMS.filter((a) => a.title !== "Scheduled check needs review: buyer-wallet").map((a, i) => ({ number: i + 1, title: a.title, user: { login: "probe-bot" } })));
    if (new URL(u).hostname === "api.github.com") return new Response("{}", { status: 200 });
    return prodStub(url, init);
  };
  const out = await run({ PROD, STATUS_PROBE_TOKEN: TOKEN, GITHUB_ISSUES_TOKEN: "t" }, { sleep: async () => {} });
  check(`worst-case run makes ${calls} subrequests, at least ten under the limit of 50`, () => {
    assert.equal(out.paidCall.observed, true, "the scenario must include the paid-call legs");
    assert.equal(extractReads, 4, "the scenario must include a budget re-read on both attempts");
    // Every alarm but one wants closing and that one wants opening: more
    // writes than one run may make, so the scenario reaches the write cap.
    assert.ok(ALARMS.length > MAX_ISSUE_WRITES, "the scenario must exceed the write cap");
    assert.deepEqual(out.alarms.opened, ["Scheduled check needs review: buyer-wallet"], "the open goes first");
    // One write's room is the closed-issue read a run takes before it opens
    // (reopen window), one the fresh open-issue read before a create, one the
    // second author's open-issue list read.
    assert.equal(out.alarms.closed.length, MAX_ISSUE_WRITES - 4, "closes fill the rest of the cap");
    assert.equal(out.alarms.deferred.length, ALARMS.length - MAX_ISSUE_WRITES + 3, "the remainder waits for the next run");
    assert.ok(calls <= 40, `${calls} subrequests`);
  });
  // The README states the figure this scenario measures; a change that moves
  // it moves both.
  const readme = await readFile(new URL("../workers/status-probe/README.md", import.meta.url), "utf8");
  check(`the README states the measured worst case (${calls} subrequests)`, () => {
    assert.equal(calls, 40, "the measured worst case moved: update this pin and the README together");
    assert.match(readme.replace(/\s+/g, " "), new RegExp(`alarms opening and closing\\) is ${calls}, pinned in`));
  });
}

// --- the alarms ------------------------------------------------------------
// heartbeat.yml carries eighteen alarm checks and is their ONLY observer, but
// GitHub does not deliver its schedule: measured 2026-08-30, `*/15` gave gaps
// of 2-12 h and a gentler `9,39` gave ONE run in 9.8 h. This Worker's 5-minute
// cron IS honoured, so it takes over every alarm readable from one public
// endpoint. These pin the four properties that keep a faster observer from
// being worse than a slow one: it never pages on a single reading, it never
// closes on silence, it never duplicates the workflow's issue, and it cannot
// spend or deploy anything (issues-only credential, no workflow dispatch).
{
  const { syncAlarms, judge, ALARMS } = await import("../workers/status-probe/src/index.js");
  const acheck = async (name, fn) => {
    try { await fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}`); console.log(`       ${e.message}`); }
  };
  const HEALTHY_GATEWAY = {
    status: "ok", revenueLive: { status: "fresh" },
    upstreamBuyer: { status: "ok", trend: "ok" }, upstreamBuyerEvm: { status: "ok" },
    upstreamBuyerAvm: { status: "ok" },
    upstreamBuyerTempo: { status: "ok" },
    subscriptionFeePayer: { status: "ok", ceiling: "ok" },
    databases: { leads: { status: "ok" }, analytics: { status: "ok" } },
    operatorAuth: { status: "ok" },
  };
  const HEALTHY_STATUS = { components: [{ key: "settlement", current: { state: "operational", ageMs: 3600000 } }] };
  const HEALTHY = { gateway: HEALTHY_GATEWAY, status: HEALTHY_STATUS };
  const withGateway = (over) => ({ gateway: { ...HEALTHY_GATEWAY, ...over }, status: HEALTHY_STATUS });
  const ENV = { GITHUB_ISSUES_TOKEN: "t" };
  const realFetch = globalThis.fetch;
  let created, closed, comments, calls, patched;
  const mkGh = (openIssues = []) => {
    created = []; closed = []; comments = []; calls = []; patched = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); const m = (init.method || "GET").toUpperCase();
      calls.push(`${m} ${u.replace("https://api.github.com", "")}`);
      if (u === "https://api.github.com/user") return Response.json({ login: "probe-bot" });
      // A fixture with no author is one the Worker itself opened.
      if (u.includes("/issues?state=open")) return Response.json(openIssues.map((x) => ({ user: { login: "probe-bot" }, ...x })));
      if (m === "POST" && /\/issues$/.test(u)) { created.push(JSON.parse(init.body)); return new Response("{}", { status: 201 }); }
      if (m === "POST" && /\/comments$/.test(u)) { comments.push(JSON.parse(init.body)); return new Response("{}", { status: 201 }); }
      if (m === "PATCH" && /\/issues\/\d+$/.test(u)) { closed.push(u); patched.push({ number: Number(u.split("/").pop()), ...JSON.parse(init.body) }); return new Response("{}", { status: 200 }); }
      return new Response("{}", { status: 200 });
    };
  };
  const nosleep = { sleep: async () => {}, confirmDelayMs: 0 };
  const feed = (...bodies) => { let i = 0; return async () => bodies[Math.min(i++, bodies.length - 1)]; };

  await acheck("a healthy read opens nothing", async () => {
    mkGh();
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.opened, []); assert.deepEqual(r.bad, []);
    assert.ok(!calls.some((c) => c.startsWith("POST")), `posted: ${calls}`);
  });

  await acheck("a bad reading CONFIRMED by a second read opens exactly one issue", async () => {
    mkGh();
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, ["Scheduled check needs review: buyer-wallet"]);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, "Scheduled check needs review: buyer-wallet");
  });

  // The class that filed #1057 on a perfectly healthy service: a reading
  // taken while a deploy swaps containers can fail on its own and is
  // indistinguishable from a fault until a second read disagrees.
  await acheck("a bad reading the second read does NOT confirm pages nobody", async () => {
    mkGh();
    const bad = withGateway({ databases: { leads: { status: "unreachable" }, analytics: { status: "ok" } } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(bad, HEALTHY) });
    assert.deepEqual(r.opened, []);
    assert.equal(created.length, 0, `created: ${JSON.stringify(created)}`);
  });

  await acheck("an alarm the workflow already opened is never duplicated", async () => {
    mkGh([{ number: 77, title: "Scheduled check needs review: buyer-wallet" }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, []);
    assert.equal(created.length, 0);
    // and it does not comment either: 288 ticks a day would be 288 comments
    assert.equal(comments.length, 0);
  });

  await acheck("recovery closes an open alarm issue the heartbeat workflow opened", async () => {
    mkGh([{ number: 78, title: "Scheduled check needs review: buyer-wallet", user: { login: "github-actions[bot]" } }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.closed, ["Scheduled check needs review: buyer-wallet"]);
    assert.ok(closed[0].endsWith("/issues/78"));
  });

  // An issue opened before the titles were renamed is still the check's
  // issue (workers/status-probe/src/previous-issue-titles.js).
  const OLD_BUYER = "Upstream buyer wallet LOW (x402)", NEW_BUYER = "Scheduled check needs review: buyer-wallet";
  await acheck("an open issue under a check's previous title is the check's: a bad read opens no second issue and the issue is retitled", async () => {
    mkGh([{ number: 81, title: OLD_BUYER, user: { login: "github-actions[bot]" } }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, []);
    assert.equal(created.length, 0, `created: ${JSON.stringify(created)}`);
    assert.deepEqual(patched, [{ number: 81, title: NEW_BUYER }]);
  });
  await acheck("an ok read closes the issue filed under the previous title", async () => {
    mkGh([{ number: 82, title: OLD_BUYER }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.closed, [NEW_BUYER]);
    assert.ok(patched.some((x) => x.number === 82 && x.title === NEW_BUYER), `retitled: ${JSON.stringify(patched)}`);
    assert.ok(patched.some((x) => x.number === 82 && x.state === "closed"), `closed: ${JSON.stringify(patched)}`);
  });
  await acheck("a previous-title issue whose check already has a current one is closed, and the current one stays the check's", async () => {
    mkGh([{ number: 83, title: OLD_BUYER }, { number: 84, title: NEW_BUYER }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, []);
    assert.deepEqual(patched, [{ number: 83, state: "closed" }]);
  });
  await acheck("a stranger's issue under a previous title is left alone: not retitled, not closed, and it suppresses no page", async () => {
    mkGh([{ number: 85, title: OLD_BUYER, user: { login: "someone-else" } }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, [NEW_BUYER]);
    assert.deepEqual(patched, []);
  });
  await acheck("a retitle GitHub refuses still leaves the issue the check's for this run, and at most ADOPT_WRITES_PER_RUN writes are made", async () => {
    const { openIssues, ADOPT_WRITES_PER_RUN } = await import("../workers/status-probe/src/index.js");
    const { PREVIOUS_TITLES, TITLE_PREFIX } = await import("../workers/status-probe/src/previous-issue-titles.js");
    const many = Object.entries(PREVIOUS_TITLES).filter(([, olds]) => olds.length > 0).slice(0, ADOPT_WRITES_PER_RUN + 3).map(([check, olds], i) => ({ number: 300 + i, title: olds[0], check }));
    mkGh(many);
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => ((init.method || "GET").toUpperCase() === "PATCH" ? (calls.push(`PATCH ${url}`), new Response("{}", { status: 422 })) : inner(url, init));
    const open = await openIssues("t", {});
    assert.equal(calls.filter((c) => c.startsWith("PATCH")).length, ADOPT_WRITES_PER_RUN);
    for (const x of many) assert.equal(open.get(TITLE_PREFIX + x.check), x.number, `${x.check} is listed under its current title`);
    assert.ok(!many.some((x) => open.has(x.title)), "no previous title is left in the list");
  });

  // A GitHub that pages and filters by creator as the issues API does: outside
  // issues fill page 1 of the unfiltered list and the alarm's issue is on page 2.
  const pagedGh = (all) => {
    created = []; closed = []; comments = []; calls = []; patched = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url)); const m = (init.method || "GET").toUpperCase();
      calls.push(`${m} ${u.pathname}${u.search}`);
      if (u.pathname === "/user") return Response.json({ login: "probe-bot" });
      if (m === "GET" && /\/issues$/.test(u.pathname)) {
        const state = u.searchParams.get("state"); const creator = u.searchParams.get("creator");
        const per = Number(u.searchParams.get("per_page") || 30); const page = Number(u.searchParams.get("page") || 1);
        const rows = all.filter((x) => x.state === state && (!creator || x.user.login.toLowerCase() === creator.toLowerCase()));
        return Response.json(rows.slice((page - 1) * per, page * per));
      }
      if (m === "POST" && /\/issues$/.test(u.pathname)) { created.push(JSON.parse(init.body)); return new Response("{}", { status: 201 }); }
      if (m === "PATCH" && /\/issues\/\d+$/.test(u.pathname)) { closed.push(String(url)); patched.push({ number: Number(u.pathname.split("/").pop()), ...JSON.parse(init.body) }); return new Response("{}", { status: 200 }); }
      return new Response("{}", { status: 200 });
    };
  };
  const BUYER = "Scheduled check needs review: buyer-wallet";
  const outside = (n, from = 1000) => Array.from({ length: n }, (_, i) => ({ number: from + i, title: `Question ${i}`, state: "open", user: { login: `visitor-${i}` } }));
  await acheck("a hundred outside issues on page 1 do not hide the alarm's own issue: no duplicate on a bad read, closed on a good one", async () => {
    const all = [...outside(100), { number: 7, title: BUYER, state: "open", user: { login: "probe-bot" } }];
    pagedGh(all);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, [], "the open issue is found, no duplicate is filed");
    assert.equal(created.length, 0, `created: ${JSON.stringify(created)}`);
    pagedGh(all);
    const ok = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(ok.closed, [BUYER], "the recovered alarm closes");
    assert.ok(calls.some((c) => c.includes("creator=probe-bot")), `the list is filtered by author on GitHub's side: ${calls}`);
  });
  await acheck("the Worker's own list is followed to page 2 within the read cap", async () => {
    const { ISSUE_LIST_PAGE } = await import("../workers/status-probe/src/index.js");
    const mine = Array.from({ length: ISSUE_LIST_PAGE }, (_, i) => ({ number: 2000 + i, title: `Older note ${i}`, state: "open", user: { login: "probe-bot" } }));
    pagedGh([...mine, { number: 8, title: BUYER, state: "open", user: { login: "probe-bot" } }]);
    const ok = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(ok.closed, [BUYER]);
    assert.ok(calls.some((c) => c.includes("creator=probe-bot") && c.includes("page=2")), `calls: ${calls}`);
  });
  await acheck("a list longer than the read cap writes nothing (an error, never a partial view)", async () => {
    const { ISSUE_LIST_PAGE, ISSUE_LIST_MAX_READS } = await import("../workers/status-probe/src/index.js");
    const mine = Array.from({ length: ISSUE_LIST_PAGE * ISSUE_LIST_MAX_READS }, (_, i) => ({ number: 3000 + i, title: `Older note ${i}`, state: "open", user: { login: "probe-bot" } }));
    pagedGh([...mine, { number: 9, title: BUYER, state: "open", user: { login: "probe-bot" } }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.match(String(r.error), /longer than one run reads/);
    assert.equal(created.length + patched.length, 0);
    assert.equal(calls.filter((c) => c.startsWith("GET /repos/")).length, ISSUE_LIST_MAX_READS);
  });
  await acheck("the reopen read asks GitHub for the Worker's own closed issues only", async () => {
    const closedMine = { number: 11, title: BUYER, state: "closed", closed_at: new Date(Date.now() - 3600e3).toISOString(), user: { login: "probe-bot" } };
    const closedOutside = Array.from({ length: 100 }, (_, i) => ({ number: 4000 + i, title: `Question ${i}`, state: "closed", closed_at: new Date().toISOString(), user: { login: `visitor-${i}` } }));
    pagedGh([...closedOutside, closedMine]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.reopened, [BUYER], "its own closed issue is reopened, not a new number filed");
    assert.equal(created.length, 0);
  });

  // A workflow opened or reopened the check's issue after this run read its
  // open list (2026-12-05: a reopen, then a second issue 17 s later). The run
  // reads the open issues again before it files, and comments on that one.
  const staleListGh = ({ later = [], freshStatus = 200 } = {}) => {
    created = []; closed = []; comments = []; calls = []; patched = [];
    let listReads = 0;
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url)); const m = (init.method || "GET").toUpperCase();
      calls.push(`${m} ${u.pathname}${u.search}`);
      if (u.pathname === "/user") return Response.json({ login: "probe-bot" });
      if (m === "GET" && /\/issues$/.test(u.pathname) && u.searchParams.get("state") === "closed") return Response.json([]);
      if (m === "GET" && /\/issues$/.test(u.pathname) && u.searchParams.get("state") === "open") {
        // The run's list reads (per author) see nothing; the fresh read sees what changed since.
        if (u.searchParams.get("creator")) { listReads++; return Response.json([]); }
        return freshStatus === 200 ? Response.json(later) : new Response("{}", { status: freshStatus });
      }
      if (m === "POST" && /\/issues$/.test(u.pathname)) { created.push(JSON.parse(init.body)); return new Response("{}", { status: 201 }); }
      if (m === "POST" && /\/comments$/.test(u.pathname)) { comments.push({ number: Number(u.pathname.split("/").slice(-2)[0]), ...JSON.parse(init.body) }); return new Response("{}", { status: 201 }); }
      if (m === "PATCH") { patched.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); }
      return new Response("{}", { status: 200 });
    };
    return () => listReads;
  };
  await acheck("an issue a workflow reopened after the run read its list gets one comment, not a second issue", async () => {
    const { neutralIssueComment, NEUTRAL_ISSUE_TEXT } = await import("../workers/status-probe/src/index.js");
    staleListGh({ later: [{ number: 2117, title: BUYER, state: "open", user: { login: "github-actions[bot]" } }] });
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.equal(created.length, 0, `created: ${JSON.stringify(created)}`);
    assert.deepEqual(comments.map((c) => c.number), [2117], "the comment goes on the issue now open");
    assert.ok(comments[0].body.startsWith(NEUTRAL_ISSUE_TEXT) && /^A scheduled check reported a result that needs review\. Observed again by the status probe at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, confirmed by a second reading\.$/.test(comments[0].body), `the comment is the fixed text (${comments[0].body})`);
    assert.equal(comments[0].body, neutralIssueComment(comments[0].body.match(/at (\S+Z),/)[1]));
    assert.deepEqual(r.opened, []); assert.deepEqual(r.commented, [BUYER]);
    const fresh = calls.filter((c) => c.startsWith("GET /repos/") && c.includes("state=open") && !c.includes("creator="));
    assert.equal(fresh.length, 1, `one fresh read: ${calls}`);
    assert.match(fresh[0], /sort=updated/); assert.match(fresh[0], /since=/);
  });
  await acheck("the fresh read finds the check's issue under a previous title, and the Worker's own account's issue too", async () => {
    staleListGh({ later: [{ number: 2200, title: OLD_BUYER, state: "open", user: { login: "probe-bot" } }] });
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.equal(created.length, 0);
    assert.deepEqual(comments.map((c) => c.number), [2200]);
  });
  await acheck("controls: a stranger's issue, another check's issue, a pull request or an unreadable fresh read still files the new issue", async () => {
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    for (const later of [
      [{ number: 3001, title: BUYER, state: "open", user: { login: "someone-else" } }],
      [{ number: 3002, title: "Scheduled check needs review: analytics-store", state: "open", user: { login: "github-actions[bot]" } }],
      [{ number: 3003, title: BUYER, state: "open", user: { login: "github-actions[bot]" }, pull_request: {} }],
      [],
    ]) {
      staleListGh({ later });
      const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
      assert.equal(comments.length, 0, `no comment for ${JSON.stringify(later)}`);
      assert.deepEqual(created.map((c) => c.title), [BUYER], `filed for ${JSON.stringify(later)}`);
      assert.deepEqual(r.opened, [BUYER]);
    }
    staleListGh({ freshStatus: 502 });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(created.map((c) => c.title), [BUYER], "an unreadable fresh read files the new issue");
    assert.deepEqual(r.opened, [BUYER]);
  });
  await acheck("no fresh read when nothing opens, and none when the check's issue is already in the list", async () => {
    staleListGh();
    await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.ok(!calls.some((c) => c.includes("sort=updated")), `calls: ${calls}`);
    mkGh([{ number: 77, title: BUYER }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.ok(!calls.some((c) => c.includes("sort=updated")) && comments.length === 0 && created.length === 0, `calls: ${calls}`);
  });
  await acheck("the outage alarm reads again before it files, and comments on the issue a workflow opened", async () => {
    const { syncOutage, DOWN_TITLE } = await import("../workers/status-probe/src/index.js");
    staleListGh({ later: [{ number: 2300, title: DOWN_TITLE, state: "open", user: { login: "github-actions[bot]" } }] });
    const o = await syncOutage(ENV, { apiFailed: true, sleep: async () => {}, confirmDelayMs: 0, healthRead: async () => false });
    assert.equal(o.action, "commented");
    assert.equal(created.length, 0);
    assert.deepEqual(comments.map((c) => c.number), [2300]);
  });

  await acheck("an issue another account opened under an alarm title is not an alarm: never closed, never suppresses a page", async () => {
    mkGh([{ number: 90, title: "Scheduled check needs review: buyer-wallet", user: { login: "someone-else" } }]);
    const healthy = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(healthy.closed, []);
    assert.equal(closed.length, 0, `closed: ${closed}`);
    mkGh([{ number: 90, title: "Scheduled check needs review: buyer-wallet", user: { login: "someone-else" } }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const paged = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(paged.opened, ["Scheduled check needs review: buyer-wallet"], "the Worker opens its own issue");
  });

  await acheck("GITHUB_ISSUES_LOGIN names the posting account without a /user read", async () => {
    mkGh([{ number: 91, title: "Scheduled check needs review: buyer-wallet", user: { login: "Named-Bot" } }]);
    const r = await syncAlarms({ GITHUB_ISSUES_TOKEN: "t2", GITHUB_ISSUES_LOGIN: "named-bot" }, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.closed, ["Scheduled check needs review: buyer-wallet"]);
    assert.ok(!calls.some((c) => c === "GET /user"), `calls: ${calls}`);
  });

  await acheck("recovery closes the open issue the Worker opened", async () => {
    mkGh([{ number: 77, title: "Scheduled check needs review: buyer-wallet" }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.closed, ["Scheduled check needs review: buyer-wallet"]);
    assert.equal(closed.length, 1);
    // One subrequest per close: the close is the recovery record, no comment.
    assert.equal(comments.length, 0);
  });

  // containedTurns and brokenListings live in the server's memory: a restart
  // reads ok at once, so one ok read across a deploy is not a recovery. They
  // close on the second ok read in a row; the first marks the issue body (the
  // same mark heartbeat.yml writes), a bad read removes the mark.
  // speechUpstream too, on its probing word: a dead primary with sparse
  // traffic reads probing between cool-downs, and one such read is not a
  // recovery, so the issue does not reopen on every cool-down cycle.
  for (const [field, badWord, title, okWord = "ok"] of [["containedTurns", "repeating", "Scheduled check needs review: contained-turns"], ["brokenListings", "widespread", "Scheduled check needs review: seller-listings"], ["speechUpstream", "cooling", "Scheduled check needs review: speech-upstream", "probing"]]) {
    await acheck(`${field}: closes only on the second ${okWord} read in a row; a bad read between starts the count again`, async () => {
      const { CLEARING_MARK } = await import("../workers/status-probe/src/index.js");
      const ISSUE = `/api/gateway-status reports ${field}.status=${badWord}: details.`;
      let body = ISSUE;
      const run = async (word) => {
        mkGh([{ number: 55, title, body }]);
        const patches = [];
        const inner = globalThis.fetch;
        globalThis.fetch = async (url, init = {}) => { if ((init.method || "").toUpperCase() === "PATCH") patches.push(JSON.parse(init.body)); return inner(url, init); };
        const g = withGateway({ [field]: { status: word } });
        const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(g, g) });
        for (const p of patches) if (typeof p.body === "string") body = p.body;
        return { r, patches };
      };
      let { r, patches } = await run(okWord);
      assert.deepEqual(r.closed, [], "one ok read does not close");
      assert.deepEqual(r.clearing, [title]);
      assert.equal(patches.length, 1);
      assert.ok(body.startsWith(`${ISSUE}\n\n${CLEARING_MARK}`), body);
      const markedBody = body;
      ({ r, patches } = await run(okWord));
      assert.deepEqual(r.closed, [title], "the second ok read in a row closes");
      assert.deepEqual(patches, [{ state: "closed" }]);
      body = markedBody;
      ({ r, patches } = await run(badWord));
      assert.deepEqual(patches, [{ body: ISSUE }], "a bad read removes the mark line");
      assert.deepEqual(r.opened, []);
      ({ r, patches } = await run(badWord));
      assert.deepEqual(patches, [], "a bad read with no mark writes nothing");
      ({ r, patches } = await run(okWord));
      assert.deepEqual(r.closed, [], "after ok, bad, the next ok marks again rather than closing");
      for (const b of [ISSUE, markedBody]) {
        body = b;
        ({ r, patches } = await run("unknown"));
        assert.deepEqual(patches, [], "unknown neither marks, unmarks nor closes");
      }
    });
  }

  await acheck("a pull request with a colliding title is not an alarm", async () => {
    mkGh([{ number: 9, title: "Scheduled check needs review: buyer-wallet", pull_request: { url: "x" } }]);
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "ok" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, ["Scheduled check needs review: buyer-wallet"]);
  });

  // unknown/unconfigured must do NOTHING - never page, and never close a real
  // alarm on the strength of silence.
  await acheck("unknown neither opens nor closes", async () => {
    mkGh([{ number: 77, title: "Scheduled check needs review: buyer-wallet" }]);
    const unk = withGateway({ status: "unknown", upstreamBuyer: { status: "unknown", trend: "unknown" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(unk) });
    assert.deepEqual(r.opened, []); assert.deepEqual(r.closed, []);
    assert.equal(created.length + closed.length, 0);
  });

  await acheck("an unreadable endpoint changes nothing at all", async () => {
    mkGh([{ number: 77, title: "Scheduled check needs review: buyer-wallet" }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: async () => { throw new Error("502"); } });
    assert.match(r.error, /unreadable/);
    assert.equal(created.length + closed.length, 0);
    assert.ok(!calls.length, `touched GitHub: ${calls}`);
  });

  await acheck("without a token it is an env-gated no-op", async () => {
    mkGh();
    const r = await syncAlarms({}, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.match(r.error, /no GITHUB_ISSUES_TOKEN/);
    assert.ok(!calls.length);
  });

  // The whole point of choosing issues:write over actions:write. A token that
  // can dispatch workflows can deploy production (deploy.yml), post as the
  // company (announce.yml) and spend the canary and refund wallets.
  await acheck("it never calls a workflow dispatch or any Actions endpoint", async () => {
    mkGh();
    const low = withGateway({ upstreamBuyer: { status: "low", trend: "draining" } });
    await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.ok(!calls.some((c) => /\/actions\/|dispatches/.test(c)), `Actions call: ${calls}`);
  });

  await acheck("the unreadable-balance alarm needs 180 minutes, not one bad read", async () => {
    assert.equal(judge({ gateway: { status: "unknown", unknownForMinutes: 30 } })["Scheduled check needs review: gateway-credits-read"], "quiet");
    assert.equal(judge({ gateway: { status: "unknown", unknownForMinutes: 200 } })["Scheduled check needs review: gateway-credits-read"], "bad");
  });

  // Settlement freshness moved here from heartbeat.yml on 2026-08-30: GitHub
  // was delivering that workflow about once every five hours, and the canary
  // had already gone 16 h without buying with nothing paging.
  const SETTLE = "Scheduled check needs review: settlement-age";
  await acheck("a stale settlement observation pages", async () => {
    mkGh();
    const stale = { gateway: HEALTHY_GATEWAY, status: { components: [{ key: "settlement", current: { state: "unknown", ageMs: 99 * 3600000 } }] } };
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(stale, stale) });
    assert.deepEqual(r.opened, [SETTLE]);
    // The public issue is the fixed text; the age and the remedy are the
    // alarm's detail, which goes to the Worker's own log.
    assert.match(created[0].body, /^A scheduled check reported a result that needs review\. Observed by the status probe at /);
    assert.doesNotMatch(created[0].body, /99h|paid-canary/);
    const detail = ALARMS.find((x) => x.title === SETTLE).body(stale);
    assert.match(detail, /99h/);
    // It cannot dispatch the canary (issues-only credential), so it must SAY so.
    assert.match(detail, /gh workflow run paid-canary\.yml/);
  });
  await acheck("a fresh settlement observation closes it", async () => {
    mkGh([{ number: 5, title: SETTLE }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(HEALTHY) });
    assert.deepEqual(r.closed, [SETTLE]);
  });
  await acheck("an unreadable /api/status neither pages nor closes settlement", async () => {
    mkGh([{ number: 5, title: SETTLE }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed({ gateway: HEALTHY_GATEWAY, status: null }) });
    assert.deepEqual(r.opened, []); assert.deepEqual(r.closed, []);
  });
  await acheck("the gateway alarms still work when /api/status is missing", async () => {
    mkGh();
    const low = { gateway: { ...HEALTHY_GATEWAY, upstreamBuyer: { status: "low", trend: "ok" } }, status: null };
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(low, low) });
    assert.deepEqual(r.opened, ["Scheduled check needs review: buyer-wallet"]);
  });

  // The server tweet queue (src/tweet-queue.js) publishes one word. Six words
  // page, ok and off close, and retrying (a post waiting for its one retry) or
  // an unrecognised word does neither.
  const TQ = "Scheduled check needs review: post-queue";
  await acheck("each tweet-queue word maps to page, clear or quiet", async () => {
    for (const w of ["halted", "no_credentials", "refused", "held", "lost", "in_doubt"]) assert.equal(judge(withGateway({ tweetQueue: { status: w } }))[TQ], "bad", w);
    for (const w of ["ok", "off"]) assert.equal(judge(withGateway({ tweetQueue: { status: w } }))[TQ], "good", w);
    for (const w of ["retrying", "unknown", "something-new"]) assert.equal(judge(withGateway({ tweetQueue: { status: w } }))[TQ], "quiet", w);
    assert.equal(judge(HEALTHY)[TQ], "quiet", "a gateway without the field (an older build) changes nothing");
  });
  const CP = "Scheduled check needs review: arc-settlements";
  await acheck("each Arc pending-book word maps to page, clear or quiet; the body echoes only known words", async () => {
    for (const w of ["unresolved", "full"]) assert.equal(judge(withGateway({ circlePending: { status: w } }))[CP], "bad", w);
    for (const w of ["ok", "off"]) assert.equal(judge(withGateway({ circlePending: { status: w } }))[CP], "good", w);
    for (const w of ["near_capacity", "unknown", "something-new"]) assert.equal(judge(withGateway({ circlePending: { status: w } }))[CP], "quiet", w);
    const a = ALARMS.find((x) => x.title === CP);
    assert.doesNotMatch(a.body({ gateway: { circlePending: { status: "<script>" } } }), /<script/i);
  });
  const GP = "Scheduled check needs review: gateway-settlements";
  await acheck("each Gateway pending-book word maps to page, clear or quiet; the body echoes only known words", async () => {
    for (const w of ["unresolved", "full"]) assert.equal(judge(withGateway({ gatewayPending: { status: w } }))[GP], "bad", w);
    for (const w of ["ok", "off"]) assert.equal(judge(withGateway({ gatewayPending: { status: w } }))[GP], "good", w);
    for (const w of ["pending", "near_capacity", "unknown", "something-new"]) assert.equal(judge(withGateway({ gatewayPending: { status: w } }))[GP], "quiet", w);
    assert.equal(judge({ gateway: {} })[GP], "quiet", "a gateway without the field (an older build) changes nothing");
    const a = ALARMS.find((x) => x.title === GP);
    assert.doesNotMatch(a.body({ gateway: { gatewayPending: { status: "<script>" } } }), /<script/i);
    assert.match(a.body({ gateway: { gatewayPending: { status: "full" } } }), /gatewayPending\.status=full\./);
  });
  await acheck("a Gateway pending entry past its bound opens the issue; ok closes it", async () => {
    mkGh();
    const bad = withGateway({ gatewayPending: { status: "unresolved" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(bad, bad) });
    assert.ok(r.opened.includes(GP), JSON.stringify(r.opened));
    mkGh([{ number: 77, title: GP }]);
    const good = withGateway({ gatewayPending: { status: "ok" } });
    const r2 = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(good, good) });
    assert.ok(r2.closed.includes(GP), JSON.stringify(r2.closed));
  });
  const SC = "Scheduled check needs review: subscription-gas-sponsor-limit";
  await acheck("sponsor ceiling: reached pages, ok clears, unknown or absent does neither; the body carries no figure", async () => {
    assert.equal(judge(withGateway({ subscriptionFeePayer: { status: "ok", ceiling: "reached" } }))[SC], "bad");
    assert.equal(judge(withGateway({ subscriptionFeePayer: { status: "low", ceiling: "reached" } }))[SC], "bad", "pages whatever the balance word");
    assert.equal(judge(withGateway({ subscriptionFeePayer: { status: "ok", ceiling: "ok" } }))[SC], "good");
    for (const g of [{ status: "ok", ceiling: "unknown" }, { status: "ok" }, { status: "unconfigured" }]) assert.equal(judge(withGateway({ subscriptionFeePayer: g }))[SC], "quiet", JSON.stringify(g));
    assert.equal(judge(withGateway({ subscriptionFeePayer: { status: "ok", ceiling: "reached" } }))["Scheduled check needs review: subscription-gas-sponsor"], "good", "the balance alarm is its own");
    assert.doesNotMatch(ALARMS.find((x) => x.title === SC).body({}), /\$[0-9]|[0-9]+ (tx|transactions)/, "no figure in the body");
  });
  await acheck("sponsor ceiling reached opens the issue; below the ceiling closes it", async () => {
    mkGh();
    const bad = withGateway({ subscriptionFeePayer: { status: "ok", ceiling: "reached" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(bad, bad) });
    assert.ok(r.opened.includes(SC), JSON.stringify(r.opened));
    mkGh([{ number: 79, title: SC }]);
    const good = withGateway({ subscriptionFeePayer: { status: "ok", ceiling: "ok" } });
    const r2 = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(good, good) });
    assert.ok(r2.closed.includes(SC), JSON.stringify(r2.closed));
  });
  await acheck("the sponsor-ceiling step in heartbeat.yml reads the same word, title and body as the Worker", async () => {
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const step = yml.split("\n      - name: ").find((x) => x.startsWith("Subscription gas sponsor ceiling check")) || "";
    assert.ok(step.includes(".subscriptionFeePayer.ceiling"), "reads the ceiling word");
    assert.ok(step.includes(`TITLE="${SC}"`), "same title");
    assert.ok(step.includes(OPENER_CALL) && !step.includes(ALARMS.find((x) => x.title === SC).body({})), "the fixed body (the shared opener's), not the Worker's detail");
    assert.match(step, /\[ "\$WORD" = "reached" \][\s\S]*node scripts\/check-issue\.js --title/, "reached opens");
    assert.match(step, /\[ "\$WORD" = "ok" \] && \[ -n "\$OPEN" \][\s\S]*gh issue close/, "ok closes");
  });
  const LS = "Scheduled check needs review: late-settlements";
  await acheck("each late-settlement word maps to page, clear or quiet; the body echoes only known words", async () => {
    for (const w of ["unresolved", "full"]) assert.equal(judge(withGateway({ lateSettlements: { status: w } }))[LS], "bad", w);
    for (const w of ["ok", "near_capacity"]) assert.equal(judge(withGateway({ lateSettlements: { status: w } }))[LS], "good", w);
    for (const w of ["unknown", "something-new"]) assert.equal(judge(withGateway({ lateSettlements: { status: w } }))[LS], "quiet", w);
    assert.equal(judge({ gateway: {} })[LS], "quiet", "a gateway without the field (an older build) changes nothing");
    const a = ALARMS.find((x) => x.title === LS);
    assert.doesNotMatch(a.body({ gateway: { lateSettlements: { status: "<script>" } } }), /<script/i);
    assert.match(a.body({ gateway: { lateSettlements: { status: "full" } } }), /lateSettlements\.status=full\./);
    assert.doesNotMatch(a.body({ gateway: { lateSettlements: { status: "unresolved" } } }), /[0-9]/, "the body carries no figure");
    const named = a.body({ gateway: { lateSettlements: { status: "unresolved" } } });
    assert.match(named, /POST \/__operator\/late-settlements: action resolve/, "the body names the operator action that clears it");
    assert.match(named, /booked_owed/);
    assert.match(named, /acknowledge_unrecorded/);
    // The book holds Solana and Algorand failures too (src/late-settlements.js),
    // so the page never says the entry is an EVM one only.
    assert.match(named, /on an EVM chain, Solana or Algorand/, "the body names every rail the book holds");
    // heartbeat.yml opens the same issue under the same title: its body is
    // the Worker's, word for word, with the status word substituted.
    const yml = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const step = yml.slice(yml.indexOf('TITLE="Scheduled check needs review: late-settlements"'));
    const hb = (step.match(/node scripts\/check-issue\.js --title "\$TITLE"/) || [])[0] ? OPEN_BODY : null;
    assert.ok(hb, "heartbeat.yml's late-settlements issue goes through the shared opener (its fixed text)");
    assert.equal(hb, OPEN_BODY, "heartbeat.yml's body is the fixed text");
    assert.notEqual(hb, named);
  });
  await acheck("an unresolved late settlement opens the issue; ok closes it", async () => {
    mkGh();
    const bad = withGateway({ lateSettlements: { status: "unresolved" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(bad, bad) });
    assert.ok(r.opened.includes(LS), JSON.stringify(r.opened));
    mkGh([{ number: 78, title: LS }]);
    const good = withGateway({ lateSettlements: { status: "ok" } });
    const r2 = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(good, good) });
    assert.ok(r2.closed.includes(LS), JSON.stringify(r2.closed));
  });
  await acheck("the late-settlement step in heartbeat.yml carries the Worker's title and body", async () => {
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const step = yml.split("\n      - name: ").find((x) => x.startsWith("Late settlements check")) || "";
    assert.ok(step.includes(`TITLE="${LS}"`), "same title");
    const body = ALARMS.find((x) => x.title === LS).body({ gateway: { lateSettlements: { status: "full" } } }).replace("status=full.", "status=$WORD.");
    assert.ok(step.includes(OPENER_CALL) && !step.includes(body), "the fixed body (the shared opener's), not the Worker's detail");
    assert.match(step, /\n\s+ok\|near_capacity\)\n/, "ok and near_capacity close the issue, as in the Worker");
  });
  await acheck("an in-doubt tweet post confirmed by a second read opens the issue", async () => {
    mkGh();
    const bad = withGateway({ tweetQueue: { status: "in_doubt" } });
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(bad, bad) });
    assert.deepEqual(r.opened, [TQ]);
    assert.match(created[0].body, /^A scheduled check reported a result that needs review\. Observed by the status probe at /);
    const detail = ALARMS.find((x) => x.title === TQ).body(bad);
    assert.match(detail, /tweetQueue\.status=in_doubt/);
    assert.match(detail, /\/__operator\/tweet-queue\.json/);
  });
  await acheck("a retrying queue neither opens nor closes the issue", async () => {
    mkGh([{ number: 31, title: TQ }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ tweetQueue: { status: "retrying" } })) });
    assert.deepEqual(r.opened, []); assert.deepEqual(r.closed, []);
  });
  await acheck("ok closes it", async () => {
    mkGh([{ number: 31, title: TQ }]);
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ tweetQueue: { status: "ok" } })) });
    assert.deepEqual(r.closed, [TQ]);
  });
  await acheck("the issue body echoes only a known word", async () => {
    const a = ALARMS.find((x) => x.title === TQ);
    assert.match(a.body({ gateway: { tweetQueue: { status: "<script>" } } }), /tweetQueue\.status=unknown/);
  });

  // MPP sessions: attention pages; ok and the word's absence (off) clear; unknown is quiet.
  {
    const MS = "Scheduled check needs review: mpp-sessions";
    await acheck("mppSessions attention opens the mpp-sessions issue", async () => {
      mkGh([]);
      const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ mppSessions: { status: "attention" } })) });
      assert.ok(r.opened.includes(MS), JSON.stringify(r.opened));
    });
    await acheck("mppSessions ok closes it, off closes it, unknown leaves it, and off never opens it", async () => {
      mkGh([{ number: 43, title: MS }]);
      const q = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ mppSessions: { status: "unknown" } })) });
      assert.ok(!q.closed.includes(MS) && !q.opened.includes(MS));
      mkGh([{ number: 43, title: MS }]);
      const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ mppSessions: { status: "ok" } })) });
      assert.ok(r.closed.includes(MS), JSON.stringify(r.closed));
      mkGh([{ number: 43, title: MS }]);
      const off = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ tweetQueue: { status: "ok" } })) });
      assert.ok(off.closed.includes(MS) && !off.opened.includes(MS), JSON.stringify(off.closed));
    });
  }
  // Our own upstream caps: reached pages, ok clears, unknown is quiet.
  {
    const UC = "Scheduled check needs review: upstream-caps";
    await acheck("upstreamCaps reached opens the upstream-caps issue", async () => {
      mkGh([]);
      const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ upstreamCaps: "reached" })) });
      assert.ok(r.opened.includes(UC), JSON.stringify(r.opened));
    });
    await acheck("upstreamCaps ok closes it, unknown leaves it", async () => {
      mkGh([{ number: 41, title: UC }]);
      const q = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ upstreamCaps: "unknown" })) });
      assert.ok(!q.closed.includes(UC) && !q.opened.includes(UC));
      mkGh([{ number: 41, title: UC }]);
      const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ upstreamCaps: "ok" })) });
      assert.ok(r.closed.includes(UC), JSON.stringify(r.closed));
    });
  }

  // The write cap: opens before closes, and what a run could not write is
  // written by the next one.
  await acheck("issue writes are capped per run: opens first, the rest wait for the next run", async () => {
    const titles = ALARMS.map((a) => a.title);
    const allOpen = titles.filter((t) => t !== "Scheduled check needs review: buyer-wallet").map((title, i) => ({ number: i + 1, title }));
    const everythingHealthy = { gateway: { ...HEALTHY_GATEWAY, upstreamBuyer: { status: "low", trend: "ok" }, tweetQueue: { status: "ok" }, circlePending: { status: "ok" }, gatewayPending: { status: "ok" }, lateSettlements: { status: "ok" }, chargedFailures: { status: "ok" }, refundsOwed: { status: "ok" }, ledgerDeadLetter: { status: "none" }, redisPersistence: { status: "on" }, backup: { status: "ok" }, outboundDestinations: { status: "new" }, upstreamBuyerSvm: { status: "ok" }, stellarFacilitator: { status: "ok" }, upstreamBudgets: { status: "ok" }, upstreamHardCaps: { status: "ok" }, xDataSpend: { status: "ok" }, routerSpendWindow: { status: "ok" }, gatewayBalance: { status: "ok" }, sharedLimits: { status: "on", alert: "ok" }, replayStore: { status: "ok", alert: "ok" }, jevSpend: { status: "ok" }, externalSpendGlobal: { status: "ok" }, solanaHistory: { status: "publics" }, evmLogs: { status: "publics" }, speechUpstream: { status: "ok" }, firstCallAllowance: { status: "on" }, xSearchAuthors: { status: "ok" }, mppSubscriptions: { status: "off" }, openMeteo: { status: "ok" }, crawlParse: { status: "ok" }, referralSettlement: { status: "ok" }, coverageReads: { status: "ok", alert: "ok" }, stateDb: { status: "on" }, sanctions: { status: "ok" }, sanctionsScreen: { status: "fresh" }, email: { status: "ok" }, upstreamCosts: { status: "ok" }, mppReconcile: { status: "ok", window7d: "ok", chargedFailedStatus: "ok", run: "ok" }, toolFailures: { status: "ok" }, upstreamHealth: { status: "ok" }, facilitatorFunds: { status: "ok" }, toolAnswers: { status: "ok" }, containedTurns: { status: "ok" }, brokenListings: { status: "ok" }, sellerEye: { status: "ok" }, submissionSlots: { status: "ok" }, directorySaving: { status: "ok" }, railWatch: { status: "ok" }, acceptsWithheld: { status: "none" }, topBuyerFailures: { status: "ok" }, onchainSqlBusy: { status: "ok" }, buyerRefusals: { status: "ok" }, settleFailures: { status: "ok" }, unsettledReports: { status: "ok" }, unpaidBatches: { status: "ok" }, robinhoodSettler: { status: "ok" }, cashcatQuote: { status: "off" }, lightning: { status: "ok" }, lightningRate: { status: "fresh" }, lightningBalance: { status: "ok" }, subscriptionRenewals: { status: "ok" }, directUpstream: { status: "ok" }, directUpstreamSpend: { status: "ok" }, directUpstreamBalance: { status: "ok" }, creditsRefunds: { status: "ok" }, creditsPurchases: { status: "ok" }, creditsGuards: { status: "ok" }, receiptPostQuantum: { status: "on" }, svmStructure: { status: "observe", alert: "ok" }, cdnOrigin: { status: "ok" }, sanctionsReport: { status: "clear" }, childSafetyReport: { status: "clear" }, unclaimedReport: { status: "ok" }, formInboxSweep: { status: "ok" }, sellerFaults: { status: "ok" }, upstreamCaps: "ok", stockTokenHistory: { status: "ok" }, capDropped: { status: "none" } }, status: HEALTHY_STATUS };
    mkGh(allOpen);
    const r1 = await syncAlarms(ENV, { ...nosleep, maxWrites: 5, probe: { paywallObserved: true, catchUp: { ageMs: 1 } }, fetchStatus: feed(everythingHealthy, everythingHealthy) });
    assert.deepEqual(r1.opened, ["Scheduled check needs review: buyer-wallet"]);
    // The closed-issue read the open needs (reopen window) takes one write's
    // room, the fresh open-issue read before a create another, and the second
    // author's open-issue list read a third.
    assert.equal(r1.closed.length, 1);
    assert.equal(created.length + closed.length, 2, "no more than the cap, the closed-issue and list reads counted");
    assert.equal(r1.deferred.length, allOpen.length - 1);
    const stillOpen = allOpen.filter((x) => !r1.closed.includes(x.title));
    mkGh([...stillOpen, { number: 999, title: "Scheduled check needs review: buyer-wallet" }]);
    const r2 = await syncAlarms(ENV, { ...nosleep, maxWrites: 100, probe: { paywallObserved: true, catchUp: { ageMs: 1 } }, fetchStatus: feed(everythingHealthy, everythingHealthy) });
    assert.deepEqual(r2.opened, [], "the open landed last run and is not repeated");
    // A closeAfterTwoOk alarm's first ok read is a mark (one write), not a close.
    assert.deepEqual(new Set([...r2.closed, ...r2.clearing]), new Set(r1.deferred), "the next run writes exactly what was deferred");
    assert.ok(r2.clearing.every((t) => ALARMS.find((a) => a.title === t)?.closeAfterTwoOk), `only the two-ok alarms are marked (${r2.clearing})`);
  });

  // Words that only heartbeat.yml watched until 2026-10-20. Each maps to
  // page, clear or quiet exactly as that workflow's step does (unknown and
  // absent never page and never close).
  await acheck("each moved gateway-status word maps to page, clear or quiet", async () => {
    const cases = [
      ["Scheduled check needs review: solana-buyer-wallet", "upstreamBuyerSvm", ["low"], ["ok"]],
      ["Scheduled check needs review: contained-turns", "containedTurns", ["repeating"], ["ok"]],
      // Listings of many distinct origins failing to read inside the window (src/x402-index.js).
      ["Scheduled check needs review: seller-listings", "brokenListings", ["widespread"], ["ok"]],
      ["Scheduled check needs review: stellar-fee-account", "stellarFacilitator", ["low"], ["ok"]],
      ["Scheduled check needs review: upstream-call-budget", "upstreamBudgets", ["elevated"], ["ok"]],
      ["Scheduled check needs review: upstream-ceiling", "upstreamHardCaps", ["capped"], ["ok"]],
      ["Scheduled check needs review: post-data-spend", "xDataSpend", ["over", "capped"], ["ok", "off"]],
      ["Scheduled check needs review: router-spend", "routerSpendWindow", ["over", "capped"], ["ok", "off"]],
      ["Scheduled check needs review: state-database", "stateDb", ["degraded"], ["on"]],
      ["Scheduled check needs review: screening-lists", "sanctions", ["stale", "unloaded"], ["ok"]],
      ["Scheduled check needs review: payment-party-screen", "sanctionsScreen", ["stale", "missing"], ["fresh"]],
      ["Scheduled check needs review: transactional-email", "email", ["exhausted", "failing"], ["ok"]],
      ["Scheduled check needs review: credits-guards", "creditsGuards", ["attention"], ["ok"]],
      ["Scheduled check needs review: cost-table", "upstreamCosts", ["missing", "partial"], ["ok"]],
      // The second signature on kept receipts (src/receipt-post-quantum.js).
      ["Scheduled check needs review: receipt-second-signature", "receiptPostQuantum", ["attention"], ["on", "off", "verify-only"]],
      // A sanctions event that needs a report and is not marked filed (src/sanctions-events.js).
      ["Scheduled check needs review: sanctions-report", "sanctionsReport", ["due", "attention"], ["clear"]],
      // A child-safety event awaiting review (src/child-safety-events.js).
      ["Scheduled check needs review: child-safety-report", "childSafetyReport", ["pending", "due"], ["clear"]],
      // Owed refunds the unclaimed-property report lists, not yet remitted (src/refund-dormancy.js).
      ["Scheduled check needs review: unclaimed-report", "unclaimedReport", ["due", "overdue"], ["ok"]],
      // One outside seller's failures reaching several buyers (operator view only, src/tool-failure-monitor.js).
      ["Scheduled check needs review: seller-faults", "sellerFaults", ["spreading"], ["ok"]],
      // The stock token swap reader (src/stock-swap-reader.js): stalled pages; behind (backfilling, still advancing) clears.
      ["Scheduled check needs review: stock-history-reader", "stockTokenHistory", ["stalled"], ["ok", "behind"]],
      // A paying buyer refused by the settle breaker (src/gateway-settle-breaker.js).
      ["Scheduled check needs review: buyer-refusals", "buyerRefusals", ["refusing"], ["ok"]],
      // Distinct buyers' /v1 payments failing to settle (an alarm only, src/gateway-settle-breaker.js).
      ["Scheduled check needs review: settle-failures", "settleFailures", ["burst"], ["ok"]],
      // Report runs served and then unsettled (an alarm only, src/composite-spend-guard.js).
      ["Scheduled check needs review: unsettled-reports", "unsettledReports", ["burst"], ["ok"]],
      // Batches run and not paid for over a day (an alarm only, src/gateway-settle-breaker.js).
      ["Scheduled check needs review: unpaid-batches", "unpaidBatches", ["burst"], ["ok"]],
      // The direct upstream (src/gateway-direct-pricebook.js); starting does neither.
      ["Scheduled check needs review: direct-upstream", "directUpstream", ["degraded"], ["ok", "off"]],
      // The direct upstream's day spend and its balance (alarms only, src/direct-upstream-spend.js).
      ["Scheduled check needs review: direct-upstream-spend", "directUpstreamSpend", ["high"], ["ok", "off"]],
      ["Scheduled check needs review: direct-upstream-balance", "directUpstreamBalance", ["exhausted"], ["ok", "off"]],
      // A seller's record differing from its own documents on two checks in a row (src/seller-eye.js).
      ["Scheduled check needs review: seller-eye", "sellerEye", ["attention"], ["ok", "off"]],
      // Few or no slots left for sellers that register themselves (src/x402-index.js submissionSlotsStatus).
      ["Scheduled check needs review: submission-slots", "submissionSlots", ["low", "full"], ["ok"]],
      // A configured payment network out of the offer because no facilitator confirms it now (src/rail-watch.js).
      ["Scheduled check needs review: payment-rail-watch", "railWatch", ["dropped"], ["ok", "off"]],
      ["Scheduled check needs review: payment-options-withheld", "acceptsWithheld", ["withheld"], ["none", "off"]],
    ];
    for (const [T, field, bad, good] of cases) {
      assert.ok(ALARMS.some((a) => a.title === T), `the Worker has "${T}"`);
      for (const w of bad) assert.equal(judge({ gateway: { [field]: { status: w } } })[T], "bad", `${field}=${w}`);
      for (const w of good) assert.equal(judge({ gateway: { [field]: { status: w } } })[T], "good", `${field}=${w}`);
      for (const w of ["unknown", "something-new"]) assert.equal(judge({ gateway: { [field]: { status: w } } })[T], "quiet", `${field}=${w}`);
      assert.equal(judge({ gateway: {} })[T], "quiet", `${field} absent`);
    }
    // The Solana structure check pages on its alert word, never on its mode.
    const S = "Scheduled check needs review: solana-structure-check";
    assert.ok(ALARMS.some((a) => a.title === S), `the Worker has "${S}"`);
    assert.equal(judge({ gateway: { svmStructure: { status: "observe", alert: "disagreed" } } })[S], "bad", "svmStructure.alert=disagreed");
    for (const status of ["off", "observe", "refuse"]) assert.equal(judge({ gateway: { svmStructure: { status, alert: "ok" } } })[S], "good", `svmStructure ${status}, alert=ok`);
    assert.equal(judge({ gateway: { svmStructure: { status: "unknown" } } })[S], "quiet", "svmStructure unknown");
    assert.equal(judge({ gateway: {} })[S], "quiet", "svmStructure absent");
    for (const T of [S, "Scheduled check needs review: receipt-second-signature"]) assert.doesNotMatch(ALARMS.find((a) => a.title === T).body({ gateway: {} }), /\d/, `${T}: fixed text, no figure`);
    // A new process's balance word reads starting: a deploy never closes the issue.
    assert.equal(judge({ gateway: { directUpstreamBalance: { status: "starting" } } })["Scheduled check needs review: direct-upstream-balance"], "quiet", "directUpstreamBalance=starting");
    const D = "Scheduled check needs review: payment-reconciliation";
    assert.equal(judge({ gateway: { mppReconcile: { status: "mismatch" } } })[D], "bad");
    assert.equal(judge({ gateway: { mppReconcile: { status: "ok" } } })[D], "good");
    assert.equal(judge({ gateway: { mppReconcile: { status: "unknown" } } })[D], "quiet");
    const C = "Scheduled check needs review: payment-call-outcome";
    assert.equal(judge({ gateway: { mppReconcile: { chargedFailedStatus: "charged_failed" } } })[C], "bad");
    assert.equal(judge({ gateway: { mppReconcile: { chargedFailedStatus: "ok" } } })[C], "good");
    assert.equal(judge({ gateway: { mppReconcile: { chargedFailedStatus: "unknown" } } })[C], "quiet");
    // The reconciler's own run word: stale pages, ok and off clear, and a
    // build without the word (or one that never ran) does neither.
    const R = "Scheduled check needs review: payment-reconciliation-run";
    assert.equal(judge({ gateway: { mppReconcile: { status: "unknown", stale: true, run: "stale" } } })[R], "bad");
    assert.equal(judge({ gateway: { mppReconcile: { status: "ok", run: "ok" } } })[R], "good");
    assert.equal(judge({ gateway: { mppReconcile: { status: "unknown", stale: true, run: "off" } } })[R], "good");
    assert.equal(judge({ gateway: { mppReconcile: { status: "unknown", stale: true, run: "unknown" } } })[R], "quiet");
    assert.equal(judge({ gateway: { mppReconcile: { status: "unknown", stale: true } } })[R], "quiet", "an older build publishes no run word");
    assert.equal(judge({ gateway: {} })[R], "quiet");
    assert.doesNotMatch(ALARMS.find((a) => a.title === R).body({}), /\d/, "fixed text, no figure");
  });

  await acheck("issue bodies of the moved words echo only known words", async () => {
    const body = (T, gateway) => ALARMS.find((a) => a.title === T).body({ gateway });
    assert.match(body("Scheduled check needs review: screening-lists", { sanctions: { status: "<x>" } }), /reads stale on/);
    assert.match(body("Scheduled check needs review: payment-party-screen", { sanctionsScreen: { status: "missing" } }), /reads missing on/);
    assert.match(body("Scheduled check needs review: transactional-email", { email: { status: "<x>" } }), /email\.status=exhausted\./);
    assert.match(body("Scheduled check needs review: cost-table", { upstreamCosts: { status: "partial" } }), /upstreamCosts\.status=partial\./);
    const br = body("Scheduled check needs review: buyer-refusals", { buyerRefusals: { status: "<x>", refusalsWindow: 7 } });
    assert.match(br, /buyerRefusals\.status=refusing\./);
    assert.match(br, /\/__operator\/tool-failures\.json/);
    assert.doesNotMatch(br, /\b7\b|0x|<x>/, "the body carries the word and the operator endpoint, never a count or an address");
    const sf = body("Scheduled check needs review: settle-failures", { settleFailures: { status: "<x>", buyersInWindow: 7 } });
    assert.match(sf, /settleFailures\.status=burst\./);
    assert.match(sf, /No request is refused for it/);
    assert.doesNotMatch(sf, /\b7\b|0x|<x>/, "the body carries the word and the operator read, never a count or an address");
    const ur = body("Scheduled check needs review: unsettled-reports", { unsettledReports: { status: "<x>", unsettledInWindow: 7 } });
    assert.match(ur, /unsettledReports\.status=burst\./);
    assert.match(ur, /No request is refused for it/);
    assert.doesNotMatch(ur, /\b7\b|0x|<x>/, "the body carries the word and the operator read, never a count or an address");
    const ub = body("Scheduled check needs review: unpaid-batches", { unpaidBatches: { status: "<x>", usd: 7 } });
    assert.match(ub, /unpaidBatches\.status=burst\./);
    assert.match(ub, /No request is refused for it/);
    assert.doesNotMatch(ub, /\b7\b|0x|<x>/, "the body carries the word and the operator read, never a figure");
    const rec = body("Scheduled check needs review: payment-reconciliation", { mppReconcile: { status: "mismatch", day: "2026-10-14", categories: { paid_unrecorded: "mismatch", served_unpaid: "ok", "<b>": "mismatch" } } });
    assert.match(rec, /for 2026-10-14 found/);
    assert.match(rec, /categories: paid_unrecorded\)/);
    assert.match(body("Scheduled check needs review: payment-reconciliation", { mppReconcile: { day: "<script>" } }), /for the latest day found/);
  });

  // window7d: the seven days ending at the latest reconciled day. A day's
  // own alarm closes when the next day reads ok; this keeps an unresolved
  // mismatch visible while it is still in the window.
  const WIN = "Scheduled check needs review: payment-reconciliation-window";
  await acheck("window7d: mismatch pages only while the latest day reads ok", async () => {
    const j = (r) => judge({ gateway: { mppReconcile: r } })[WIN];
    assert.equal(j({ status: "ok", window7d: "mismatch" }), "bad");
    assert.equal(j({ status: "mismatch", window7d: "mismatch" }), "quiet", "the daily alarm owns a mismatched day: one event, one page");
    assert.equal(j({ status: "unknown", window7d: "mismatch" }), "quiet", "a stale or unread day says nothing about the window's age");
    assert.equal(j({ status: "ok", window7d: "ok" }), "good");
    assert.equal(j({ status: "mismatch", window7d: "ok" }), "good");
    assert.equal(j({ status: "ok", window7d: "unknown" }), "quiet");
    assert.equal(judge({ gateway: {} })[WIN], "quiet");
  });
  await acheck("window7d: a mismatch confirmed by a second read opens one issue; one read alone opens nothing", async () => {
    const win = withGateway({ mppReconcile: { status: "ok", day: "2026-10-19", window7d: "mismatch", chargedFailedStatus: "ok" } });
    mkGh();
    const r = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(win, win) });
    assert.deepEqual(r.opened, [WIN]);
    assert.match(created[0].body, /^A scheduled check reported a result that needs review\. Observed by the status probe at /);
    assert.doesNotMatch(created[0].body, /2026-10-19|__operator/);
    const detail = ALARMS.find((x) => x.title === WIN).body(win);
    assert.match(detail, /latest day \(2026-10-19\) reads ok/);
    assert.match(detail, /\/__operator\/mpp-reconcile\.json/);
    mkGh();
    const r2 = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(win, withGateway({ mppReconcile: { status: "unknown", window7d: "unknown" } })) });
    assert.deepEqual(r2.opened, []);
    mkGh([{ number: 41, title: WIN }]);
    const r3 = await syncAlarms(ENV, { ...nosleep, fetchStatus: feed(withGateway({ mppReconcile: { status: "ok", window7d: "ok", chargedFailedStatus: "ok", run: "ok" } })) });
    assert.deepEqual(r3.closed, [WIN]);
  });

  // The class guard: a heartbeat.yml step that reads a word on the public
  // /api/gateway-status must also be a Worker alarm, so a new word cannot
  // again be watched only by a schedule GitHub delivers hours late.
  await acheck("every heartbeat.yml step that reads /api/gateway-status is also a Worker alarm", async () => {
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const steps = yml.split("\n      - name: ").slice(1);
    const titles = new Set(ALARMS.map((a) => a.title));
    let n = 0;
    for (const s of steps) {
      if (!s.includes("/api/gateway-status")) continue;
      for (const m of s.matchAll(/(?<![A-Z_])TITLE2?="([^"]+)"/g)) { n++; assert.ok(titles.has(m[1]), `heartbeat-only alarm: "${m[1]}"`); }
    }
    assert.ok(n >= 25, `found only ${n} gateway-status titles in heartbeat.yml`);
  });

  // An alarm both observers open reads the same in each: what a refused call
  // costs the buyer is said in the same words, in US spelling.
  await acheck("a pager body the Worker and heartbeat.yml both write says the charge in the same words", async () => {
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const steps = yml.split("\n      - name: ").slice(1);
    const pairs = [
      ["Scheduled check needs review: gateway-credits", "we answer 502, settlement is canceled, so x402 buyers are NOT charged"],
      ["Scheduled check needs review: upstream-ceiling", "answer 503 (not charged on x402) until 00:00 UTC"],
      ["Scheduled check needs review: post-data-spend", "was refused 503 (not charged on x402) within the last hour"],
    ];
    for (const [title, words] of pairs) {
      const alarm = ALARMS.find((x) => x.title === title);
      assert.ok(alarm, `the Worker has no alarm titled "${title}"`);
      const step = steps.find((s) => s.includes(`TITLE="${title}"`));
      assert.ok(step, `heartbeat.yml has no step titled "${title}"`);
      assert.ok(alarm.body({ gateway: {} }).includes(words), `the Worker's "${title}" body does not say: ${words}`);
      assert.ok(!step.includes(words), `heartbeat.yml's "${title}" issue is the fixed text and does not say: ${words}`);
    }
    const worker = await readFile(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
    for (const [name, text] of [["worker", worker], ["heartbeat.yml", yml]]) {
      assert.doesNotMatch(text, /not settled on x402|settlement is cancelled/, `${name} states the charge in other words than its twin`);
    }
  });

  await acheck("the Postgres body names what the leads database still carries, not the retired waitlist", async () => {
    const b = ALARMS.find((a) => a.title === "Scheduled check needs review: analytics-store").body({ gateway: { databases: { leads: { status: "unreachable" }, analytics: { status: "<x>" } } } });
    assert.doesNotMatch(b, /tollbooth/i);
    assert.match(b, /leads=unreachable, analytics=unknown/);
  });

  await acheck("every alarm title also exists in the GitHub workflow that raises it, so the two never fork", async () => {
    const yml = (await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8"))
      + (await readFile(new URL("../.github/workflows/charged-failure-alert.yml", import.meta.url), "utf8"));
    // The catch-up's clock is the Worker's alone: it pages when GitHub's schedules have stopped.
    for (const a of ALARMS.filter((x) => x.title !== "Scheduled check needs review: scheduled-runs-clock")) assert.ok(yml.includes(a.title), `no workflow has "${a.title}"`);
    const { DOWN_TITLE } = await import("../workers/status-probe/src/index.js");
    assert.ok(yml.includes(DOWN_TITLE), `heartbeat.yml has no "${DOWN_TITLE}"`);
  });

  await acheck("EVM chains wallet: low pages, ok and off clear; unreadable pages only after an hour", async () => {
    const { judge } = await import("../workers/status-probe/src/index.js");
    const LOW = "Scheduled check needs review: evm-buyer-wallets", UNR = "Scheduled check needs review: evm-buyer-wallets-read";
    const j = (e) => judge({ gateway: { upstreamBuyerEvm: e } });
    assert.equal(j({ status: "low" })[LOW], "bad");
    assert.equal(j({ status: "ok" })[LOW], "good");
    assert.equal(j({ status: "off" })[LOW], "good");
    assert.equal(j({ status: "unknown", unknownForMinutes: 500 })[LOW], "quiet");
    assert.equal(j({ status: "unknown", unknownForMinutes: 59 })[UNR], "quiet");
    assert.equal(j({ status: "unknown", unknownForMinutes: 60 })[UNR], "bad");
    assert.equal(j({ status: "off" })[UNR], "good");
    assert.equal(j({ status: "low" })[UNR], "good");
    assert.equal(judge({ gateway: {} })[UNR], "quiet");
    assert.equal(judge({ gateway: {} })[LOW], "quiet");
  });

  await acheck("charged failures: recent pages, ok clears, unknown or absent does neither", async () => {
    const { judge } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: charged-failure";
    assert.equal(judge({ gateway: { chargedFailures: { status: "recent" } } })[T], "bad");
    assert.equal(judge({ gateway: { chargedFailures: { status: "ok" } } })[T], "good");
    assert.equal(judge({ gateway: { chargedFailures: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
  });

  await acheck("credits top-up: attention and missing page, ok and off clear, unknown or absent does neither; the body carries no word from the response", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: credits-top-up";
    const j = (status) => judge({ gateway: { creditsPurchases: { status } } })[T];
    assert.equal(j("attention"), "bad");
    assert.equal(j("missing"), "bad");
    assert.equal(j("ok"), "good");
    assert.equal(j("off"), "good");
    assert.equal(j("unknown"), "quiet");
    assert.equal(j("anything else"), "quiet");
    // The word is absent while the switch is off: the alarm never opens from a server that does not sell.
    assert.equal(judge({ gateway: {} })[T], "quiet");
    const a = ALARMS.find((x) => x.title === T);
    const body = a.body({ gateway: { creditsPurchases: { status: "attention", note: "0x1111111111111111111111111111111111111111 INJECTED" } } });
    assert.ok(!/INJECTED|0x1111/.test(body), "the body is fixed text");
    assert.match(body, /\/__operator\/credits-purchases\.json/);
    assert.match(body, /by hand/);
    assert.ok(!/\u2014/.test(body), "no em dash");
  });

  await acheck("refunds owed: owed, aging and stuck page, ok clears, unknown or absent does neither; body echoes only known words", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: refunds";
    assert.equal(judge({ gateway: { refundsOwed: { status: "owed" } } })[T], "bad");
    assert.equal(judge({ gateway: { refundsOwed: { status: "aging" } } })[T], "bad");
    assert.equal(judge({ gateway: { refundsOwed: { status: "stuck" } } })[T], "bad");
    assert.equal(judge({ gateway: { refundsOwed: { status: "ok" } } })[T], "good");
    assert.equal(judge({ gateway: { refundsOwed: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
    const a = ALARMS.find((x) => x.title === T);
    assert.match(a.body({ gateway: { refundsOwed: { status: "stuck" } } }), /refundsOwed\.status=stuck/);
    // An unexpected word is never echoed: the body names only a known word.
    assert.match(a.body({ gateway: { refundsOwed: { status: "<b>x</b>" } } }), /refundsOwed\.status=owed\./);
    const owedBody = a.body({ gateway: { refundsOwed: { status: "owed" } } });
    assert.match(owedBody, /refundsOwed\.status=owed\./);
    assert.match(owedBody, /actions\/workflows\/refund\.yml/);
    assert.match(owedBody, /dry run first, then live/);
    assert.match(owedBody, /human-checkout\.json/, "an owed card refund is read on the report store's operator list");
    assert.doesNotMatch(owedBody, /0x[0-9a-fA-F]{40}|\$\d/);
  });

  await acheck("outbound destinations: burst pages, ok and new clear, unknown or absent does neither; body never carries a word from the response", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: outbound-payments";
    assert.equal(judge({ gateway: { outboundDestinations: { status: "burst" } } })[T], "bad");
    assert.equal(judge({ gateway: { outboundDestinations: { status: "ok" } } })[T], "good");
    assert.equal(judge({ gateway: { outboundDestinations: { status: "new" } } })[T], "good", "a first buy from a newly proven seller is expected, never a page");
    assert.equal(judge({ gateway: { outboundDestinations: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: { outboundDestinations: { status: "<b>x</b>" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
    const a = ALARMS.find((x) => x.title === T);
    const body = a.body({ gateway: { outboundDestinations: { status: "<b>x</b>" } } });
    assert.match(body, /outboundDestinations\.status=burst/);
    assert.doesNotMatch(body, /<b>/, "the body is fixed text, never an echo of the response");
    assert.match(body, /\/__operator\/outbound-destinations\.json/, "it points at the operator listing, the only place an address is read");
    assert.doesNotMatch(body, /0x[0-9a-f]{40}/i, "no address in the alarm text");
  });

  await acheck("ledger dead-letter: stuck and local page, none and off clear, pending and unknown do neither", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: ledger-rows";
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "stuck" } } })[T], "bad");
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "local" } } })[T], "bad");
    const a = ALARMS.find((x) => x.title === T);
    assert.match(a.body({ gateway: { ledgerDeadLetter: { status: "local" } } }), /ledgerDeadLetter\.status=local\./);
    // An unexpected word is never echoed.
    assert.match(a.body({ gateway: { ledgerDeadLetter: { status: "<b>x</b>" } } }), /ledgerDeadLetter\.status=stuck\./);
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "none" } } })[T], "good");
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "off" } } })[T], "good");
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "pending" } } })[T], "quiet");
    assert.equal(judge({ gateway: { ledgerDeadLetter: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
  });

  await acheck("ledger dead-letter: the worker's and heartbeat.yml's issue bodies name all six journals and their log lines", async () => {
    const { ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: ledger-rows";
    const worker = ALARMS.find((x) => x.title === T).body({ gateway: { ledgerDeadLetter: { status: "stuck" } } });
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const step = yml.slice(yml.indexOf(`TITLE="${T}"`), yml.indexOf("gh issue close", yml.indexOf(`TITLE="${T}"`)));
    assert.ok(step.length > 0, "heartbeat.yml has the dead-letter step");
    assert.ok(step.includes(OPENER_CALL) && !step.includes("gh issue create"), "heartbeat.yml posts the fixed text (through the shared opener)");
    for (const [name, text] of [["worker", worker]]) {
      assert.ok(text.includes("a sale, a refund debt, a card report's final record, a subscription record, a decide write or an outbound payment record"), `${name} names the six journals`);
      assert.ok(text.includes("Each journal's replay retries on a timer"), `${name} says each replay retries on a timer`);
      for (const tag of ["[sales-ledger]", "[refund-ledger]", "[human-checkout]", "[subscriptions]", "[decide]", "[outbound-ledger]"]) assert.ok(text.includes(tag), `${name} lists the ${tag} log lines`);
      assert.ok(text.includes("counts per journal"), `${name} says the operator view has the counts per journal`);
    }
  });

  await acheck("redis persistence: off and degraded page, on clears, unknown and absent do neither; body echoes only known words", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: store-persistence";
    assert.equal(judge({ gateway: { redisPersistence: { status: "off" } } })[T], "bad");
    assert.equal(judge({ gateway: { redisPersistence: { status: "degraded" } } })[T], "bad");
    assert.equal(judge({ gateway: { redisPersistence: { status: "on" } } })[T], "good");
    assert.equal(judge({ gateway: { redisPersistence: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
    assert.equal(judge(HEALTHY)[T], "quiet", "a gateway without the field (an older build) changes nothing");
    const a = ALARMS.find((x) => x.title === T);
    assert.match(a.body({ gateway: { redisPersistence: { status: "degraded" } } }), /redisPersistence\.status=degraded\./);
    // An unexpected word is never echoed.
    assert.match(a.body({ gateway: { redisPersistence: { status: "<b>x</b>" } } }), /redisPersistence\.status=off\./);
    const yml = await readFile(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
    const step = yml.slice(yml.indexOf(`TITLE="${T}"`), yml.indexOf("gh issue close", yml.indexOf(`TITLE="${T}"`)));
    assert.ok(step.length > 0, "heartbeat.yml has the Redis persistence step");
    assert.ok(step.includes(OPENER_CALL) && !step.includes("gh issue create"), "heartbeat.yml posts the fixed text (through the shared opener)");
    for (const [name, text] of [["worker", a.body({ gateway: { redisPersistence: { status: "off" } } })]]) {
      assert.ok(text.includes("--appendonly yes --appendfsync everysec"), `${name} names the start command`);
      assert.ok(text.includes("INFO persistence"), `${name} says to read INFO persistence`);
      assert.ok(text.includes("LEDGER_JOURNAL_REDIS has no effect until it reads on"), `${name} says the journals stay on local disk`);
      assert.ok(text.includes("Auto-closes when the word is on"), `${name} says when it closes`);
    }
  });

  await acheck("offsite backup: held, failed, stale, unencrypted, unconfigured, not-expiring and unproven page, ok clears, off and unknown do neither; body echoes only known words", async () => {
    const { judge, ALARMS } = await import("../workers/status-probe/src/index.js");
    const T = "Scheduled check needs review: offsite-backup";
    for (const w of ["held", "failed", "stale", "unencrypted", "unconfigured", "not-expiring", "unproven"]) assert.equal(judge({ gateway: { backup: { status: w } } })[T], "bad", w);
    assert.equal(judge({ gateway: { backup: { status: "ok" } } })[T], "good");
    assert.equal(judge({ gateway: { backup: { status: "off" } } })[T], "quiet");
    assert.equal(judge({ gateway: { backup: { status: "unknown" } } })[T], "quiet");
    assert.equal(judge({ gateway: {} })[T], "quiet");
    const a = ALARMS.find((x) => x.title === T);
    assert.match(a.body({ gateway: { backup: { status: "held" } } }), /backup\.status=held\./);
    assert.match(a.body({ gateway: { backup: { status: "unconfigured" } } }), /backup\.status=unconfigured\.[\s\S]*- unconfigured: the BACKUP_S3_\* bucket variables are unset in production/);
    assert.match(a.body({ gateway: { backup: { status: "not-expiring" } } }), /backup\.status=not-expiring\.[\s\S]*- not-expiring: a night older than the retention period/);
    assert.match(a.body({ gateway: { backup: { status: "<b>x</b>" } } }), /backup\.status=unknown\./);
  });

  await acheck("production DOWN: opens only after the confirm reads also fail; a blip opens nothing; recovery closes", async () => {
    const { syncOutage, DOWN_TITLE } = await import("../workers/status-probe/src/index.js");
    mkGh([]);
    let reads = 0;
    const r1 = await syncOutage(ENV, { apiFailed: true, detail: "api(health 503)", sleep: async () => {}, healthRead: async () => { reads++; return false; } });
    assert.equal(r1.action, "opened");
    assert.equal(reads, 2, "two confirm reads before opening");
    assert.equal(created.length, 1);
    mkGh([]);
    const r2 = await syncOutage(ENV, { apiFailed: true, sleep: async () => {}, healthRead: async () => true });
    assert.equal(r2.action, "none", "a deploy blip that answers on a confirm read opens nothing");
    assert.equal(created.length, 0);
    mkGh([{ number: 5, title: DOWN_TITLE }]);
    const r3 = await syncOutage(ENV, { apiFailed: false, sleep: async () => {} });
    assert.equal(r3.action, "closed");
    mkGh([{ number: 5, title: DOWN_TITLE }]);
    const r4 = await syncOutage(ENV, { apiFailed: true, sleep: async () => {}, healthRead: async () => false });
    assert.equal(r4.action, "none", "an open outage issue is not duplicated");
  });

  globalThis.fetch = realFetch;
}

// --- the deploy workflow ---------------------------------------------------
// Nothing deployed this Worker for a month: CI tested workers/status-probe on
// every push and no step shipped it, so on 2026-08-30 the live code was from
// 07-29 with three merged commits behind it. A deploy step fixes that instance;
// what rots is the step itself, so pin the two properties that make it worth
// having - it fails loudly with no credential, and it proves the deploy against
// the RUNNING Worker rather than trusting wrangler's exit code.
{
  const wf = await readFile(new URL("../.github/workflows/deploy-status-probe.yml", import.meta.url), "utf8");
  const acheck = (name, cond) => {
    if (cond) { console.log(`  ok   ${name}`); }
    else { failures++; console.log(`  FAIL ${name}`); }
  };
  acheck("it deploys on a push to main that touches the worker", /branches:\s*\[main\]/.test(wf) && /workers\/status-probe\/\*\*/.test(wf));
  acheck("a missing CLOUDFLARE_API_TOKEN FAILS the run, never a silent pass", /::error::CLOUDFLARE_API_TOKEN is not set/.test(wf) && /exit 1/.test(wf));
  acheck("the sha is injected so the running Worker can be asked what it is", /--var BUILD_SHA:/.test(wf));
  acheck("the deploy is verified against the live Worker, not wrangler's exit code", /\/run/.test(wf) && /\.recorded == true/.test(wf));
  // It must POLL for propagation (Cloudflare's edge lags a deploy by seconds)
  // but still FAIL if the new build never arrives: "deployed but not serving"
  // is the state this check exists to catch.
  acheck("and the verify requires the reported build to BE the deployed sha", /still reports build \$BUILD, not \$GITHUB_SHA/.test(wf));
  acheck("it polls for edge propagation rather than reading once", /edge still serving/.test(wf) && /for i in \$\(seq 1 20\)/.test(wf));
  acheck("a daily drift check exists and can page", /schedule:/.test(wf) && /TITLE="Scheduled check needs review: status-probe-build"/.test(wf));
  acheck("an unreadable Worker is 'unknown', never reported as drift", /state=unknown/.test(wf));
  acheck("the drift issue auto-closes on recovery", /gh issue close/.test(wf));
  // The Worker has to actually serve the identity the workflow reads.
  const src = await readFile(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
  acheck("the Worker serves /version with its BUILD_SHA", /"\/version"/.test(src) && /env\.BUILD_SHA/.test(src));
  acheck("the deploy pins wrangler to an exact version", /npx --yes wrangler@\d+\.\d+\.\d+ deploy/.test(wf) && !/wrangler@\d+ /.test(wf));
}

{
  // Manual triggers: STATUS_PROBE_TOKEN only, compared in constant time.
  const mod = await import("../workers/status-probe/src/index.js");
  const { tokenEquals, probeToken } = mod;
  const worker = mod.default;
  check("tokenEquals: equal matches; a differing byte, a different length, or an empty expected token does not", () => {
    assert.equal(tokenEquals("abcdef", "abcdef"), true);
    assert.equal(tokenEquals("abcdeF", "abcdef"), false);
    assert.equal(tokenEquals("abcdefg", "abcdef"), false);
    assert.equal(tokenEquals("", ""), false);
    assert.equal(tokenEquals(null, "abcdef"), false);
  });
  check("probeToken reads STATUS_PROBE_TOKEN only, never the root operator token", () => {
    assert.equal(probeToken({ OPERATOR_TOKEN: "root" }), "");
    assert.equal(probeToken({ STATUS_PROBE_TOKEN: "narrow", OPERATOR_TOKEN: "root" }), "narrow");
  });
  const env = { STATUS_PROBE_TOKEN: "narrow-token", OPERATOR_TOKEN: "root-token" };
  for (const path of ["/run", "/verify"]) {
    const wrong = await worker.fetch(new Request(`https://w.test${path}`, { method: "POST", headers: { "X-Operator-Token": "narrow-tokeX" } }), env);
    const root = await worker.fetch(new Request(`https://w.test${path}`, { method: "POST", headers: { "X-Operator-Token": "root-token" } }), env);
    const none = await worker.fetch(new Request(`https://w.test${path}`, { method: "POST" }), env);
    check(`${path}: a wrong token, the root operator token, or none is 401`, () => {
      assert.equal(wrong.status, 401); assert.equal(root.status, 401); assert.equal(none.status, 401);
    });
  }
  const verifyOk = await worker.fetch(new Request("https://w.test/verify", { method: "POST", headers: { "X-Operator-Token": "narrow-token" } }), { STATUS_PROBE_TOKEN: "narrow-token" });
  check("/verify: the right token passes the gate (control)", () => {
    assert.equal(verifyOk.status, 200);
  });
  const src = await readFile(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
  check("no direct !== compare against the trigger token remains", () => {
    assert.ok(!/get\("X-Operator-Token"\) !== want/.test(src));
  });
}

// --- Paywall not observed ---------------------------------------------------
// A caller spending the unpaid-quote budget from the Worker's address keeps
// every paywall read unobserved. Driven through run() against a production
// stub whose status store works like the real one: an observed run records a
// paywall row, and /api/status reports the newest row's age. Five-minute runs:
// two unobserved in a row do not page, the third pages once, a fourth does not
// page again, and the next observed read closes it.
{
  const { ALARMS, PAYWALL_UNOBSERVED_TITLE: T, PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS, PROBE_CADENCE_MS, judge } = await import("../workers/status-probe/src/index.js");
  check("the paywall alarm pages after three unobserved runs at the five-minute cadence", () => {
    assert.equal(T, "Scheduled check needs review: paywall-read");
    assert.equal(PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS, 3);
    assert.equal(PROBE_CADENCE_MS, 5 * 60_000);
    assert.ok(ALARMS.some((a) => a.title === T));
  });
  const budget429 = () => Response.json({ ok: false, error: "rate-limited", reason: "unpaid-quote-budget", retryAfterSeconds: 1800 }, { status: 429, headers: { "retry-after": "1800" } });
  let clock = 0;            // the stub's own minutes clock
  let lastPaywallTs = null; // the store's newest paywall row
  let blind = false;
  let issues = [];          // open issues by title
  let created = [], closedNums = [];
  stub({ extract: () => (blind ? budget429() : new Response("", { status: 402, headers: { "payment-required": offer(["eip155:8453"]) } })) });
  const prodStub = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/status/probe")) {
      const b = JSON.parse(init.body);
      if (b.components && "paywall" in b.components) lastPaywallTs = clock;
      return new Response("{}", { status: 200 });
    }
    if (u.endsWith("/api/gateway-status")) return Response.json({ status: "ok" });
    if (u.endsWith("/api/status")) return Response.json({ components: lastPaywallTs == null ? [] : [{ key: "paywall", current: { state: "operational", ageMs: clock - lastPaywallTs } }] });
    if (u === "https://api.github.com/user") return Response.json({ login: "probe-bot" });
    if (u.includes("/issues?state=open")) return Response.json(issues.map((x) => ({ number: x.number, title: x.title, body: "", user: { login: "probe-bot" } })));
    if (u.endsWith("/issues") && init.method === "POST") {
      const t = JSON.parse(init.body).title; const number = 500 + created.length;
      created.push(t); issues.push({ number, title: t });
      return Response.json({ number }, { status: 201 });
    }
    const m = u.match(/\/issues\/(\d+)$/);
    if (m && init.method === "PATCH" && JSON.parse(init.body).state === "closed") {
      closedNums.push(Number(m[1])); issues = issues.filter((x) => x.number !== Number(m[1]));
      return Response.json({});
    }
    if (new URL(u).hostname === "api.github.com") return new Response("{}", { status: 200 });
    return prodStub(url, init);
  };
  const ENV = { PROD, STATUS_PROBE_TOKEN: TOKEN, GITHUB_ISSUES_TOKEN: "t" };
  const tick = async (isBlind) => { blind = isBlind; const out = await run(ENV, { sleep: async () => {} }); clock += PROBE_CADENCE_MS; return out; };
  const pages = () => created.filter((t) => t === T).length;
  const r0 = await tick(false);
  const r1 = await tick(true);
  const r2 = await tick(true);
  check("one and two unobserved runs in a row: no page", () => {
    assert.equal(r0.paywall.observed, true);
    assert.equal(r1.paywall.observed, false);
    assert.equal(r2.paywall.observed, false);
    assert.equal(pages(), 0, `created ${created.join(", ")}`);
  });
  const r3 = await tick(true);
  check("three unobserved runs in a row: one page, under its own title", () => {
    assert.equal(pages(), 1);
    assert.deepEqual(r3.alarms.opened, [T]);
  });
  await tick(true);
  check("a fourth unobserved run: no second page", () => assert.equal(pages(), 1));
  const r5 = await tick(false);
  check("the next observed read closes it", () => {
    assert.deepEqual(r5.alarms.closed, [T]);
    assert.equal(issues.some((x) => x.title === T), false);
  });
  // The verdict on its own: observed is good, no probe facts or no paywall
  // row is quiet, never a page.
  check("the verdict: observed good; unobserved under three runs, no row, or no probe facts quiet", () => {
    const st = (ageMs) => ({ components: [{ key: "paywall", current: { ageMs } }] });
    assert.equal(judge({ status: st(0), probe: { paywallObserved: true } })[T], "good");
    assert.equal(judge({ status: st(10 * 60_000), probe: { paywallObserved: false } })[T], "quiet");
    assert.equal(judge({ status: st(15 * 60_000), probe: { paywallObserved: false } })[T], "bad");
    assert.equal(judge({ status: { components: [] }, probe: { paywallObserved: false } })[T], "quiet");
    assert.equal(judge({ status: null, probe: { paywallObserved: false } })[T], "quiet");
    assert.equal(judge({ status: st(60 * 60_000) })[T], "quiet");
  });
  // The paywall's age is its newest row from ANY observer: /api/status names
  // an outage row as current over a fresher operational one, so a stale
  // outage from another observer beside a fresh operational read is not
  // "unobserved", and the page names the newest row's age.
  check("the verdict reads the newest of the paywall's sources, not current's row", () => {
    const both = (outageAge, upAge) => ({ components: [{ key: "paywall", current: { state: "outage", ageMs: outageAge, source: "heartbeat", sources: [{ source: "status-worker", state: "operational", ageMs: upAge }, { source: "heartbeat", state: "outage", ageMs: outageAge }] } }] });
    assert.equal(judge({ status: both(40 * 60_000, 2 * 60_000), probe: { paywallObserved: false } })[T], "quiet");
    assert.equal(judge({ status: both(40 * 60_000, 20 * 60_000), probe: { paywallObserved: false } })[T], "bad");
    const alarm = ALARMS.find((a) => a.title === T);
    assert.match(alarm.body({ status: both(40 * 60_000, 20 * 60_000), probe: { paywallObserved: false } }), /about 20 minutes/);
  });
}

// ---- A probe reads the address it was given, never where it redirects ------
console.log("status-probe worker - redirects and the probed origin");
{
  // Every read of production is sent with redirect "manual"; the issues API is the one host followed.
  stub();
  await probe(PROD, { paidCallToken: TOKEN });
  check("every read of production is sent with redirect: manual", () => {
    assert.ok(seen.length >= 6, `the probe made its reads (${seen.length})`);
    for (const x of seen) assert.equal(x.init.redirect, "manual", `${x.u} is not followed`);
  });
  // A 3xx on a leg is that check's failure, by its status.
  stub({ health: () => new Response("", { status: 301, headers: { location: "https://elsewhere.test/health" } }) });
  const moved = await probe(PROD);
  check("a redirect on a leg reads as that check's failure, named by its status", () => {
    assert.equal(moved.components.api.ok, false);
    assert.match(moved.components.api.detail, /health 301/);
    assert.ok(!seen.some((x) => isHost(x.u, "elsewhere.test")), "nothing was asked of the redirect's target");
  });

  // Against real sockets: an origin that answers every request with a 301 to
  // another host. The other host hears nothing, so the token it would have
  // carried stays with the origin it was meant for.
  const stubFetch = globalThis.fetch;
  globalThis.fetch = NATIVE_FETCH;
  const heard = [];
  const target = createServer((req, res) => { heard.push({ url: req.url, method: req.method, token: req.headers["x-operator-token"] || null }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const asked = [];
  const origin = createServer((req, res) => { asked.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(301, { location: `http://127.0.0.1:${target.address().port}${req.url}` }); res.end(); });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  try {
    const at = `http://127.0.0.1:${origin.address().port}`;
    const paid = await checkPaidCall(at, TOKEN);
    const all = await probe(at, { paidCallToken: TOKEN, sleep: async () => {} });
    check("an origin that redirects everything: the redirect's target hears nothing, the token included", () => {
      assert.ok(asked.length >= 5, `the origin was asked (${asked.join(", ")})`);
      assert.deepEqual(heard, [], "no request reached the redirect's target");
    });
    check("and every check there reads as failed, never as the page behind the redirect", () => {
      assert.equal(paid.ok, false);
      assert.match(paid.detail, /challenge 301/);
      for (const k of ["api", "catalog", "mcp"]) assert.equal(all.components[k]?.ok, false, `${k} is not operational`);
      assert.ok(all.fails.length >= 3);
    });
  } finally {
    await new Promise((r) => origin.close(r));
    await new Promise((r) => target.close(r));
    globalThis.fetch = stubFetch;
  }

  check("the probed origin: plain http is read as https, a loopback stub is left alone", () => {
    assert.equal(probeTarget("http://agent402.tools"), "https://agent402.tools");
    assert.equal(probeTarget("http://agent402.tools/"), "https://agent402.tools");
    assert.equal(probeTarget("https://agent402.tools/"), "https://agent402.tools");
    assert.equal(probeTarget("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(probeTarget("http://localhost:8080/"), "http://localhost:8080");
    assert.equal(probeTarget("http://[::1]:8080"), "http://[::1]:8080");
    assert.equal(probeTarget("http://127.0.0.1.example.test"), "https://127.0.0.1.example.test");
  });
  check("the probed origin: unset, unparsable, another scheme or one carrying credentials reads as the default", () => {
    assert.equal(DEFAULT_PROD, "https://agent402.tools");
    for (const bad of [undefined, "", "not a url", "ftp://agent402.tools", "javascript:alert(1)", "https://user:pw@agent402.tools"]) assert.equal(probeTarget(bad), DEFAULT_PROD, String(bad));
  });
  // run() reads the variable through it: an http PROD is probed over https.
  stub();
  const prodStub = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => (isHost(url, "api.github.com", { scheme: "https" }) ? new Response("[]", { status: 200 }) : prodStub(url, init));
  await run({ PROD: "http://prod.test", STATUS_PROBE_TOKEN: TOKEN }, { sleep: async () => {} });
  check("run(): a PROD variable set to plain http is probed over https, token and all", () => {
    assert.ok(seen.length >= 5 && seen.every((x) => isHost(x.u, "prod.test", { scheme: "https" })), `every read went to https (${seen.find((x) => !isHost(x.u, "prod.test", { scheme: "https" }))?.u || "all"})`);
    assert.ok(seen.some((x) => x.init?.headers?.["X-Operator-Token"] === TOKEN), "the token was sent");
  });
}

console.log(failures ? `\nFAILED (${failures})` : "\nall passed");
process.exit(failures ? 1 : 0);
