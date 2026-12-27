#!/usr/bin/env node
// A paid run never settles an answer its caller can no longer receive, nor a
// payment that expires before the run ends. Offline.
//
//   1. The connector's deadline: every paid route whose run limit exceeds the
//      connector's blocking wait is a long call, window bound or held to a run
//      limit inside the wait (src/connector-run-limits.js); the replay names
//      its deadline and the route's window ends by it (src/mcp-loopback.js);
//      the dispatcher runs a handler under the window's ceiling
//      (src/run-window-ceiling.js), and the window-bound handlers read it.
//   2. The loopback dispatcher's waits outlast every caller's own bound, from
//      one place (src/run-limits.js).
//   3. Short-lived payments (Solana, Algorand, a Tempo pull transaction) whose
//      own life cannot cover the route's fixed run are answered the route's own
//      402 before the run, with controls (src/rail-validity.js).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); };
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const { WINDOW_BOUND, RUN_LIMIT_SECONDS, CONNECTOR_WAIT_SECONDS } = await import("../src/connector-run-limits.js");
const { PAID_LOOPBACK_TIMEOUT_MS, isLongConnectorCall } = await import("../src/mcp-paid-wait.js");
const { asyncProfileOf } = await import("../src/slow-routes.js");
const { EVM_RUN_SECONDS, runWindowEndsAt, presentRunWindow, SETTLE_MARGIN_SECONDS, evmValidityMode } = await import("../src/evm-validity.js");
const { SLOW_TOOL_SECONDS } = await import("../src/avm-validity.js");
const { LASTING_EFFECT_SLUG_LIST } = await import("../src/lasting-effect-slugs.js");
const { runWindowCeilingMs, withRunWindowCeiling } = await import("../src/run-window-ceiling.js");
const { ceilingLeftMs } = await import("../src/run-ceiling.js");
const { mcpLoopbackHeaders, isMcpLoopback, loopbackDeadlineOf, CONNECTOR_SETTLE_ALLOWANCE_MS, MCP_DEADLINE_HEADER } = await import("../src/mcp-loopback.js");

