#!/usr/bin/env node
// A committed stream that OUR OWN overall limit ends is never charged for what
// it did not deliver (src/stream-cap-cut.js).
//
// The gateway's streams run to STREAM_TIMEOUT_MS (180 s) and, past it, the
// relay aborts the upstream and ends the 200 with an error frame. Before this
// rule that 200 settled the whole quote on every rail. Timers are shortened
// here (`streamTimeoutMs` on the relay; LLM_STREAM_MAX_MS on a booted server).
//
//   1. prepaid credits, driven through the real credits gate: a stream our
//      limit cut with no usage reported debits nothing; one whose usage frame
//      arrived before the cut debits the delivered usage only; a stream that
//      ends normally debits the hold as before (control); a buyer who leaves
//      mid-stream is decided as before (no mark, the dropped frame).
//   2. an x402 upto payment: the settlement override names the delivered usage,
//      or the smallest settle when no usage was reported.
//   3. a booked PAID server (scripts/lib/paid-wires-rig.js) on every wire it
//      carries (x402 exact on Base, Solana, Algorand, Stellar, the MPP evm
//      wire, a Tempo pull): a stream our limit cuts is settled as signed and
//      its whole charge is booked owed exactly once, also when the payment was
//      settled before the run (settle first); a stream that ends normally books
//      nothing (control).
//
//   node scripts/test-stream-cap-cut.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";
import { join } from "node:path";
process.env.OPENROUTER_API_KEY = "test-key";
process.env.UPSTREAM_COSTS_JSON = "";
process.env.UPSTREAM_COSTS_FILE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url));
delete process.env.OPENROUTER_FLEX;

