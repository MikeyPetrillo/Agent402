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
//      limit cut with no usage reported debits the delivered estimate, or the
//      hold as signed when no cost row prices it, never zero; one whose usage frame
//      arrived before the cut debits the delivered usage only; a stream that
//      ends normally debits the hold as before (control); a buyer who leaves
//      mid-stream is decided as before (no mark, the dropped frame).
//   2. an x402 upto payment: the settlement override names the delivered usage
//      (reported, else estimated), never zero; with neither, the quote as signed.
//   3. a booked PAID server (scripts/lib/paid-wires-rig.js) on every wire it
//      carries (x402 exact on Base, Solana, Algorand, Stellar, the MPP evm
//      wire, a Tempo pull): a stream our limit cuts is settled as signed and
//      its undelivered part (the charge less the delivered estimate, no usage
//      frame having arrived) is booked owed exactly once, also when the payment was
//      settled before the run (settle first); a stream that ends normally books
//      nothing (control).
//   4. a settle-first payment's resend (the same payment sent again after its
//      run failed, served under its credit): its debt row is held void for the
//      run, and when our limit cuts the resend's stream the undelivered part
//      is owed on that row, once (the settlement's evidence is unique).
//   5. the fold that books it (oweUndeliveredOnServedVoid over the real refund
//      ledger): owed once at the part from the served note or the hold; a
//      second booking changes nothing; an owed, sending or paid row, and a
//      void row under another note, are untouched.
//   6. a card (the real MPP stripe gate): the capture comes after the answer
//      ends, so a cut stream captures its delivered part only, or nothing
//      (no usage reported, or under the card minimum), and no card row is
//      ever booked owed (a card buyer names no wallet to repay); a stream that
//      ends normally captures the signed amount (control).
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
const { streamCapCutOf, streamCapCutOwedUsd, STREAM_CAP_CUT_NOTE, deliveredTextChars, collectDelivered } = await import("../src/stream-cap-cut.js");
const { deliveredUsageEstimateUsd } = K;
// A model the example cost table prices (docs/example-upstream-costs.json).
const ROW_MODEL = "openai/gpt-6.1-terra";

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
  const run = async (fetchUpstream, { during = null, streamTimeoutMs = 400, model = "fake/model" } = {}) => {
    const req = { method: "POST", path: "/v1/chat/completions", headers: { authorization: `Bearer ${KEY}` }, header(n) { return this.headers[String(n).toLowerCase()]; } };
    const res = resOf(req);
    let nexted = false;
    const before = cr.balance(KEY).balanceUsd;
    gate(req, res, () => { nexted = true; });
    const p = streamOpenRouterTo({ model, messages: [{ role: "user", content: "hi" }], stream: true }, res, { fetchUpstream, timeoutMs: 300, streamTimeoutMs, holdUntilAnswer: true, req }).then(() => null, (e) => e);
    if (during) { await sleep(during.atMs); during.fn(res); }
    const err = await p;
    await sleep(30);
    const after = cr.balance(KEY);
    return { req, res, err, nexted, charged: Math.round((before - after.balanceUsd) * 1e6) / 1e6, held: after.heldUsd };
  };
  const cut = await run(upstreamOf({ head: [content("The answer")] }));
  ok(cut.nexted && !cut.err && cut.res.statusCode === 200 && cut.res.out.endsWith(STREAM_TIME_LIMIT_FRAME), "credits: a stream our limit cut is a committed 200 that ends with the time-limit frame");
  ok(cut.charged === PRICE && cut.held === 0 && streamCapCutOf(cut.req)?.mode === "full", `credits: no usage reported and no cost row to estimate it, the hold is debited as signed, never zero (charged ${cut.charged}, held ${cut.held}, ${streamCapCutOf(cut.req)?.mode})`);
  // A model with a cost row: the delivered estimate (prompt plus the answer
  // text that reached the buyer), held to the hold.
  const est = await run(upstreamOf({ head: [content("The answer")] }), { model: ROW_MODEL });
  const estCut = streamCapCutOf(est.req);
  const estChars = deliveredTextChars(est.res.out);
  const estWant = meteredUsd({ upstreamUsd: deliveredUsageEstimateUsd({ model: ROW_MODEL, messages: [{ role: "user", content: "hi" }], stream: true }, collectDelivered(est.res.out)), ceilingUsd: PRICE });
  ok(estChars > 20 && estCut?.mode === "charge-less" && estCut?.basis === "estimated" && est.charged > 0 && est.charged === estWant && est.held === 0, `credits: no usage reported, the delivered estimate is debited, never zero (charged ${est.charged}, expected ${estWant}, ${estChars} chars delivered)`);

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