// ---- 1a. the guard: every paid route that can run past the connector's wait --------------
{
  ok(CONNECTOR_WAIT_SECONDS === PAID_LOOPBACK_TIMEOUT_MS / 1000 && CONNECTOR_WAIT_SECONDS > 0, `the connector's wait is read from src/mcp-paid-wait.js (${CONNECTOR_WAIT_SECONDS} s)`);
  // Every route some table gives a run (or an open budget) past the wait, and
  // every route that holds no hang-up ticket.
  const candidates = new Set([...Object.keys(EVM_RUN_SECONDS), ...Object.keys(SLOW_TOOL_SECONDS), ...LASTING_EFFECT_SLUG_LIST,
    "route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro", "seller-payability", "v1-images-fast", "v1-images-pro"]);
  const verdict = (slug) => {
    const profile = asyncProfileOf({ slug });
    if (isLongConnectorCall({ asyncProfile: profile })) return "long";
    if (Object.hasOwn(WINDOW_BOUND, slug)) return "window";
    if (Object.hasOwn(RUN_LIMIT_SECONDS, slug)) return RUN_LIMIT_SECONDS[slug] < CONNECTOR_WAIT_SECONDS ? "short" : "short-too-long";
    const budget = Math.max(Number(profile?.maxSeconds) || 0, Number(EVM_RUN_SECONDS[slug]) || 0, Number(SLOW_TOOL_SECONDS[slug]) || 0);
    if (profile && profile.maxSeconds == null) return "unbounded";
    return budget > CONNECTOR_WAIT_SECONDS ? "unclassified" : LASTING_EFFECT_SLUG_LIST.includes(slug) ? "unclassified" : "short";
  };
  const bad = [...candidates].map((s) => [s, verdict(s)]).filter(([, v]) => !["long", "window", "short"].includes(v));
  ok(bad.length === 0, `every paid route whose run limit exceeds the connector's wait has the long-call profile, ends by the run's window, or holds a run limit inside the wait (not: ${bad.map(([s, v]) => `${s}=${v}`).join(", ") || "none"})`);
  // Controls: the guard reads what it claims.
  ok(verdict("research") === "long" && verdict("v1-videos") === "long", "control: a report and the video tier are long calls");
  ok(isLongConnectorCall({ asyncProfile: asyncProfileOf({ slug: "seller-payability" }) }) === false && verdict("seller-payability") === "window", "control: seller-payability is not a long call, and is window bound");
  ok(!LASTING_EFFECT_SLUG_LIST.some((s) => Object.hasOwn(WINDOW_BOUND, s) && Object.hasOwn(RUN_LIMIT_SECONDS, s)), "no route is in both lists");
  // Each window-bound route's module reads the window or the ceiling.
  const READERS = /evmCredentialBudgetMs|evmCredentialSettleableMs|ceilingLeftMs|underBudgetAll|underBudget\(|paymentWindowTimeoutMs|cdnLinkTimeoutMs/;
  const notReading = Object.entries(WINDOW_BOUND).filter(([, file]) => !READERS.test(src(file)));
  ok(notReading.length === 0, `every window-bound route's module reads the run's window or ceiling (not: ${notReading.map(([s]) => s).join(", ") || "none"})`);
  // The short figures are the kits' own.
  ok(/RUN = \{ TOTAL_MS: 18_000/.test(src("src/tools/policy-finder-kit.js")) && RUN_LIMIT_SECONDS["policy-alert"] >= 18, "policy-alert's figure covers policy-finder's 18 s run");
  ok(/const CDP_READ_MS = 15_000;/.test(src("src/tools/cdp-kit.js")) && RUN_LIMIT_SECONDS["testnet-fund"] >= 15, "testnet-fund's figure covers the faucet read's 15 s");
  ok(/CRAWL_TOTAL_MS: 25_000/.test(src("src/tools/crawl-kit.js")) && /MAP_TOTAL_MS: 15_000/.test(src("src/tools/crawl-kit.js")) && RUN_LIMIT_SECONDS["site-crawl"] >= 25 && RUN_LIMIT_SECONDS["site-map"] >= 15, "the crawler's figures are its own totals");
  const routeExecute = src("src/tools/route-execute.js");
  ok(/evmCredentialBudgetMs\(req\)/.test(routeExecute), "route-execute bounds its outside leg by the window");
}

// ---- 1b. the replay names its deadline; only a genuine marker presents it ---------------
{
  const at = Date.now() + 27_500;
  const asReq = (h, addr = "127.0.0.1") => ({ headers: Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])), socket: { remoteAddress: addr } });
  const genuine = asReq(mcpLoopbackHeaders({ deadlineAtMs: at }));
  ok(isMcpLoopback(genuine) === true && loopbackDeadlineOf(genuine) === at && runWindowEndsAt(genuine) === at - CONNECTOR_SETTLE_ALLOWANCE_MS && !(MCP_DEADLINE_HEADER in genuine.headers), "a genuine replay's deadline ends the run's window (less the settle allowance) and the header is removed");
  const { markSettledFirstResend } = await import("../src/settle-first.js");
  markSettledFirstResend(genuine, { tx: "0x1" });
  ok(runWindowEndsAt(genuine) === at - CONNECTOR_SETTLE_ALLOWANCE_MS, "and it stands once the call's payment is settled: the connector still stops waiting then");
  const remote = asReq(mcpLoopbackHeaders({ deadlineAtMs: at }), "203.0.113.9");
  ok(isMcpLoopback(remote) === false && runWindowEndsAt(remote) == null && !(MCP_DEADLINE_HEADER in remote.headers), "the same headers from another address present nothing, and the header is removed");
  const forged = asReq({ [MCP_DEADLINE_HEADER]: String(at) });
  ok(isMcpLoopback(forged) === false && runWindowEndsAt(forged) == null && !(MCP_DEADLINE_HEADER in forged.headers), "a deadline with no marker presents nothing");
  const junk = asReq({ ...mcpLoopbackHeaders({}), [MCP_DEADLINE_HEADER]: "soon" });
  ok(isMcpLoopback(junk) === true && runWindowEndsAt(junk) == null, "control: a genuine replay with an unreadable deadline is served as before, with no window");
  ok(!("X-Agent402-Via-Deadline" in mcpLoopbackHeaders({})), "control: a replay that names no deadline sends no header");
  // The connector's replay sends the moment it stops waiting.
  const mpp = src("src/mcp-mpp.js");
  ok(/const deadlineAtMs = Date\.now\(\) \+ Math\.floor\(effectiveTimeout\);/.test(mpp) && /mcpLoopbackHeaders\(\{ callId, runKey, grantHandle, deadlineAtMs \}\)/.test(mpp) && /AbortSignal\.timeout\(Math\.max\(1, deadlineAtMs - Date\.now\(\)\)\)/.test(mpp), "the connector's replay names the moment its own wait ends, and stops waiting then");
  // Earliest presenter wins.
  const r = {};
  presentRunWindow(r, at); presentRunWindow(r, at + 60_000);
  ok(runWindowEndsAt(r) === at, "a later window never extends an earlier one");
  presentRunWindow(r, at - 5_000);
  ok(runWindowEndsAt(r) === at - 5_000, "an earlier window shortens it");
}

// ---- 1c. the dispatcher runs a handler under the window's ceiling --------------------------
{
  const now = Date.now();
  const withWindow = {}; presentRunWindow(withWindow, now + 20_000);
  const ms = runWindowCeilingMs(withWindow, { nowMs: now });
  ok(ms === 20_000 - SETTLE_MARGIN_SECONDS * 1000, `a presented window sets the ceiling, less the settle margin (${ms} ms)`);
  const inside = await withRunWindowCeiling(withWindow, async () => ceilingLeftMs());
  ok(inside > 0 && inside <= 20_000 - SETTLE_MARGIN_SECONDS * 1000, `the handler runs under it (${inside} ms left)`);
  const plain = await withRunWindowCeiling({ headers: {} }, async () => ceilingLeftMs());
  ok(plain === Infinity && runWindowCeilingMs({ headers: {} }) === null, "control: a request with no presented window runs with no ceiling, exactly as before");
  const server = src("src/server.js");
  ok(server.includes("const runHandler = () => withRunWindowCeiling(req, () => tool.handler(input, req));") && (server.match(/runAsRouteCall\(runRoute\)/g) || []).length === 2 && server.includes(": runHandler;"), "the dispatcher runs every handler through the window's ceiling");
}