const K = await import("../src/tools/llm-gateway-kit.js");
const { streamOpenRouterTo, STREAM_DROPPED_FRAME, STREAM_TIME_LIMIT_FRAME } = K;
const { createCredits } = await import("../src/credits.js");
const { meteredUsd, METER_MIN_SETTLE_USD } = await import("../src/gateway-meter.js");
const { streamCapCutOf, streamCapCutOwedUsd, STREAM_CAP_CUT_NOTE } = await import("../src/stream-cap-cut.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;
const content = (t) => frame({ id: "g", model: "m", choices: [{ index: 0, delta: { content: t } }] });
const finish = () => frame({ id: "g", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const usage = (cost) => frame({ id: "g", model: "m", choices: [], usage: { prompt_tokens: 3, completion_tokens: 64, cost } });
const DONE = "data: [DONE]\n\n";

// An upstream that sends `head` at once, then one content frame every `gapMs`
// for as long as it is not aborted (an endless answer), or `tail` and ends.
const upstreamOf = ({ head = [], endless = true, tail = [], gapMs = 20 } = {}) => async (_b, { signal } = {}) => ({ ok: true, status: 200, body: (async function* () {
  for (const f of head) yield new TextEncoder().encode(f);
  for (let i = 0; endless; i++) {
    await sleep(gapMs);
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    yield new TextEncoder().encode(content(` w${i}`));
  }
  for (const f of tail) yield new TextEncoder().encode(f);
})() });

// ---- 1. prepaid credits through the real credits gate ------------------------------
{
  const DIR = join("/tmp", `test-stream-cap-cut-${process.pid}`);
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* first run */ }
  const sessions = { cs_paid: { id: "cs_paid", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "c@x.com" }, metadata: { credits_pack: "credits-20" } } };
  const stripe = { checkout: { sessions: { create: async () => ({ id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } } };
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, onDebit: () => {}, onLoad: () => {}, log: () => {} });
  const KEY = (await cr.claim("cs_paid")).key;
  const PRICE = 0.05;
  const gate = cr.gate((_m, p) => (p === "/v1/chat/completions" ? { priceUsd: PRICE, slug: "v1-chat" } : null));
  // One response object the gate and the relay both use: the gate's header
  // and finish reads, the relay's writeHead/write/end (end emits finish).
  const resOf = (req) => {
    const r = new EventEmitter();
    Object.assign(r, { req, statusCode: 200, headersSent: false, destroyed: false, writableEnded: false, out: "", headers: {},
      setHeader(k, v) { r.headers[k] = v; }, getHeader(k) { return r.headers[k]; }, removeHeader(k) { delete r.headers[k]; },
      writeHead(s) { r.statusCode = s; r.headersSent = true; return r; }, flushHeaders() {},
      write(c) { r.out += String(c); return true; }, end() { if (!r.writableEnded) { r.writableEnded = true; setImmediate(() => r.emit("finish")); } return r; } });
    return r;
  };
  const run = async (fetchUpstream, { during = null, streamTimeoutMs = 400 } = {}) => {
    const req = { method: "POST", path: "/v1/chat/completions", headers: { authorization: `Bearer ${KEY}` }, header(n) { return this.headers[String(n).toLowerCase()]; } };
    const res = resOf(req);
    let nexted = false;
    const before = cr.balance(KEY).balanceUsd;
    gate(req, res, () => { nexted = true; });
    const p = streamOpenRouterTo({ model: "fake/model", messages: [], stream: true }, res, { fetchUpstream, timeoutMs: 300, streamTimeoutMs, holdUntilAnswer: true, req }).then(() => null, (e) => e);
    if (during) { await sleep(during.atMs); during.fn(res); }
    const err = await p;
    await sleep(30);
    const after = cr.balance(KEY);
    return { req, res, err, nexted, charged: Math.round((before - after.balanceUsd) * 1e6) / 1e6, held: after.heldUsd };
  };
  const cut = await run(upstreamOf({ head: [content("The answer")] }));
  ok(cut.nexted && !cut.err && cut.res.statusCode === 200 && cut.res.out.endsWith(STREAM_TIME_LIMIT_FRAME), "credits: a stream our limit cut is a committed 200 that ends with the time-limit frame");
  ok(cut.charged === 0 && cut.held === 0 && streamCapCutOf(cut.req)?.mode === "charge-less" && streamCapCutOf(cut.req)?.chargedUsd === 0, `credits: no usage reported, nothing is debited and the hold goes back (charged ${cut.charged}, held ${cut.held})`);

  const COST = 0.004;
  const metered = await run(upstreamOf({ head: [content("The answer"), usage(COST)] }));
  const expect = meteredUsd({ upstreamUsd: COST, ceilingUsd: PRICE });
  ok(expect > 0 && expect < PRICE && metered.charged === expect && metered.held === 0, `credits: usage reported before the cut, only the delivered usage is debited (${metered.charged} of the ${PRICE} hold, expected ${expect})`);

  const normal = await run(upstreamOf({ head: [content("The answer"), finish(), DONE], endless: false }));
  ok(!normal.err && normal.res.out.endsWith(DONE) && !normal.res.out.includes("stream_time_limit") && streamCapCutOf(normal.req) === null && normal.charged === PRICE, `CONTROL credits: a stream that ends normally is debited the hold as before (${normal.charged})`);

  const gone = await run(upstreamOf({ head: [content("The answer")] }), { streamTimeoutMs: 5000, during: { atMs: 120, fn: (res) => res.emit("close") } });
  ok(streamCapCutOf(gone.req) === null && gone.res.out.endsWith(STREAM_DROPPED_FRAME) && !gone.res.out.includes("stream_time_limit") && gone.charged === PRICE, `CONTROL credits: a buyer who leaves mid-stream is decided as before: no mark, the dropped frame, the hold debited (${gone.charged})`);
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ---- 2. an x402 upto payment: the settlement override --------------------------------
{
  const header = (scheme) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme, network: "eip155:8453" }, payload: {} })).toString("base64");
  const reqOf = (scheme) => ({ headers: { "payment-signature": header(scheme) }, header(n) { return this.headers[String(n).toLowerCase()]; }, __meteredQuoteUsd: 0.2 });
  const resOf = (req) => { const r = new EventEmitter(); Object.assign(r, { req, headersSent: false, out: "", headers: {}, setHeader(k, v) { r.headers[k.toLowerCase()] = v; }, getHeader(k) { return r.headers[k.toLowerCase()]; }, writeHead() { r.headersSent = false; return r; }, flushHeaders() {}, write(c) { r.out += String(c); return true; }, end() { return r; } }); return r; };
  const OVERRIDE = (await import("@x402/core/server")).SETTLEMENT_OVERRIDES_HEADER.toLowerCase();
  const go = async (scheme, head) => { const req = reqOf(scheme); const res = resOf(req); await streamOpenRouterTo({ model: "fake/model", messages: [], stream: true }, res, { fetchUpstream: upstreamOf({ head }), timeoutMs: 300, streamTimeoutMs: 400, holdUntilAnswer: true, req }); return { req, res }; };
  const none = await go("upto", [content("The answer")]);
  ok(JSON.parse(none.res.headers[OVERRIDE] || "{}").amount === `$${METER_MIN_SETTLE_USD.toFixed(6)}` && streamCapCutOf(none.req)?.mode === "charge-less", `upto: no usage reported, the settlement override names the smallest settle (${none.res.headers[OVERRIDE]})`);
  const used = await go("upto", [content("The answer"), usage(0.01)]);
  const want = meteredUsd({ upstreamUsd: 0.01, ceilingUsd: 0.2, settles: true });
  ok(JSON.parse(used.res.headers[OVERRIDE] || "{}").amount === `$${want.toFixed(6)}` && want < 0.2, `upto: usage reported, the override names the delivered usage (${used.res.headers[OVERRIDE]})`);
  const exact = await go("exact", [content("The answer")]);
  ok(!exact.res.headers[OVERRIDE] && streamCapCutOf(exact.req)?.mode === "book" && streamCapCutOwedUsd(exact.req, 0.05) === 0.05, "exact: no override; the whole charge is owed when no usage was reported");
  const exactUsed = await go("exact", [content("The answer"), usage(0.004)]);
  const delivered = meteredUsd({ upstreamUsd: 0.004, ceilingUsd: 0.05, settles: true });
  ok(Math.abs(streamCapCutOwedUsd(exactUsed.req, 0.05) - (0.05 - delivered)) < 1e-9, `exact: usage reported, the charge less the delivered usage is owed (${streamCapCutOwedUsd(exactUsed.req, 0.05)})`);
}