// ---- 1b. the delivered text an estimate counts, whatever field carries it ------------
// Answer text sent as content parts, and reasoning sent as reasoning_details
// (its text and summary, and an encrypted item's data at the bytes its base64
// encodes), counts like the same text in the content string; a frame with no
// answer text counts nothing.
{
  const choice = (delta) => frame({ id: "g", model: "m", choices: [{ index: 0, delta }] });
  const T = "x".repeat(400);
  const plain = deliveredTextChars(choice({ content: T }));
  ok(plain === 400, `control: the content string counts its characters (${plain})`);
  const parts = deliveredTextChars(choice({ content: [{ type: "text", text: T.slice(0, 200) }, { type: "text", text: T.slice(200) }] }));
  ok(parts === plain, `content sent as parts counts each part's text like the content string (${parts})`);
  const details = deliveredTextChars(choice({ reasoning_details: [{ type: "reasoning.text", text: T }, { type: "reasoning.summary", summary: T }] }));
  ok(details === 2 * plain, `reasoning_details count each item's text and summary (${details})`);
  const enc = deliveredTextChars(choice({ reasoning_details: [{ type: "reasoning.encrypted", data: "Z".repeat(400) }] }));
  ok(enc === 300, `an encrypted reasoning item counts the bytes its base64 data encodes (${enc})`);
  const msgParts = deliveredTextChars(frame({ id: "g", choices: [{ index: 0, message: { content: [{ type: "text", text: T }] } }] }));
  ok(msgParts === plain, `a message's content parts count too (${msgParts})`);
  ok(deliveredTextChars(choice({ role: "assistant" })) === 0 && deliveredTextChars(choice({ content: [{ type: "image_url", image_url: { url: "data:x" } }] })) === 0 && deliveredTextChars(choice({ reasoning_details: [{ type: "reasoning.encrypted" }] })) === 0,
    "control: a frame with no answer text, or a part or item with none, counts nothing");
  const twice = deliveredTextChars(choice({ reasoning: T, reasoning_content: T, reasoning_details: [{ type: "reasoning.text", text: T }] }));
  ok(twice === plain && deliveredTextChars(choice({ reasoning: T, reasoning_content: T })) === plain && deliveredTextChars(choice({ reasoning: T, reasoning_details: [{ type: "reasoning.encrypted", data: "Z".repeat(400) }] })) === plain + 300,
    `one reasoning text sent under several names counts once, beside its sealed part (${twice})`);
  ok(deliveredTextChars(frame({ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "Z".repeat(400) } })) === 300 && deliveredTextChars(frame({ type: "response.output_item.done", item: { type: "reasoning", encrypted_content: "Z".repeat(400) } })) === 300
    && deliveredTextChars(frame({ type: "response.output_item.added", item: { type: "reasoning", encrypted_content: "Z".repeat(400) } })) === 0,
    "sealed reasoning counts on the Messages and Responses wires too, a finished item once");
  const body = { model: ROW_MODEL, messages: [{ role: "user", content: "hi" }], stream: true };
  const usdOf = (delta) => deliveredUsageEstimateUsd(body, collectDelivered(choice(delta)));
  ok(usdOf({ content: [{ type: "text", text: T.slice(0, 200) }, { type: "text", text: T.slice(200) }] }) === usdOf({ content: T }) && usdOf({ reasoning_details: [{ type: "reasoning.text", text: T }, { type: "reasoning.summary", summary: T }] }) > usdOf({ content: T }),
    "the delivered estimate prices parts and reasoning_details like the content string");
  // Tokens, never a fixed number of characters: an answer in another script is
  // several times the tokens of as many characters of English, and neither
  // figure passes what a tokenizer reads in the text.
  const { deliveredTokens } = K;
  const { countTokens } = await import("gpt-tokenizer/model/gpt-4o");
  const en = "The meeting moved to Thursday because the room was already booked. ".repeat(600);
  const zh = "\u4eca\u5929\u7684\u4f1a\u8bae\u6539\u5230\u661f\u671f\u56db\uff0c\u56e0\u4e3a\u623f\u95f4\u5df2\u7ecf\u88ab\u9884\u8ba2\u4e86\u3002".repeat(3000);
  for (const [name, text] of [["English", en], ["Chinese", zh], ["digits", "7 ".repeat(6000)]]) {
    const exact = countTokens(text), got = deliveredTokens({ texts: [text] });
    ok(got <= exact && got >= exact * 0.97, `${name}: the delivered tokens are the tokenizer's count (${got}, exact ${exact}, ${Math.ceil(text.length / 4)} at four characters each)`);
  }
  const pieces = []; for (let i = 0; i < en.length; i += 3) pieces.push(en.slice(i, i + 3));
  ok(deliveredTokens({ texts: pieces }) === deliveredTokens({ texts: [en] }), "an answer sent in many small deltas counts as the text it spells");
  ok(deliveredTokens({ texts: ["a <|endoftext|> b"] }) > 0 && deliveredTokens() === 0 && deliveredTokens({ sealed: 400 }) === 100, "a control token spelled in an answer is ordinary text; sealed reasoning counts by its bytes");
}