// ---- 1d. browser-session: a step ends by the time the paid call has left -----------------
{
  const { runSessionStep, __test: T, BROWSER_SESSION_LIMITS } = await import("../src/tools/browser-session.js");
  const { browserSessionInput, makeBrowserSessionHandler } = await import("../src/tools/browser-session-kit.js");
  const { withRunCeiling } = await import("../src/run-ceiling.js");
  const seen = [];
  const h = makeBrowserSessionHandler({ ownerOf: () => "wallet:0xabc", assertRobotsAllow: async () => {}, call: async (c) => { seen.push(c); return { session: { id: "y", opened: false } }; } });
  await withRunCeiling(9_000, () => h({ action: "goto", url: "https://example.com/" }, { headers: {} }));
  await h({ action: "goto", url: "https://example.com/" }, { headers: {} });
  ok(seen[0]?.stepDeadlineMs > 0 && seen[0].stepDeadlineMs <= 9_000 && !("stepDeadlineMs" in seen[1]), `the kit hands the ceiling's time left to the step (${seen[0]?.stepDeadlineMs} ms), and nothing with no ceiling`);
  // A step whose page never answers ends at the deadline it was given.
  const hang = { url: () => "https://example.com/", goto: () => new Promise(() => {}), waitForLoadState: async () => {}, viewportSize: () => ({ width: 1280, height: 800 }), evaluate: async () => ({}) };
  T.setOpenPage(async () => ({ page: hang, nav: { assertAllowed: async () => {} }, cdp: null, context: { close: async () => {} } }));
  T.setRobots(async () => ({ allowed: true }));
  T.setLimits({ stepDeadlineMs: 4_000, closeTimeoutMs: 500 });
  const run = async (extra) => {
    const { step } = browserSessionInput({ action: "goto", url: "https://example.com/" });
    const t0 = Date.now();
    let e = null;
    try { await runSessionStep({ ownerKey: "k".repeat(32), step, ...extra }); } catch (x) { e = x; }
    return { e, took: Date.now() - t0 };
  };
  // The step's timer is unref'd (it never holds a process open), and the fake
  // page holds nothing: keep the loop alive while the steps run.
  const alive = setInterval(() => {}, 1_000);
  try {
    const short = await run({ stepDeadlineMs: 300 });
    ok(short.e?.statusCode === 504 && short.took < 2_500 && /time this paid call has left/.test(short.e.message), `a step given 300 ms ends with a 504 then (${short.e?.statusCode} in ${short.took} ms)`);
    await T.reset();
    const own = await run({});
    ok(own.e?.statusCode === 504 && own.took >= 3_500 && /exceeded 4 s/.test(own.e.message), `control: a step given nothing keeps its own deadline (${own.e?.statusCode} in ${own.took} ms)`);
    await T.reset();
    const longer = await run({ stepDeadlineMs: 60_000 });
    ok(longer.e?.statusCode === 504 && /exceeded 4 s/.test(longer.e.message), "a deadline past the step's own never lengthens it");
  } finally {
    clearInterval(alive);
    T.setOpenPage(null); T.setRobots(null); T.setLimits(null);
    await T.reset(); T.stopSweeper();
  }
  ok(BROWSER_SESSION_LIMITS.stepDeadlineMs > 0, "the step's own deadline stands");
}

// ---- 1e. the image links end by the window --------------------------------------------------
{
  const { cdnLinkTimeoutMs } = await import("../src/tools/llm-images-fast-kit.js");
  const now = Date.now();
  const r = { headers: {} }; presentRunWindow(r, now + 12_000);
  ok(cdnLinkTimeoutMs(r, 45_000, 0, now) === 7_000, `the first image link ends by the presented window, less the tail (${cdnLinkTimeoutMs(r, 45_000, 0, now)} ms)`);
  ok(cdnLinkTimeoutMs(r, 45_000, 1, now) === null, "a fallback link that cannot finish in it is not started");
  ok(cdnLinkTimeoutMs({ headers: {} }, 45_000, 1, now) === 45_000, "control: with no window and no CDN wait the link keeps its own timeout");
}