// ---- 3. every wire of a booted paid server --------------------------------------------
{
  const { bootPaidWires, WIRES } = await import("./lib/paid-wires-rig.js");
  const rig = await bootPaidWires({ label: "stream-cap-cut", env: { LLM_STREAM_MAX_MS: "1500", GATEWAY_SETTLE_FIRST: "always" } });
  const HISTORY = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
  const ROUTE = { method: "POST", path: "/v1/chat/completions", body: { model: "openai/gpt-5-nano", messages: [{ role: "user", content: "hi" }], max_tokens: 64, stream: true, model_fallback: false } };
  // An endless streamed chat answer until our limit hangs up, or a normal one.
  let endless = true;
  rig.st.llmHook = async ({ path, j, req, res }) => {
    if (!/chat\/completions/.test(path) || j?.stream !== true) return false;
    rig.st.completions++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (!endless) { for (const f of [content("The"), content(" answer"), finish(), usage(0.000001), DONE]) res.write(f); res.end(); return true; }
    let gone = false;
    req.on("close", () => { gone = true; });
    res.write(content("The"));
    for (let i = 0; !gone && i < 400; i++) { await sleep(25); try { res.write(content(` w${i}`)); } catch { break; } }
    try { res.end(); } catch { /* closed */ }
    return true;
  };
  const owedRows = async () => ((await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || []).filter((r) => String(r.note || "").startsWith(STREAM_CAP_CUT_NOTE));
  try {
    for (const wire of WIRES) {
      for (const settleFirst of [false, true]) {
        const w = await rig.wallet(wire);
        rig.fund(w, 10n ** 12n);
        // A wallet with a paid sale on the books is settled after the run; a
        // fresh one, with the budget mode on (GATEWAY_SETTLE_FIRST=always), is
        // settled before the model call (settle first).
        if (!settleFirst) { const h = await rig.pay(w, HISTORY); if (h.status !== 200) throw new Error(`history call ${h.status}`); await sleep(150); }
        const o0 = { ...rig.outcomesOf(w) };
        const seen = new Set((await owedRows()).map((x) => x.evidence));
        endless = true;
        const ev0 = rig.st.events.length;
        const r = await rig.pay(w, ROUTE);
        const evs = rig.st.events.slice(ev0).map((e) => e.t);
        const settledBefore = evs.indexOf("settle") >= 0 && evs.indexOf("settle") < evs.indexOf("upstream");
        await sleep(600);
        const o1 = rig.outcomesOf(w);
        const rows = await owedRows();
        const mine = rows.filter((x) => !seen.has(x.evidence));
        ok(r.status === 200 && r.text.includes("stream_time_limit") && o1.settled === o0.settled + 1, `${wire}${settleFirst ? " (settled first)" : ""}: a stream our limit cut is a settled 200 ending in the time-limit frame (status ${r.status}, settle ${JSON.stringify(o1)})`);
        if (wire !== "tempo" && wire !== "mpp-evm") ok(settledBefore === settleFirst, `${wire}: the payment settled ${settleFirst ? "before" : "after"} the model call (${evs.join(" > ")})`);
        ok(mine.length === 1 && mine[0].status === "owed" && mine[0].priceUsd > 0 && mine[0].slug === "v1-chat", `${wire}${settleFirst ? " (settled first)" : ""}: the whole charge is booked owed exactly once (${mine.length} row(s): ${JSON.stringify(mine.map((x) => ({ slug: x.slug, usd: x.priceUsd, net: x.network, ev: String(x.evidence).slice(0, 14) })))})`);
        endless = false;
        const good = await rig.pay(w, ROUTE);
        await sleep(400);
        const after = await owedRows();
        ok(good.status === 200 && good.text.includes('"content":" answer"') && !good.text.includes("stream_time_limit") && after.length === rows.length, `CONTROL ${wire}: a stream that ends normally books nothing owed (${after.length - rows.length} new row(s))`);
      }
    }
  } catch (e) { ok(false, `paid wires: ${e?.stack || e}`); for (const l of rig.log().split("\n").filter(Boolean).slice(-20)) console.error("  server:", l.slice(0, 300)); }
  finally { await rig.stop(); }
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