// ---- 1c. pictures, control tokens and reasoning the buyer asked not to be sent ------------
{
  const pic = { type: "image_url", image_url: { url: "https://x.example/a.png", detail: "high" } };
  const bodyOf = (n) => ({ model: ROW_MODEL, stream: true, messages: [{ role: "user", content: [{ type: "text", text: "describe" }, ...Array(n).fill(pic)] }] });
  const said = collectDelivered(content("A cat."));
  const usd = (b) => deliveredUsageEstimateUsd(b, said);
  const row = K.costFor(ROW_MODEL, 10);
  const perPicture = (K.imageTokensOfBody(bodyOf(10), 10) / 1e6) * row.prompt * K.tokenizerFactor(ROW_MODEL);
  ok(perPicture > 0 && usd(bodyOf(10)) - usd(bodyOf(0)) >= perPicture * 0.99, `ten pictures in the prompt are in the delivered estimate (${usd(bodyOf(0))} -> ${usd(bodyOf(10))})`);
  ok(K.imagesInBody({ messages: [{ content: [{ type: "tool_result", content: [{ type: "image" }, { type: "image" }] }, { type: "image" }] }] }) === 3 && K.imagesInBody({ input: [{ content: [{ type: "input_image" }] }, { output: [{ type: "input_image" }] }] }) === 2 && K.imagesInBody({ messages: [{ content: "x" }] }) === 0, "counted on every wire, a tool result's too");
  const raw = { model: ROW_MODEL, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: "QUJD".repeat(50_000) } }] }] };
  const probed = { ...raw, [K.LINK_PROBE]: { model: ROW_MODEL, messages: [{ role: "user", content: [{ type: "image" }] }] } };
  ok(usd(probed) < usd(raw), `a picture carried in the request is priced as a picture, never as its base64 text (${usd(probed)} < ${usd(raw)})`);

  const spelled = "a <|endoftext|> b";
  let threw = null;
  try { K.validateRerankRequest({ query: spelled, documents: [spelled] }); K.validateEmbeddingsRequest({ input: spelled }); } catch (e) { threw = e; }
  ok(threw === null && K.embeddingsUpstreamCost({ model: "text-embedding-3-small", input: [spelled] }).tokens > 3, `a control token spelled in a rerank or embeddings input is ordinary text (${threw?.message || "taken"})`);

  // reasoning.exclude: asked of the upstream, taken out of the buyer's stream, counted when our limit cuts it.
  const think = (t, more = {}) => frame({ id: "g", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning: t, reasoning_details: [{ type: "reasoning.text", text: t }], ...more } }] });
  const thought = "Let me weigh each of the options in turn before answering. ".repeat(200);
  const run = async (reasoning) => {
    const req = { headers: {}, header: () => undefined };
    const res = Object.assign(new EventEmitter(), { req, headersSent: false, out: "", setHeader() {}, getHeader() {}, writeHead() { return res; }, flushHeaders() {}, write(c) { res.out += String(c); return true; }, end() { return res; } });
    let asked = null;
    const up = upstreamOf({ head: [think(thought), think(" last", { content: "The answer" })] });
    await streamOpenRouterTo({ model: ROW_MODEL, messages: [{ role: "user", content: "hi" }], stream: true, ...(reasoning ? { reasoning } : {}) }, res, { fetchUpstream: (b, o) => { asked = b; return up(b, o); }, timeoutMs: 300, streamTimeoutMs: 400, holdUntilAnswer: true, req });
    return { asked, out: res.out, usd: streamCapCutOf(req)?.upstreamUsd };
  };
  const hid = await run({ effort: "high", exclude: true }), shown = await run({ effort: "high" });
  ok(hid.asked.reasoning.exclude === false && hid.asked.reasoning.effort === "high" && !/weigh|reasoning/.test(hid.out) && /The answer/.test(hid.out), "reasoning the buyer excludes never reaches its stream");
  ok(/weigh/.test(shown.out) && hid.usd > 0 && Math.abs(hid.usd - shown.usd) <= shown.usd * 0.15, `and a cut stream is billed for it as for reasoning it was shown (${hid.usd}, ${shown.usd})`);
  const { hideReasoning, newDelivered } = await import("../src/stream-cap-cut.js");
  const keep = `: ping\n\n${content('say "reasoning" aloud')}${usage(0.01)}${DONE}`;
  ok(hideReasoning(keep, newDelivered()) === keep, "control: text that only says the word, the usage frame and comments pass unchanged");
}