// ---- 2. the loopback dispatcher outlasts every caller ---------------------------------------
{
  const { loopbackDispatcherWaits } = await import("../src/loopback-dispatcher.js");
  const { taskRunMs, CREDITS_JOB_LOOPBACK_EXTRA_MS, TASK_RUN_DEFAULT_MS, loopbackDispatcherTimeoutMs } = await import("../src/run-limits.js");
  const waits = loopbackDispatcherWaits();
  const longestCaller = taskRunMs() + CREDITS_JOB_LOOPBACK_EXTRA_MS;
  ok(waits.headersTimeout > longestCaller && waits.bodyTimeout > longestCaller && waits.headersTimeout === loopbackDispatcherTimeoutMs(), `the dispatcher's waits (${waits.headersTimeout} ms) outlast the longest replay a caller makes (${longestCaller} ms)`);
  ok(waits.headersTimeout > 300_000, "and undici's 300 s default no longer ends a run first");
  ok(TASK_RUN_DEFAULT_MS === 360_000 && taskRunMs() === 360_000, "the task run bound is still 360 s by default");
  const prev = process.env.AGENT402_MCP_TASK_RUN_MS;
  process.env.AGENT402_MCP_TASK_RUN_MS = "600000";
  try {
    ok(taskRunMs() === 600_000 && loopbackDispatcherTimeoutMs() > 600_000 + CREDITS_JOB_LOOPBACK_EXTRA_MS, "a longer run bound moves the dispatcher's waits with it");
  } finally { if (prev === undefined) delete process.env.AGENT402_MCP_TASK_RUN_MS; else process.env.AGENT402_MCP_TASK_RUN_MS = prev; }
  ok(/taskRunMs\(limits\.runMs\)/.test(src("src/mcp-tasks.js")) && /jobs\.RUN_TIMEOUT_MS \+ CREDITS_JOB_LOOPBACK_EXTRA_MS/.test(src("src/credits-jobs.js")), "the tasks' bound and the credits jobs' loopback read the same module");
}