// ---- 2. an x402 upto payment: the settlement override --------------------------------
{
  const header = (scheme) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme, network: "eip155:8453" }, payload: {} })).toString("base64");
  const reqOf = (scheme) => ({ headers: { "payment-signature": header(scheme) }, header(n) { return this.headers[String(n).toLowerCase()]; }, __meteredQuoteUsd: 0.2 });
  const resOf = (req) => { const r = new EventEmitter(); Object.assign(r, { req, headersSent: false, out: "", headers: {}, setHeader(k, v) { r.headers[k.toLowerCase()] = v; }, getHeader(k) { return r.headers[k.toLowerCase()]; }, writeHead() { r.headersSent = false; return r; }, flushHeaders() {}, write(c) { r.out += String(c); return true; }, end() { return r; } }); return r; };
  const OVERRIDE = (await import("@x402/core/server")).SETTLEMENT_OVERRIDES_HEADER.toLowerCase();
  const go = async (scheme, head, model = "fake/model") => { const req = reqOf(scheme); const res = resOf(req); await streamOpenRouterTo({ model, messages: [{ role: "user", content: "hi" }], stream: true }, res, { fetchUpstream: upstreamOf({ head }), timeoutMs: 300, streamTimeoutMs: 400, holdUntilAnswer: true, req }); return { req, res }; };
  const none = await go("upto", [content("The answer")]);
  ok(!none.res.headers[OVERRIDE] && streamCapCutOf(none.req)?.mode === "full", `upto: no usage reported and no cost row to estimate it, no override: the quote settles as signed, never the smallest settle (${none.res.headers[OVERRIDE]})`);
  const est = await go("upto", [content("The answer")], ROW_MODEL);
  const estUsd = deliveredUsageEstimateUsd({ model: ROW_MODEL, messages: [{ role: "user", content: "hi" }], stream: true }, collectDelivered(est.res.out));
  const estWant = Math.min(0.2, Math.max(meteredUsd({ upstreamUsd: estUsd, ceilingUsd: 0.2, settles: true }), METER_MIN_SETTLE_USD));
  ok(estUsd > 0 && JSON.parse(est.res.headers[OVERRIDE] || "{}").amount === `$${estWant.toFixed(6)}` && streamCapCutOf(est.req)?.basis === "estimated", `upto: no usage reported, the override names the delivered estimate (${est.res.headers[OVERRIDE]}, expected $${estWant.toFixed(6)})`);
  const used = await go("upto", [content("The answer"), usage(0.01)]);
  const want = meteredUsd({ upstreamUsd: 0.01, ceilingUsd: 0.2, settles: true });
  ok(JSON.parse(used.res.headers[OVERRIDE] || "{}").amount === `$${want.toFixed(6)}` && want < 0.2, `upto: usage reported, the override names the delivered usage (${used.res.headers[OVERRIDE]})`);
  const exact = await go("exact", [content("The answer")]);
  ok(!exact.res.headers[OVERRIDE] && streamCapCutOf(exact.req)?.mode === "full" && streamCapCutOwedUsd(exact.req, 0.05) === 0, "exact: no usage reported and no cost row, charged as signed: nothing is owed, never the whole charge");
  const exactEst = await go("exact", [content("The answer")], ROW_MODEL);
  const exactEstUsd = deliveredUsageEstimateUsd({ model: ROW_MODEL, messages: [{ role: "user", content: "hi" }], stream: true }, collectDelivered(exactEst.res.out));
  const exactDelivered = meteredUsd({ upstreamUsd: exactEstUsd, ceilingUsd: 0.05, settles: true });
  const exactOwed = streamCapCutOwedUsd(exactEst.req, 0.05);
  ok(streamCapCutOf(exactEst.req)?.mode === "book" && exactDelivered > 0 && exactOwed > 0 && exactOwed < 0.05 && Math.abs(exactOwed - (0.05 - exactDelivered)) < 1e-6, `exact: no usage reported, only the undelivered part (the charge less the delivered estimate) is owed (${exactOwed})`);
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
  let failNext = false;
  rig.st.llmHook = async ({ path, j, req, res }) => {
    if (!/chat\/completions/.test(path) || j?.stream !== true) return false;
    rig.st.completions++;
    if (failNext) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "upstream failed" } })); return true; }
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
        const listUsd = Number(await rig.priceOf({ wire: "evm" }, ROUTE)) / 1e6;
        ok(mine.length === 1 && mine[0].status === "owed" && mine[0].priceUsd > 0 && mine[0].priceUsd < listUsd && /delivered usage estimated/.test(String(mine[0].note || "")) && mine[0].slug === "v1-chat", `${wire}${settleFirst ? " (settled first)" : ""}: the undelivered part (under the $${listUsd} charge, the delivered usage estimated with no usage frame) is booked owed exactly once (${mine.length} row(s): ${JSON.stringify(mine.map((x) => ({ slug: x.slug, usd: x.priceUsd, net: x.network, ev: String(x.evidence).slice(0, 14) })))})`);
        endless = false;
        const good = await rig.pay(w, ROUTE);
        await sleep(400);
        const after = await owedRows();
        ok(good.status === 200 && good.text.includes('"content":" answer"') && !good.text.includes("stream_time_limit") && after.length === rows.length, `CONTROL ${wire}: a stream that ends normally books nothing owed (${after.length - rows.length} new row(s))`);
      }
    }
    // ---- 4. a settle-first payment's resend whose stream our limit cuts ----
    {
      const rowsOf = async (tx) => ((await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || []).filter((x) => String(x.evidence || "").toLowerCase() === String(tx || "").toLowerCase());
      const w = await rig.wallet("evm");
      rig.fund(w, 10n ** 12n);
      const cred = await rig.credentialFor(w, ROUTE);
      failNext = true;
      const first = await rig.send(ROUTE, cred);
      failNext = false;
      const tx = first.json?.transaction;
      await sleep(400);
      const before = await rowsOf(tx);
      ok(first.status === 502 && first.json?.charged === true && first.json?.retry === "same-payment" && /^0x[0-9a-f]{64}$/i.test(tx || "") && before.length === 1 && before[0].status === "owed" && /^settle-first-failed/.test(before[0].note || ""),
        `resend setup: a settle-first run that fails is charged and owed under its class (${first.status}, ${JSON.stringify(before.map((x) => ({ s: x.status, n: x.note })))})`);
      endless = true;
      const again = await rig.send(ROUTE, cred);
      let carried = null;
      try { carried = JSON.parse(Buffer.from(String(again.headers.get("payment-response") || ""), "base64").toString("utf8"))?.transaction || null; } catch { carried = null; }
      await sleep(800);
      const after = await rowsOf(tx);
      ok(again.status === 200 && again.text.includes("stream_time_limit") && String(carried || "").toLowerCase() === String(tx).toLowerCase(),
        `reachable: the resend is served under its credit, cut by our limit, and carries the first settlement's receipt (${again.status}, receipt tx ${String(carried).slice(0, 12)})`);
      ok(after.length === 1 && after[0].status === "owed" && String(after[0].note || "").startsWith(STREAM_CAP_CUT_NOTE) && after[0].priceUsd > 0 && after[0].priceUsd <= before[0].priceUsd && after[0].httpStatus === 200,
        `a settle-first resend our limit cut: its undelivered part is owed on the payment's one row, once (${JSON.stringify(after.map((x) => ({ s: x.status, usd: x.priceUsd, n: x.note })))})`);
      endless = false;
      const third = await rig.send(ROUTE, cred);
      await sleep(400);
      const later = await rowsOf(tx);
      ok(later.length === 1 && later[0].status === "owed" && later[0].priceUsd === after[0].priceUsd && later[0].note === after[0].note,
        `CONTROL: the same payment sent once more changes nothing on the owed row (${third.status}; ${JSON.stringify(later.map((x) => ({ s: x.status, usd: x.priceUsd })))})`);
    }
  } catch (e) { ok(false, `paid wires: ${e?.stack || e}`); for (const l of rig.log().split("\n").filter(Boolean).slice(-20)) console.error("  server:", l.slice(0, 300)); }
  finally { await rig.stop(); }
}

// ---- 5. the fold over the real refund ledger -------------------------------------------
{
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  process.env.REFUND_DB_DIR = mkdtempSync(join(tmpdir(), "stream-cap-fold-"));
  const L = await import("../src/refund-ledger.js");
  const { oweUndeliveredOnServedVoid } = await import("../src/stream-cap-cut.js");
  const { RESEND_SERVED_NOTE } = await import("../src/idempotency.js");
  const { settleFirstFailedNote, SETTLE_FIRST_RESEND_HOLD } = await import("../src/settle-first.js");
  const failNote = settleFirstFailedNote(502);
  const hold = `${SETTLE_FIRST_RESEND_HOLD} [attempt 0a1b2c3d]`;
  const held = `${failNote}; ${hold}`;
  const served = `${failNote}; ${RESEND_SERVED_NOTE}`;
  const capNote = `${STREAM_CAP_CUT_NOTE}: our stream limit ended the answer; the undelivered part is owed`;
  let n = 0;
  const book = async () => {
    n++;
    const tx = "0x" + (await import("node:crypto")).randomBytes(32).toString("hex");
    await L.recordRefundOwed({ slug: "v1-chat", network: "eip155:8453", payer: "0x" + "b".repeat(40), priceUsd: 0.05, tx, httpStatus: 502, synthetic: false, wire: "x402", note: failNote });
    return tx;
  };
  const rowOf = (tx) => L.refundByEvidence(tx);
  const fold = (tx) => oweUndeliveredOnServedVoid(L.owePartOfVoid, tx, { fromNotes: [served, held], priceUsd: 0.02, note: capNote });
  const snap = (r) => JSON.stringify({ s: r?.status, usd: r?.priceUsd, n: r?.note, st: r?.httpStatus });
  // Served (the hold renoted to the served note).
  const a = await book();
  ok((await L.voidOwedForServe(a, hold)) === true && (await L.renoteVoidRefund(a, held, served)) === true && rowOf(a)?.status === "void", "fold setup: the debt is held for the resend and noted served");
  const first = await fold(a);
  const r1 = rowOf(a);
  ok(first === true && r1.status === "owed" && r1.priceUsd === 0.02 && r1.note === capNote && r1.httpStatus === 200, `a served void row is owed at the undelivered part (${snap(r1)})`);
  const second = await fold(a);
  ok(second === false && snap(rowOf(a)) === snap(r1), `a second booking changes nothing (${snap(rowOf(a))})`);
  // The hold whose served note did not land: the run was served, the part is owed.
  const b = await book();
  await L.voidOwedForServe(b, hold);
  ok((await fold(b)) === true && rowOf(b).status === "owed" && rowOf(b).priceUsd === 0.02, `a row still under its hold is owed at the part (${snap(rowOf(b))})`);
  // Controls: owed, sending, paid, and a void row under another note.
  const c = await book();
  const cBefore = snap(rowOf(c));
  ok((await fold(c)) === false && snap(rowOf(c)) === cBefore, `CONTROL: an owed row (the whole charge) is untouched (${cBefore})`);
  const d = await book();
  await L.claimRefundForSend(rowOf(d).id);
  const dBefore = snap(rowOf(d));
  ok(rowOf(d).status === "sending" && (await fold(d)) === false && snap(rowOf(d)) === dBefore, `CONTROL: a sending row is untouched (${dBefore})`);
  const e2 = await book();
  await L.claimRefundForSend(rowOf(e2).id);
  await L.markRefundPaid(rowOf(e2).id, "0x" + "c".repeat(64));
  const eBefore = snap(rowOf(e2));
  ok(rowOf(e2).status === "paid" && (await fold(e2)) === false && snap(rowOf(e2)) === eBefore, `CONTROL: a paid row is untouched (${eBefore})`);
  const f = await book();
  await L.voidOwedForServe(f, "voided for another reason");
  const fBefore = snap(rowOf(f));
  ok((await fold(f)) === false && snap(rowOf(f)) === fBefore, `CONTROL: a void row under another note is untouched (${fBefore})`);
}