// ---- 3. short-lived payments ------------------------------------------------------------
{
  const rv = await import("../src/rail-validity.js");
  const { railPaymentLife, createRailValidityGuard, railRunSecondsFor, SVM_BLOCKHASH_LIFE_SECONDS, RAIL_SETTLE_ALLOWANCE_SECONDS, PAYMENT_EXPIRES_BEFORE_RUN } = rv;
  const header = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64");
  const reqWith = (payload, arrivedAt = Date.now()) => ({ headers: { "payment-signature": header(payload) }, header(name) { return this.headers[String(name).toLowerCase()]; }, __a402ArrivedAt: arrivedAt });
  const svm = { x402Version: 2, accepted: { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: "AQAB" } };
  const evm = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { authorization: { from: "0x" + "11".repeat(20), validBefore: String(Math.floor(Date.now() / 1000) + 300) }, signature: "0x" } };
  const now = Date.now();

  ok(railRunSecondsFor("research") === EVM_RUN_SECONDS.research && railRunSecondsFor("crypto-price") === 0, "Solana's fixed runs are the measured ones; an ordinary route has none");
  const svmLife = await railPaymentLife(reqWith(svm, now), "crypto-price", { nowMs: now });
  ok(svmLife?.rail === "svm" && svmLife.expiresAtMs === now + SVM_BLOCKHASH_LIFE_SECONDS * 1000 && svmLife.requiredSeconds === 0, "a Solana payment's life counts from its arrival; an ordinary route needs nothing fixed");
  ok(await railPaymentLife(reqWith(evm), "research") === null, "control: an EVM payment is not read here");
  ok(await railPaymentLife({ headers: {}, header: () => undefined }, "research") === null, "control: no payment, nothing read");

  // The guard: refusal with the route's own 402, before the run.
  const answers = [];
  const marks = [];
  const guard = createRailValidityGuard({
    answer: async (req, body) => { answers.push(body); return { status: 402, headers: { "PAYMENT-REQUIRED": "x" }, body: { error: body.error, accepts: [] } }; },
    refusal: (answer, text) => Object.assign(new Error(text), { statusCode: 402, settleFirstRefused: true, response: answer }),
    mark: (req) => marks.push(req),
    log: () => {},
  });
  // A route with a fixed run past a Solana blockhash's life.
  const slow = reqWith(svm, now);
  let e = null;
  try { await guard(slow, "research"); } catch (x) { e = x; }
  ok(e?.statusCode === 402 && e.response?.status === 402 && answers[0]?.error === PAYMENT_EXPIRES_BEFORE_RUN && answers[0].charged === false && answers[0].requiredSeconds === EVM_RUN_SECONDS.research + RAIL_SETTLE_ALLOWANCE_SECONDS && marks[0] === slow, "a Solana payment for a route whose fixed run outlives its blockhash is answered the route's own 402, uncharged and marked counted by nobody");
  ok(/nothing ran and nothing was charged/i.test(answers[0].hint) && /another accept/.test(answers[0].hint), "its body says why and what to send instead");
  // Controls: an ordinary route on Solana runs, with its window presented.
  const plain = reqWith(svm, now);
  await guard(plain, "crypto-price");
  ok(runWindowEndsAt(plain) === now + (SVM_BLOCKHASH_LIFE_SECONDS - RAIL_SETTLE_ALLOWANCE_SECONDS) * 1000 && answers.length === 1, "control: an ordinary route on Solana runs, its window ending before the blockhash does");
  const evmReq = reqWith(evm, now);
  await guard(evmReq, "research");
  ok(runWindowEndsAt(evmReq) == null && answers.length === 1, "control: an EVM payment for a report passes untouched, with no window presented");
  // Algorand: the thresholds its guard always used.
  const avmLife = (remainingSeconds, slug = "crypto-price") => async () => ({ rail: "avm", expiresAtMs: Date.now() + remainingSeconds * 1000, remainingSeconds, requiredSeconds: (await import("../src/avm-validity.js")).requiredSecondsFor(slug) });
  const avmGuard = (life) => createRailValidityGuard({ answer: async (req, body) => ({ status: 402, headers: {}, body }), refusal: (a, t) => Object.assign(new Error(t), { statusCode: 402, response: a }), mark: () => {}, lifeOf: life, log: () => {} });
  let a1 = null; try { await avmGuard(avmLife(28))({ headers: {} }, "crypto-price"); } catch (x) { a1 = x; }
  ok(a1 === null, "control: algokit's default window (about 28 s) still pays an ordinary route");
  let a2 = null; try { await avmGuard(avmLife(28, "tts"))({ headers: {} }, "tts"); } catch (x) { a2 = x; }
  ok(a2?.statusCode === 402 && a2.response.body.requiredSeconds === SLOW_TOOL_SECONDS.tts, "an Algorand payment short of a slow tool's figure is answered the route's 402, at the figure its guard always used");
  let a3 = null; try { await createRailValidityGuard({ answer: async () => null, refusal: () => new Error("x"), mark: () => {}, lifeOf: avmLife(5), log: () => {} })({ headers: {} }, "crypto-price"); } catch (x) { a3 = x; }
  ok(a3?.statusCode === 422, "with no 402 to build, the refusal is the 422 it always was");
  // An Algorand payment on a default-length route with less than the default
  // plus the settle allowance left is still admitted, and asks for its payment
  // to be taken before the run (so the run is paid whatever the window cuts).
  {
    const { paymentLifeAsksSettleFirst } = rv;
    const { DEFAULT_REQUIRED_SECONDS, AVG_ROUND_SECONDS } = await import("../src/avm-validity.js");
    const algosdk = (await import("algosdk")).default;
    const acct = algosdk.generateAccount();
    const avm = (lastValid) => {
      const sp = { fee: 1000, flatFee: true, minFee: 1000, firstValid: lastValid - 10, lastValid, genesisID: "mainnet-v1.0", genesisHash: new Uint8Array(Buffer.from("wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "base64")) };
      const stx = Buffer.from(algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: acct.addr, receiver: acct.addr, amount: 1, suggestedParams: sp }).signTxn(acct.sk)).toString("base64");
      return { x402Version: 2, accepted: { scheme: "exact", network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=" }, payload: { paymentGroup: [stx], paymentIndex: 0 } };
    };
    const ROUND = 50_000_000;
    const lifeAt = async (seconds, slug = "crypto-price") => railPaymentLife(reqWith(avm(ROUND + Math.round(seconds / AVG_ROUND_SECONDS))), slug, { roundNow: async () => ROUND });
    const short = await lifeAt(22.4), stock = await lifeAt(28), slowRoute = await lifeAt(50.4, "tts");
    ok(short?.rail === "avm" && short.requiredSeconds === DEFAULT_REQUIRED_SECONDS && short.remainingSeconds >= DEFAULT_REQUIRED_SECONDS && short.remainingSeconds < DEFAULT_REQUIRED_SECONDS + RAIL_SETTLE_ALLOWANCE_SECONDS && short.settleFirst === true,
      `an Algorand payment with ${short?.remainingSeconds?.toFixed(1)} s left on a default route is admitted and asks to settle first (${JSON.stringify(short)})`);
    ok(stock?.settleFirst === false && stock.remainingSeconds >= DEFAULT_REQUIRED_SECONDS + RAIL_SETTLE_ALLOWANCE_SECONDS, "control: algokit's default window (about 28 s) is settled after the run as before");
    ok(slowRoute?.settleFirst === false && slowRoute.requiredSeconds === SLOW_TOOL_SECONDS.tts + RAIL_SETTLE_ALLOWANCE_SECONDS, "control: a route with a named figure keeps its own rule");
    const lifeGuard = (life) => createRailValidityGuard({ answer: async (req, body) => ({ status: 402, headers: {}, body }), refusal: (a, t) => Object.assign(new Error(t), { statusCode: 402, response: a }), mark: () => {}, lifeOf: async () => life, log: () => {} });
    const r1 = { headers: {} }, r2 = { headers: {} }, r3 = { headers: {} };
    let e1 = null; try { await lifeGuard(short)(r1, "crypto-price"); } catch (x) { e1 = x; }
    await lifeGuard(stock)(r2, "crypto-price");
    let e3 = null; try { await lifeGuard({ ...short, remainingSeconds: 12, settleFirst: true })(r3, "crypto-price"); } catch (x) { e3 = x; }
    ok(e1 === null && paymentLifeAsksSettleFirst(r1) === true && runWindowEndsAt(r1) != null && paymentLifeAsksSettleFirst(r2) === false && paymentLifeAsksSettleFirst({}) === false && paymentLifeAsksSettleFirst(null) === false, "the guard refuses nobody for it: it marks the request, and only that request");
    ok(e3?.statusCode === 402 && paymentLifeAsksSettleFirst(r3) === false, "control: a payment under the route's own figure is still answered the route's 402, and is marked for nothing");
    const serverSrc = src("src/server.js");
    const plan = serverSrc.slice(serverSrc.indexOf("async function settleFirstPlanFor("), serverSrc.indexOf("async function refuseUnsettledWallet("));
    ok(/if \(!due && settleFirstEnabled\(\) && kind === "exact" && lane !== BATCH_LANE && paymentLifeAsksSettleFirst\(req\)\) due = \{ reason: "payment-life" \};/.test(plan) && plan.indexOf("paymentLifeAsksSettleFirst(req)") < plan.indexOf("if (!due) return null;")
      && serverSrc.indexOf("await assertRailValidityCovers(req, tool.slug);") < serverSrc.indexOf("settleFirst = await settleFirstPlanFor(req, res, tool);"),
      "the settle-first plan reads the mark after the payment's life was read, on a route with a settle point, and arms the run");
  }
  const server = src("src/server.js");
  ok(server.includes("await assertRailValidityCovers(req, tool.slug);") && server.indexOf("await assertRailValidityCovers(req, tool.slug);") < server.indexOf("withRunWindowCeiling(req, () => tool.handler(input, req))"), "the dispatcher reads the payment's life before the handler");
  ok(/exactRequiredOf\(req\)\) return;/.test(server), "the composite guard counts no such refusal against the buyer");

  // Tempo: a pull transaction's own validBefore.
  const { challengeLifeShortfall, TEMPO_BROADCAST_ALLOWANCE_SECONDS, TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS } = await import("../src/challenge-life.js");
  const { tempoTransactionValidBeforeMs } = await import("../src/mpp-tempo.js");
  const vb = now + 25_000;
  ok(challengeLifeShortfall({ expiresAtMs: vb, runSeconds: 0, nowMs: now, allowanceSeconds: TEMPO_BROADCAST_ALLOWANCE_SECONDS }) === null, "control: mppx's 25 s transaction pays an ordinary Tempo route");
  ok(challengeLifeShortfall({ expiresAtMs: vb, runSeconds: 0, nowMs: now, allowanceSeconds: TEMPO_SPONSORED_BROADCAST_ALLOWANCE_SECONDS }) === null, "control: and a sponsored one");
  ok(challengeLifeShortfall({ expiresAtMs: now + 3_000, runSeconds: 0, nowMs: now, allowanceSeconds: TEMPO_BROADCAST_ALLOWANCE_SECONDS })?.requiredSeconds === TEMPO_BROADCAST_ALLOWANCE_SECONDS, "a transaction with 3 s left cannot reach the chain after any run");
  ok(challengeLifeShortfall({ expiresAtMs: now + 60_000, runSeconds: 0, nowMs: now }) === null && challengeLifeShortfall({ expiresAtMs: now + 5_000, runSeconds: 0, nowMs: now })?.requiredSeconds === 10, "control: the challenge's own rule is unchanged (10 s allowance)");
  ok(tempoTransactionValidBeforeMs("0x1234") === null && tempoTransactionValidBeforeMs(null) === null, "a transaction that does not decode is judged on the challenge alone");
  const tempo = src("src/mpp-tempo.js");
  ok(/txValidBeforeMs = tempoTransactionValidBeforeMs\(credential\?\.payload\?\.signature\);/.test(tempo) && /presentRunWindow\(req, binding\.txValidBeforeMs - tempoBroadcastAllowanceSeconds/.test(tempo), "the Tempo gate reads the pull transaction's validBefore and presents it as the run's window");
}

// ---- 4. the EVM validity floor refuses by default ---------------------------------------------
{
  ok(evmValidityMode({}) === "enforce", "unset, the EVM validity floor enforces");
  ok(evmValidityMode({ EVM_VALIDITY_FLOOR: "log" }) === "log" && evmValidityMode({ EVM_VALIDITY_FLOOR: "off" }) === "off", "log and off are still honored");
  ok(evmValidityMode({ FREE_MODE: "true" }) === "log", "a FREE_MODE server, which verifies no payment, logs");
}

// ---- 5. an expiry binds only while the money is still to be taken -----------------------------
{
  const sf = await import("../src/settle-first.js");
  const ev = await import("../src/evm-validity.js");
  const { reportDeadlineMs } = await import("../src/report-deadline.js");
  const { createRailValidityGuard } = await import("../src/rail-validity.js");
  const now = Date.now();
  const payment = (payload) => ({ headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") }, header(name) { return this.headers[String(name).toLowerCase()]; }, __a402ArrivedAt: now });
  const expired = () => payment({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", maxTimeoutSeconds: 300 }, payload: { authorization: { from: "0x" + "11".repeat(20), validBefore: String(Math.floor(now / 1000) - 60) }, signature: "0x" } });
  const ownRunMs = (EVM_RUN_SECONDS.research - SETTLE_MARGIN_SECONDS) * 1000;
  const floorOf = (req) => { const prev = process.env.EVM_VALIDITY_FLOOR; delete process.env.EVM_VALIDITY_FLOOR; const free = process.env.FREE_MODE; delete process.env.FREE_MODE; try { ev.assertEvmValidityCovers(req, "research"); return null; } catch (e) { return e.statusCode; } finally { if (prev !== undefined) process.env.EVM_VALIDITY_FLOOR = prev; if (free !== undefined) process.env.FREE_MODE = free; } };
  /** What every reader of an expiry answers for a request whose payment window ended already. */
  const readers = (req) => { presentRunWindow(req, now - 1_000); return {
    floor: floorOf(req), settleable: ev.evmCredentialSettleableMs(req), budget: ev.evmCredentialBudgetMs(req), signBy: ev.evmSellerSignBy(req),
    window: runWindowEndsAt(req), ceiling: runWindowCeilingMs(req), report: reportDeadlineMs(req, "research", { nowMs: now }),
  }; };
  const bound = (r) => r.floor === 422 && r.settleable < 0 && r.budget < 0 && r.signBy < now && r.window === now - 1_000 && r.ceiling === 1 && r.report < 0;
  const free = (r) => r.floor === null && r.settleable === null && r.budget === null && r.signBy === null && r.window === null && r.ceiling === null && r.report === ownRunMs;

  const unsettled = expired();
  ok(sf.paymentExpiryBinds(unsettled) && bound(readers(unsettled)), "control: an expired payment still to be settled is bound by its expiry in every reader");
  const resend = expired(); sf.markSettledFirstResend(resend, { tx: "0x1" });
  ok(free(readers(resend)), "the resend of a payment settled first is bound by it in none; a report keeps its own run limit");
  const final = expired(); sf.markFinalBeforeHandler({}, final);
  ok(free(readers(final)), "nor is a payment that was final before its handler");
  let settles = 0;
  const armed = expired(); sf.armSettleFirst(armed, { run: async () => { settles++; sf.markSettledFirst(armed, { at: now }); } });
  ok(free(readers(armed)), "nor is an armed run: its payment settles before its first paid upstream call");
  await sf.settleBeforeUpstream(armed);
  sf.disarmSettleFirst(armed);
  ok(settles === 1 && free(readers(armed)), "nor a run that settled, its handler ended included");
  const kept = expired(); sf.armSettleFirst(kept, { run: async () => {} });
  await sf.settleBeforeUpstream(kept);
  ok(bound(readers(kept)), "an armed run whose settle point settled nothing is settled after its handler, so its expiry binds again");
  const refused = expired(); sf.armSettleFirst(refused, { run: async () => { throw sf.settleFirstRefusal(null); } });
  await sf.settleBeforeUpstream(refused).catch(() => {});
  ok(bound(readers(refused)), "and so does one whose settlement was refused");
  ok(bound(readers(Object.create(resend, { headers: { value: resend.headers }, header: { value: resend.header } }))), "the mark is read as the request's own, never inherited");

  // The chat tiers' attempt, and what it may say of the money.
  const { paymentWindowTimeoutMs } = await import("../src/tools/llm-gateway-kit.js");
  const { notChargedOn } = await import("../src/not-charged.js");
  let chat = null; try { paymentWindowTimeoutMs(expired(), 60_000); } catch (e) { chat = e; }
  ok(chat?.statusCode === 504 && /Nothing was charged\./.test(chat.message), "control: a chat attempt on an expired, unsettled payment is a 504 that says nothing was charged");
  for (const [name, req] of [["resend", resend], ["settled", armed]]) ok(paymentWindowTimeoutMs(req, 60_000) === 60_000 && notChargedOn(req) === "", `a ${name} chat attempt keeps its whole timeout, and no text made for it says nothing was charged`);

  // An older payment's echoed window is the buyer's own word: it lowers no floor.
  const echo = (x402Version) => payment({ x402Version, accepted: { scheme: "exact", network: "eip155:8453", maxTimeoutSeconds: 60 }, payload: { authorization: { from: "0x" + "11".repeat(20), validBefore: String(Math.floor(now / 1000) + 20) }, signature: "0x" } });
  ok(floorOf(echo(1)) === 422, "a v1 payment echoing a 60 s window meets the floor our own offer sets");
  ok(floorOf(echo(2)) === null, "control: a v2 accept, matched against our offer before the run, is read as the window we offered");

  // A caller's own deadline is not a payment's expiry: it stands after the money is taken.
  const caller = expired(); sf.markSettledFirstResend(caller, { tx: "0x1" });
  presentRunWindow(caller, now + 30_000, { caller: true }); presentRunWindow(caller, now + 5_000);
  ok(runWindowEndsAt(caller) === now + 30_000, "a settled call still ends by its caller's own deadline, never by its payment's");
  const both = {}; presentRunWindow(both, now + 30_000, { caller: true }); presentRunWindow(both, now + 5_000);
  ok(runWindowEndsAt(both) === now + 5_000, "control: unsettled, the earlier of the two stands");

  // The Solana and Algorand guard reads no life for money already taken.
  let asked = 0;
  const guard = createRailValidityGuard({ answer: async () => null, refusal: () => new Error("x"), lifeOf: async () => { asked++; return { rail: "svm", expiresAtMs: now - 1, remainingSeconds: 0, requiredSeconds: 10 }; }, log: () => {} });
  await guard(resend, "research");
  let refusal = null; try { await guard(expired(), "research"); } catch (e) { refusal = e; }
  ok(asked === 1 && refusal?.statusCode === 422, "the rail guard passes a payment already taken and still refuses one that is not");

  // An armed run is read as settled before its paid work, so no route that
  // pays an outside seller by the buyer's expiry may settle first.
  const { settleFirstSlugs, SETTLE_FIRST_GATEWAY_TOOLS } = await import("../src/settle-first-tools.js");
  const sellers = ["route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro", "seller-payability", "flight-search", "flight-status", "decide-execute"];
  const both2 = [...settleFirstSlugs(SETTLE_FIRST_GATEWAY_TOOLS)].filter((s) => sellers.includes(s));
  ok(both2.length === 0, `no route that pays an outside seller settles first (${both2.join(", ") || "none"})`);
  ok(!packSellers(sellers, (await import("../src/pack-step-guards.js"))).length, "and no skill pack runs one as a step");
  function packSellers(list, { packRouteSlugs, packInherits }) { return packRouteSlugs().filter((p) => packInherits(p, (step) => list.includes(step))); }
}

// ---- 6. work that is no fetch ends by the run's ceiling too ------------------------------------
{
  const { withRunCeiling } = await import("../src/run-ceiling.js");
  const caught = async (fn) => { const t0 = Date.now(); try { await fn(); return { took: Date.now() - t0 }; } catch (e) { return { status: e.statusCode, cut: e.ceilingCut === true, took: Date.now() - t0 }; } };
  const alive = setInterval(() => {}, 1_000);
  try {
    // A PDF worker that never answers.
    const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "a402-ceiling-"));
    const pdf = await import("../src/tools/pdf-offthread.js");
    try {
      writeFileSync(join(dir, "hang.mjs"), "setInterval(() => {}, 1000);");
      pdf.__setPdfWorkerForTest(join(dir, "hang.mjs"));
      const op = await caught(() => withRunCeiling(400, () => pdf.runPdfOp("info", [Buffer.from("x")])));
      ok(op.status === 504 && op.cut && op.took < 5_000, `a PDF transform ends at the run's ceiling, a 504 and not a refusal of the document (${JSON.stringify(op)})`);
      const own = await caught(() => pdf.runPdfOp("info", [Buffer.from("x")], [], { timeoutMs: 400 }));
      ok(own.status === 422 && !own.cut, `control: with no ceiling its own limit is the 422 it was (${JSON.stringify(own)})`);
    } finally { pdf.__setPdfWorkerForTest(null); rmSync(dir, { recursive: true, force: true }); }
    const text = await caught(() => withRunCeiling(3, () => pdf.runPdfText(Buffer.from("%PDF-1.4 not a document"))));
    ok(text.status === 504 && text.cut, `PDF text extraction ends at it too (${JSON.stringify(text)})`);
    // ffmpeg: the process gets what the ceiling has left, and is not started past it.
    const media = await import("../src/tools/media-kit.js");
    const given = [];
    media.__setExecFileForTest((bin, args, opts, cb) => { given.push(opts.timeout); setTimeout(() => cb(Object.assign(new Error("killed"), { killed: true })), Math.min(opts.timeout, 500)); });
    try {
      const cut = await caught(() => withRunCeiling(300, () => media.transcodePcm(Buffer.alloc(64), "opus")));
      ok(given[0] > 0 && given[0] <= 300 && cut.status === 504 && cut.cut, `a media run's process is given the ceiling's time left, and its end is a 504 (${given[0]} ms, ${JSON.stringify(cut)})`);
      const free = await caught(() => media.transcodePcm(Buffer.alloc(64), "opus"));
      ok(given[1] === 90_000 && free.status === 422, `control: with no ceiling it keeps its own limit and answer (${given[1]} ms, ${free.status})`);
    } finally { media.__setExecFileForTest(null); }
    // The browser worker: the wait for its answer.
    const { createServer } = await import("node:http");
    const hang = createServer(() => {});
    await new Promise((r) => hang.listen(0, "127.0.0.1", r));
    const prev = process.env.RENDER_WORKER_URL;
    process.env.RENDER_WORKER_URL = `http://127.0.0.1:${hang.address().port}`;
    try {
      const { runOnWorker } = await import("../src/worker-client.js");
      const w = await caught(() => withRunCeiling(400, () => runOnWorker("screenshot", {})));
      ok(w.status === 503 && w.took >= 300 && w.took < 5_000, `the wait for the browser worker ends at it (${JSON.stringify(w)})`);
    } finally { if (prev === undefined) delete process.env.RENDER_WORKER_URL; else process.env.RENDER_WORKER_URL = prev; hang.closeAllConnections(); hang.close(); }
    ok(/capByCeiling\(EXEC_DEADLINE_MS\)/.test(src("src/tools/render.js")) && /timeout: capByCeiling\(RUN_TIMEOUT_MS\)/.test(src("src/tools/video-join-kit.js")), "an in-process render and the video join read the same ceiling");
  } finally { clearInterval(alive); }
}

console.log(`test-connector-run-limits: ${n} assertions ok`);
process.exit(0);