// ---- 6. a card: the real MPP stripe gate captures the delivered part only ----------------
{
  process.env.STRIPE_SECRET_KEY = "sk_test_fakekey";
  process.env.STRIPE_PROFILE_ID = "profile_test_fake";
  const express = (await import("express")).default;
  const { createHmac } = await import("node:crypto");
  const Stripe = (await import("stripe")).default;
  const { Challenge, Credential, Store } = await import("mppx");
  const { stripe: stripeMethods } = await import("mppx/server");
  const { createStripeGate, settleStripeCredential, STRIPE_MIN_USD } = await import("../src/mpp-stripe.js");
  const { createReplayGuard } = await import("../src/replay-guard.js");
  const { markStreamCapCut, cardCaptureCents } = await import("../src/stream-cap-cut.js");
  const SECRET = createHmac("sha256", process.env.STRIPE_SECRET_KEY).update("mpp-challenge-signing").digest("base64");
  const REALM = "agent402.tools";
  const testMethod = stripeMethods.spt({ client: new Stripe("sk_test_fakekey"), networkId: process.env.STRIPE_PROFILE_ID, paymentMethodTypes: ["card"], livemode: false, store: Store.memory() });
  let seq = 0;
  const cred = (spt) => Credential.serialize({ challenge: Challenge.fromMethod(testMethod, { realm: REALM, expires: new Date(Date.now() + 60_000 + seq++), request: { amount: "5.00", currency: "usd", decimals: 2, networkId: process.env.STRIPE_PROFILE_ID, paymentMethodTypes: ["card"] }, secretKey: SECRET }), payload: { type: "spt", spt } });
  // A stub Stripe client: what each capture asked for.
  const captured = [];
  const client = { paymentIntents: { create: async (params) => { captured.push({ spt: params.shared_payment_granted_token, amount: params.amount }); return { id: `pi_stub_${captured.length}`, status: "succeeded", lastResponse: { headers: {} } }; } } };
  const finals = [];
  const app = express();
  app.use((req, res, next) => { res.on("finish", () => finals.push({ spt: (() => { try { return Credential.deserialize(req.headers.authorization).payload.spt; } catch { return null; } })(), status: res.statusCode, settled: req.stripeSettled === true, waived: req.stripeCaptureWaived === true, charged: res.getHeader("X-Charged-Usd") ?? null, usage: req.__meteredUsageUsd ?? null })); next(); });
  app.use(createStripeGate({ secretKey: SECRET, realm: REALM, priceFor: (m, p) => (p === "/stream" ? { priceUsd: 5.0, identityBound: false } : null), checkToken: async () => ({ ok: true }), replayGuard: createReplayGuard(),
    validate: async (auth) => ({ ok: true, validation: { spt: Credential.deserialize(auth).payload.spt } }),
    settle: (auth, opts) => settleStripeCredential(auth, { client, ...(opts || {}) }) }));
  // The route: a stream our limit cuts (usage as the header names), or one that ends.
  app.post("/stream", (req, res) => {
    const mode = req.headers["x-mode"];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(content("The"));
    if (mode !== "full") markStreamCapCut(req, res, { upstreamUsd: mode === "none" ? null : Number(mode) });
    res.end(mode === "full" ? DONE : frame({ error: { code: "stream_time_limit" } }));
  });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}/stream`;
  const post = (spt, mode) => fetch(url, { method: "POST", headers: { Authorization: cred(spt), "x-mode": mode } }).then(async (r) => ({ status: r.status, text: await r.text(), receipt: r.headers.get("payment-receipt") }));
  const fin = (spt) => finals.find((x) => x.spt === spt);
  const capOf = (spt) => captured.filter((x) => x.spt === spt);
  const w0 = console.warn, l0 = console.log; console.warn = () => {}; console.log = (...a) => { if (!/^\[mpp-stripe\]/.test(String(a[0]))) l0(...a); };
  try {
    // Usage that delivers well under the signed $5.00, above the card minimum.
    let mid = null;
    for (const u of [0.05, 0.1, 0.2, 0.4, 0.8]) { const fake = {}; markStreamCapCut(Object.assign(fake, { stripeSettling: true }), null, { upstreamUsd: u }); const c = cardCaptureCents(fake, 500, Math.round(STRIPE_MIN_USD * 100)); if (c >= 50 && c < 500) { mid = { u, c }; break; } }
    ok(!!mid, `a usage figure that delivers between the card minimum and the signed amount exists (${JSON.stringify(mid)})`);
    const none = await post("spt_none", "none");
    await sleep(100);
    ok(none.status === 200 && none.text.includes("stream_time_limit") && capOf("spt_none").length === 1 && capOf("spt_none")[0].amount === 500 && !!none.receipt && fin("spt_none")?.settled === true && fin("spt_none")?.waived === false,
      `card: a stream our limit cut with nothing known of its delivered usage is captured as signed, never zero (${none.status}, ${JSON.stringify(capOf("spt_none"))}, ${JSON.stringify(fin("spt_none"))})`);
    const part = await post("spt_part", String(mid.u));
    await sleep(100);
    ok(part.status === 200 && capOf("spt_part").length === 1 && capOf("spt_part")[0].amount === mid.c && !!part.receipt && fin("spt_part")?.settled === true && fin("spt_part")?.usage === mid.c / 100 && fin("spt_part")?.charged === (mid.c / 100).toFixed(6),
      `card: a cut stream with usage captures the delivered part only, and the books read it (${JSON.stringify(capOf("spt_part"))}, ${JSON.stringify(fin("spt_part"))})`);
    const tiny = await post("spt_tiny", "0.000001");
    await sleep(100);
    ok(tiny.status === 200 && capOf("spt_tiny").length === 1 && capOf("spt_tiny")[0].amount === Math.round(STRIPE_MIN_USD * 100) && fin("spt_tiny")?.settled === true && fin("spt_tiny")?.waived === false, `card: a cut stream whose delivered part is under the card minimum captures the minimum, never nothing (${JSON.stringify(capOf("spt_tiny"))}, ${JSON.stringify(fin("spt_tiny"))})`);
    const full = await post("spt_full", "full");
    await sleep(100);
    ok(full.status === 200 && capOf("spt_full").length === 1 && capOf("spt_full")[0].amount === 500 && fin("spt_full")?.settled === true && fin("spt_full")?.usage === null && fin("spt_full")?.charged === null,
      `CONTROL card: a stream that ends normally captures the signed amount (${JSON.stringify(capOf("spt_full"))})`);
  } finally { console.warn = w0; console.log = l0; server.close(); }
  // A cut card stream owes nothing on the 200 path: the capture already took the delivered part.
  const cutReq = { stripeSettling: true };
  markStreamCapCut(cutReq, null, { upstreamUsd: 0.4 });
  ok(streamCapCutOf(cutReq)?.mode === "card-capture-less" && streamCapCutOwedUsd(cutReq, 5) === 0, "a cut card stream books nothing owed on the 200 path (the capture already took less)");
  const unknownReq = { stripeSettling: true };
  markStreamCapCut(unknownReq, null, { upstreamUsd: null });
  ok(streamCapCutOf(unknownReq)?.mode === "full" && cardCaptureCents(unknownReq, 500, 50) === 500 && streamCapCutOwedUsd(unknownReq, 5) === 0, "a cut card stream with nothing known of its usage captures as signed and owes nothing");
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
