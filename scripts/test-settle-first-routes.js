#!/usr/bin/env node
// Settle first beyond the /v1 model routes (src/settle-first.js; server.js
// settleFirstCountedSlugs): web search and answer, image generation,
// speech, transcription and judgment. One PAID-mode server
// (scripts/lib/paid-wires-rig.js) whose stub facilitators record every settle
// call and whose stub upstreams (Brave, the images, speech and transcription
// APIs, the judgment API, the sandbox API) record every call they are sent,
// so the ORDER of the two is read, not inferred. For each route:
//   - a wallet that never paid: its payment is settled BEFORE the upstream call;
//   - a buyer's own mistake is refused before any settle call or upstream call;
//   - the upstream failing after the settlement is booked owed under the class
//     settle-first-failed, and the answer says so;
//   - the same payment sent again runs once more with no settle call and voids
//     that debt;
//   - a payment that does not settle runs no upstream call.
// A second boot with GATEWAY_SETTLE_FIRST=off shows the same calls run the
// upstream first, as before; a third (the default budget mode) shows a catalog
// route's unsettled runs feed the same budget meter and the same per-wallet
// count the /v1 routes do.
//
//   node scripts/test-settle-first-routes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, rig = null;
const fail = async (m) => { console.error(`FAIL - ${m}`); for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-25)) console.error("  server:", l.slice(0, 300)); await rig?.stop().catch(() => {}); process.exit(1); };
const ok = async (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else await fail(m); };
const CLASS = "settle-first-failed";
const decode = (h) => { try { return JSON.parse(Buffer.from(String(h), "base64").toString("utf8")); } catch { return null; } };

// A one-second silent 16 kHz mono WAV: a file the transcription route can read.
function silentWav(seconds = 1, rate = 16000) {
  const n = seconds * rate, data = Buffer.alloc(n * 2), h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
function multipart(fields, file) {
  const b = "----a402" + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.buf, Buffer.from(`\r\n--${b}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${b}` };
}

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Each route: how a good call, a buyer's mistake and an upstream failure look.
const ROUTES = [
  { slug: "search", route: { method: "GET", path: "/api/search?q=x402%20payments" }, host: "api.search.brave.com",
    bad: { method: "GET", path: "/api/search?q=x402%20payments" }, badPath: `/api/search?q=${encodeURIComponent(Array.from({ length: 60 }, (_, i) => `w${i}`).join(" "))}` },
  { slug: "answer", route: { method: "GET", path: "/api/answer?q=what%20is%20x402" }, host: "api.search.brave.com", noServe: true },
  { slug: "image-gen", route: { method: "POST", path: "/api/image-gen", body: { prompt: "a red square" } }, host: "llm", badBody: { prompt: "" } },
  { slug: "tts-lite", route: { method: "POST", path: "/api/tts-lite", body: { text: "hello there" } }, host: "llm", badBody: { text: "" } },
  { slug: "second-opinion", route: { method: "POST", path: "/api/second-opinion", body: { question: "Should I sign a two-year lease?" } }, host: "llm", badBody: { question: "" } },
  { slug: "image-describe", route: { method: "POST", path: "/api/image-describe", body: { question: "What is in this photo?", image: PNG_1PX } }, host: "llm", badBody: { question: "What is in this photo?" } },
  { slug: "judge", route: { method: "POST", path: "/v1/judge", body: { state: "The export button crashes in Safari.", questions: { repro: { type: "noul", instructions: "Does the report give steps to reproduce?" } } } }, host: "api.typesafe.ai", badBody: { questions: { repro: { type: "noul", instructions: "x" } } } },
];

// The stub upstreams' behavior: `failing` (a set of hosts) answers 500.
const failing = new Set();
let soFails = false; // the models answer and are billed, and their replies cannot be combined
function installUpstreams() {
  rig.st.upHook = async ({ host, path, j, res, reply }) => {
    if (failing.has(host)) { reply(500, { error: "stub upstream failure" }); return true; }
    if (host === "api.search.brave.com" && path.startsWith("/res/v1/web/search")) { reply(200, { web: { results: [{ title: "x402", url: "https://www.x402.org/", description: "An open standard" }] } }); return true; }
    if (host === "api.typesafe.ai") {
      const answers = Object.fromEntries(Object.keys(j?.questions || {}).map((id) => [id, { type: "noul", noul: 0.8 }]));
      reply(200, { model: "jev-1.16.0", answers, usage: { input_tokens: 10, output_tokens: 1 } }); return true;
    }
    return false;
  };
  rig.st.llmContent = (j) => (/^You combine/.test(j.messages?.[0]?.content) ? (soFails ? "no mark" : "No.\nDISAGREEMENT: They agree.") : /^You answer one question about one picture/.test(j.messages?.[0]?.content) ? '{"answer":"a square","confidence":"high","reason":"One square."}' : "stub answer");
  rig.st.llmHook = async ({ path, res, reply }) => {
    if (failing.has("llm") && /\/(chat\/completions|images|images\/generations|audio\/speech|audio\/transcriptions)$/.test(path)) { reply(500, { error: { message: "stub upstream failure" } }); return true; }
    if (/\/v1\/images(\/generations)?$/.test(path)) { reply(200, { created: 1, data: [{ b64_json: PNG_1PX }], usage: { input_tokens: 5, output_tokens: 100 } }); return true; }
    if (path.endsWith("/audio/speech")) { res.writeHead(200, { "Content-Type": "audio/mpeg" }); res.end(Buffer.from("ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0000" + "x".repeat(400))); return true; }
    if (path.endsWith("/audio/transcriptions")) { reply(200, { text: "hello there", usage: { type: "duration", seconds: 1 } }); return true; }
    return false;
  };
}

const ENV = {
  REFUND_OWED_NOTICE_MINUTES: "0",
  BRAVE_API_KEY: "stub-brave-key", BRAVE_ANSWERS_API_KEY: "stub-brave-key",
  OPENAI_API_KEY: "stub-openai-key", TYPESAFE_API_KEY: "stub-typesafe-key",
  UPSTREAM_STUB_HOSTS: "api.search.brave.com,api.typesafe.ai",
};

const mark = () => rig.st.events.length;
/** What reached the stubs since `from` for wallet `w` (settle calls) and the
 *  route's upstream: "settle-first", "upstream-first", "settle-only",
 *  "upstream-only" or "nothing". */
const orderOf = (w, from) => {
  const ev = rig.st.events.slice(from).filter((e) => e.t === "upstream" || (e.t === "settle" && e.id === w.id));
  if (!ev.length) return "nothing";
  const s = ev.some((e) => e.t === "settle"), u = ev.some((e) => e.t === "upstream");
  if (s && !u) return "settle-only";
  if (u && !s) return "upstream-only";
  return ev[0].t === "settle" ? "settle-first" : "upstream-first";
};
const upstreamSince = (from) => rig.st.events.slice(from).filter((e) => e.t === "upstream").length;
const refunds = async () => (await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || [];
const refundOf = async (pred, deadlineMs = 60_000) => { let r = null; await waitUntil(async () => !!(r = (await refunds()).find(pred)), { deadlineMs, stepMs: 100 }); return r || null; };
const fresh = async (route, calls = 10) => { const w = await rig.wallet("evm"); const price = await rig.priceOf(w, route); rig.fund(w, price * BigInt(calls)); return w; };
const withPath = (route, path) => ({ ...route, path });

// The transcription route takes OpenAI's multipart wire.
const STT = { method: "POST", path: "/v1/audio/transcriptions", body: {} };
async function sendStt(headers, { empty = false } = {}) {
  const mp = empty ? multipart({ language: "en" }, { name: "a.txt", type: "text/plain", buf: Buffer.from("") }) : multipart({}, { name: "speech.wav", type: "audio/wav", buf: silentWav() });
  const r = await fetch(`${rig.url}${STT.path}`, { method: "POST", headers: { ...headers, "content-type": mp.type }, body: mp.body });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

// =============================================================================
// boot A: settle first always on
// =============================================================================
rig = await bootPaidWires({ label: "settle-first-routes-a", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST: "always" }) });
installUpstreams();
try {
  for (const R of ROUTES) {
    // ---- a wallet that never paid ----
    if (!R.noServe) {
      const w = await fresh(R.route);
      const from = mark();
      const r = await rig.pay(w, R.route);
      const o = rig.outcomesOf(w);
      await ok(r.status === 200 && orderOf(w, from) === "settle-first" && o.attempts === 1 && o.settled === 1 && decode(r.headers.get("payment-response"))?.success === true,
        `${R.slug}: a wallet that never paid is served, its payment settled BEFORE the upstream call, once (${r.status} ${orderOf(w, from)} ${JSON.stringify(o)} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
    }
    // ---- the buyer's own mistake: no settle call, no upstream call ----
    if (R.badBody || R.badPath) {
      const w = await fresh(R.route);
      const cred = await rig.credentialFor(w, R.route);
      const from = mark();
      const r = await rig.send(R.badBody ? { ...R.route, body: R.badBody } : withPath(R.route, R.badPath), cred);
      await ok(r.status >= 400 && r.status < 500 && r.status !== 402 && rig.outcomesOf(w).attempts === 0 && orderOf(w, from) === "nothing" && !(await refunds()).some((x) => x.payer === w.address.toLowerCase()),
        `${R.slug}: a buyer's mistake is refused ${r.status} before any settle call or upstream call, and nothing is owed (${orderOf(w, from)})`);
    }
    // ---- the upstream failing after the settlement: owed, said so; then the same payment again ----
    {
      const w = await fresh(R.route);
      const cred = await rig.credentialFor(w, R.route);
      failing.add(R.host);
      const from = mark();
      const r = await rig.send(R.route, cred);
      failing.delete(R.host);
      const o = rig.outcomesOf(w);
      const row = await refundOf((x) => x.payer === w.address.toLowerCase() && x.slug === R.slug);
      const receipt = decode(r.headers.get("payment-response"));
      await ok(r.status >= 500 && orderOf(w, from) === "settle-first" && o.attempts === 1 && o.settled === 1,
        `${R.slug}: the upstream failing after the settlement answers ${r.status} on a payment taken once, settled before the upstream call (${orderOf(w, from)} ${JSON.stringify(o)})`);
      await ok(!!row && row.status === "owed" && String(row.note).startsWith(CLASS) && row.httpStatus === r.status && String(row.evidence).toLowerCase() === String(receipt?.transaction).toLowerCase(),
        `${R.slug}: that charge is owed on the refund ledger under ${CLASS}, with its transaction (${JSON.stringify(row && { note: row.note, slug: row.slug, status: row.status })})`);
      await ok(r.json?.charged === true && r.json?.retry === "same-payment" && !/not charged|nothing was charged/i.test(JSON.stringify(r.json)),
        `${R.slug}: the failure says the payment was taken and can be sent again, never "not charged" (${JSON.stringify(r.json).slice(0, 220)})`);
      if (!R.noServe) {
        const from2 = mark();
        const again = await rig.send(R.route, cred);
        await sleep(150);
        const row2 = (await refunds()).find((x) => x.id === row?.id);
        await ok(again.status === 200 && rig.outcomesOf(w).attempts === 1 && orderOf(w, from2) === "upstream-only" && row2?.status === "void",
          `${R.slug}: the same payment sent again runs once more with no settle call, and its debt is void (${again.status} ${orderOf(w, from2)} ${row2?.status})`);
      }
    }
    // ---- a payment that does not settle: no upstream call ----
    {
      const poor = await rig.wallet("evm");
      rig.fund(poor, 0n);
      const from = mark();
      const r = await rig.pay(poor, R.route);
      await ok(r.status === 402 && upstreamSince(from) === 0 && rig.outcomesOf(poor).attempts === 1 && rig.outcomesOf(poor).settled === 0,
        `${R.slug}: a payment that does not settle is answered 402 with no upstream call (${r.status}, ${upstreamSince(from)} upstream)`);
    }
  }

  // ---- THE RESEND BOUND: one payment runs again at most twice after its run failed ----
  {
    const SEARCH = ROUTES[0];
    const w = await fresh(SEARCH.route);
    const cred = await rig.credentialFor(w, SEARCH.route);
    failing.add(SEARCH.host);
    const first = await rig.send(SEARCH.route, cred);
    const row = await refundOf((x) => x.payer === w.address.toLowerCase() && x.slug === SEARCH.slug);
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const from = mark();
      const r = await rig.send(SEARCH.route, cred);
      await sleep(150);
      runs.push({ status: r.status, json: r.json, upstream: upstreamSince(from), order: orderOf(w, from), row: (await refunds()).find((x) => x.id === row?.id)?.status });
    }
    failing.delete(SEARCH.host);
    const [a, b2, c] = runs;
    await ok(first.status >= 500 && row?.status === "owed" && [a, b2].every((x) => x.status >= 500 && x.upstream === 1 && x.order === "upstream-only" && x.row === "owed"),
      `search: the same payment sent again after its run failed runs again twice, each with no settle call, the debt owed again after each (${JSON.stringify([a, b2].map((x) => [x.status, x.order, x.row]))})`);
    await ok(c.status === 402 && c.json?.error === "resend_limit_reached" && c.json?.charged === true && c.json?.refundOwed === true && /nothing more is charged/i.test(c.json?.hint || "") && c.json?.resends?.max === 2 && c.json?.refund?.status === "owed" && (() => { try { const u = new URL(c.json.refund.lookup); return u.pathname === "/api/refunds/lookup" && !!u.searchParams.get("tx"); } catch { return false; } })() && c.upstream === 0 && c.order === "nothing" && c.row === "owed" && rig.outcomesOf(w).attempts === 1,
      `search: a third resend of that payment runs nothing, is charged nothing more, says its one charge is owed back (charged: true, refundOwed: true), and is answered with the debt's refund status (${c.status} ${JSON.stringify(c.json).slice(0, 200)} ${c.order} ${c.row})`);
    // The refusal record (src/payment-refusals.js) keeps that refusal once, under its code.
    const rv = await rig.operator("/__operator/refusals.json?reason=resend_limit_reached");
    await ok(rv?.matched === 1 && rv.rows?.[0]?.count === 1 && rv.rows[0].slug === SEARCH.slug && rv.rows[0].rail === "x402" && rv.rows[0].status === 402,
      `search: the refusal past the resend limit is one record under resend_limit_reached (${JSON.stringify(rv?.rows?.map((r) => [r.reason, r.slug, r.count]))})`);
  }

  // ---- transcription (multipart wire) ----
  {
    const w = await fresh(STT);
    let from = mark();
    let r = await sendStt(await rig.credentialFor(w, STT));
    await ok(r.status === 200 && orderOf(w, from) === "settle-first" && rig.outcomesOf(w).settled === 1 && r.json?.text === "hello there",
      `v1-audio-transcriptions: served, its payment settled BEFORE the transcription call (${r.status} ${orderOf(w, from)} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
    const w2 = await fresh(STT);
    from = mark();
    r = await sendStt(await rig.credentialFor(w2, STT), { empty: true });
    await ok(r.status >= 400 && r.status < 500 && r.status !== 402 && rig.outcomesOf(w2).attempts === 0 && orderOf(w2, from) === "nothing",
      `v1-audio-transcriptions: an unreadable file is refused ${r.status} before any settle call or upstream call (${orderOf(w2, from)})`);
    const w3 = await fresh(STT);
    failing.add("llm");
    from = mark();
    r = await sendStt(await rig.credentialFor(w3, STT));
    failing.delete("llm");
    const row = await refundOf((x) => x.payer === w3.address.toLowerCase());
    await ok(r.status >= 500 && orderOf(w3, from) === "settle-first" && rig.outcomesOf(w3).settled === 1 && row?.status === "owed" && String(row.note).startsWith(CLASS),
      `v1-audio-transcriptions: the upstream failing after the settlement is owed under ${CLASS} (${r.status} ${orderOf(w3, from)} ${row?.note})`);
  }
} finally {
  await rig.stop();
}

// =============================================================================
// boot B: GATEWAY_SETTLE_FIRST=off, the same calls run their upstream first
// =============================================================================
rig = await bootPaidWires({ label: "settle-first-routes-b", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST: "off" }) });
installUpstreams();
try {
  for (const R of ROUTES.filter((x) => !x.noServe)) {
    const w = await fresh(R.route);
    const from = mark();
    const r = await rig.pay(w, R.route);
    await ok(r.status === 200 && orderOf(w, from) === "upstream-first", `${R.slug}, switch off: a new wallet's call runs the upstream before its settle call, as before (${orderOf(w, from)})`);
    const w2 = await fresh(R.route);
    failing.add(R.host);
    const r2 = await rig.pay(w2, R.route);
    failing.delete(R.host);
    await sleep(100);
    await ok(r2.status >= 500 && rig.outcomesOf(w2).attempts === 0 && !(await refunds()).some((x) => x.payer === w2.address.toLowerCase()),
      `${R.slug}, switch off: an upstream failure is answered ${r2.status} with no settle call and nothing owed`);
  }
} finally {
  await rig.stop();
}

// =============================================================================
// boot C: the default budget mode. A wallet with history whose settlements
// fail on a catalog route is served first twice, then settles first (the same
// per-wallet count as /v1), and those unsettled runs feed the budget meter.
// =============================================================================
rig = await bootPaidWires({ label: "settle-first-routes-c", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST_BUDGET_USD: "1000", X402_UPTO_NETWORKS: "eip155:8453" }) });
installUpstreams();
try {
  const SEARCH = ROUTES[0].route;
  const SQL = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
  const w = await rig.wallet("evm");
  rig.fund(w, 10n ** 12n);
  const hist = await rig.pay(w, SQL);
  await ok(hist.status === 200, "setup: the wallet has a paid sale on the books");
  await sleep(150);
  const meterOf = async () => (await rig.operator("/api/gateway-status"))?.settleFailures?.settleFirst?.meter;
  const before = (await meterOf())?.unsettledUsd24h ?? 0;
  // The buyer's reason (insufficient funds): a failure that is ours never
  // moves a wallet to pay first (src/gateway-settle-breaker.js, WHO IS COUNTED).
  rig.st.settleAnswer = ({ id, network, payer }) => (id === w.id ? { status: 200, body: { success: false, errorReason: "insufficient_funds", transaction: "", network, payer } } : null);
  const seen = [];
  for (let i = 0; i < 3; i++) { const from = mark(); const r = await rig.pay(w, SEARCH); seen.push(`${r.status}:${orderOf(w, from)}`); }
  rig.st.settleAnswer = null;
  await ok(seen.slice(0, 2).every((x) => x.endsWith(":upstream-first")) && seen[2].endsWith(":settle-only") && !seen.some((x) => x.startsWith("429")),
    `search, budget mode: a wallet with history whose settlements fail for its own reason (insufficient funds) is served twice, then settles first and runs nothing, never refused (${seen.join(" ")})`);
  await sleep(200);
  const after = (await meterOf())?.unsettledUsd24h ?? 0;
  // second-opinion failing after its models were billed: the failure is ours, so
  // it is metered and never counted against the buyer, on any rail or route.
  {
    const SO = ROUTES.find((x) => x.slug === "second-opinion").route;
    const CHAT = { method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] } };
    const x = await rig.wallet("evm"), t = await rig.wallet("tempo");
    for (const b of [x, t]) rig.fund(b, 10n ** 12n);
    const was = (await meterOf())?.unsettledUsd24h ?? 0;
    const cred = await rig.credentialFor(x, SO);
    soFails = true;
    const failed = [];
    for (let i = 0; i < 5; i++) { failed.push((await rig.send(SO, cred)).status, (await rig.pay(t, SO)).status); await sleep(100); }
    soFails = false;
    await ok(failed.every((s) => s === 502) && rig.outcomesOf(x).attempts === 0, `second-opinion: five failed runs on each of two rails are each answered 502 and nothing is settled (${failed})`);
    await ok(((await meterOf())?.unsettledUsd24h ?? 0) > was, "second-opinion: those runs feed the budget meter");
    const back = await rig.pay(t, SO);
    const upto = await rig.send(CHAT, await rig.credentialFor(x, CHAT, { scheme: "upto" }));
    await ok(back.status === 200 && upto.status === 200, `second-opinion: after them the Tempo buyer is served, and the wallet's upto chat call is too (${back.status} ${upto.status})`);
    const y = await rig.wallet("evm");
    rig.fund(y, 10n ** 12n);
    soFails = true;
    for (let i = 0; i < 4; i++) await rig.pay(y, SO);
    soFails = false;
    const from = mark(), next = await rig.pay(y, SO), o = rig.outcomesOf(y);
    await ok(next.status === 200 && orderOf(y, from) === "upstream-first" && o.attempts === 1 && o.settled === 1, `second-opinion: a wallet's next exact call is served first and charged once, as any buyer's is (${next.status} ${orderOf(y, from)} ${JSON.stringify(o)})`);
  }
  await ok(after - before > 0.015, `search, budget mode: those two unsettled runs feed the same budget meter as the /v1 routes (${before} -> ${after})`);
} finally {
  await rig.stop();
}

// =============================================================================
// boot D: the report products (EXPENSIVE_COMPOSITE_SLUGS, less the route
// that bounds its own spend). Each reaches its paid model calls through the
// chat gateway's settle point (fetchOpenRouter), so an armed run settles
// before its first model call. The research report is driven end to end on
// the stub model: a plan, grounded searches, a synthesis.
// =============================================================================
{
  const RESEARCH = { method: "POST", path: "/v1/research", body: { query: "How do agents pay per request over HTTP?" } };
  let reportFails = false;
  const researchHook = async ({ path, j, reply }) => {
    if (!/chat\/completions/.test(path)) return false;
    if (reportFails) { reply(500, { error: { message: "stub upstream failure" } }); return true; }
    const msg = (content, extra = {}) => reply(200, { id: "gen-r", object: "chat.completion", created: 1, model: j.model || "x", choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.001 } });
    if (j.response_format?.type === "json_object") { msg(JSON.stringify({ sub_questions: ["What is x402?", "How is a payment settled?", "Who verifies it?"], outline: ["Overview"] })); return true; }
    if (Array.isArray(j.plugins) && j.plugins.some((p) => p?.id === "web")) {
      const n = Math.floor(Math.random() * 1e9);
      msg("x402 carries a signed payment in an HTTP header [1].", { annotations: [1, 2].map((k) => ({ type: "url_citation", url_citation: { url: `https://127.0.0.1/source-${n}-${k}`, title: `Source ${n}-${k}`, content: "x402 carries a signed payment in an HTTP header and a facilitator settles it." } })) });
      return true;
    }
    msg("Agents pay per request by sending a signed payment in an HTTP header, which a facilitator settles [1].");
    return true;
  };
  rig = await bootPaidWires({ label: "settle-first-routes-d", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST: "always" }) });
  installUpstreams();
  rig.st.llmHook = researchHook;
  try {
    const w = await fresh(RESEARCH, 4);
    let from = mark();
    const r = await rig.pay(w, RESEARCH);
    await ok(r.status === 200 && orderOf(w, from) === "settle-first" && rig.outcomesOf(w).settled === 1 && typeof r.json?.report === "string",
      `research: a wallet that never paid is served, its payment settled BEFORE the first model call, once (${r.status} ${orderOf(w, from)} ${JSON.stringify(rig.outcomesOf(w))} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
    const w2 = await fresh(RESEARCH, 4);
    from = mark();
    const bad = await rig.send({ ...RESEARCH, body: { query: "" } }, await rig.credentialFor(w2, RESEARCH));
    await ok(bad.status === 400 && rig.outcomesOf(w2).attempts === 0 && orderOf(w2, from) === "nothing",
      `research: a buyer's mistake is refused ${bad.status} before any settle call or model call (${orderOf(w2, from)})`);
    const w3 = await fresh(RESEARCH, 4);
    reportFails = true;
    from = mark();
    const failed = await rig.pay(w3, RESEARCH);
    reportFails = false;
    const row = await refundOf((x) => x.payer === w3.address.toLowerCase() && x.slug === "research");
    await ok(failed.status >= 500 && orderOf(w3, from) === "settle-first" && rig.outcomesOf(w3).settled === 1 && row?.status === "owed" && String(row.note).startsWith(CLASS) && failed.json?.charged === true && !/not charged|nothing was charged/i.test(JSON.stringify(failed.json)),
      `research: the model failing after the settlement is owed under ${CLASS} and the answer says the payment was taken (${failed.status} ${orderOf(w3, from)} ${row?.note})`);
    const poor = await rig.wallet("evm");
    rig.fund(poor, 0n);
    from = mark();
    const unpaid = await rig.pay(poor, RESEARCH);
    await ok(unpaid.status === 402 && upstreamSince(from) === 0 && rig.outcomesOf(poor).settled === 0,
      `research: a payment that does not settle is answered 402 with no model call (${unpaid.status}, ${upstreamSince(from)} model calls)`);
    const guard = (await rig.operator("/api/gateway-status"))?.unsettledReports;
    await ok(guard?.unsettledInWindow === 0 && guard?.status === "ok", `research: runs settled first, or refused at their settle point, are not unpaid report runs for the report guard (${JSON.stringify(guard)})`);
  } finally {
    await rig.stop();
  }

  // The default budget mode: a wallet with history whose report settlements
  // fail is served twice, then settles first, and those runs feed the meter.
  rig = await bootPaidWires({ label: "settle-first-routes-e", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST_BUDGET_USD: "1000" }) });
  installUpstreams();
  rig.st.llmHook = researchHook;
  try {
    const SQL = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
    const w = await rig.wallet("evm");
    rig.fund(w, 10n ** 12n);
    await ok((await rig.pay(w, SQL)).status === 200, "setup: the wallet has a paid sale on the books");
    await sleep(150);
    const meterOf = async () => (await rig.operator("/api/gateway-status"))?.settleFailures?.settleFirst?.meter;
    const before = (await meterOf())?.unsettledUsd24h ?? 0;
    rig.st.settleAnswer = ({ id, network, payer }) => (id === w.id ? { status: 200, body: { success: false, errorReason: "insufficient_funds", transaction: "", network, payer } } : null);
    const seen = [];
    for (let i = 0; i < 3; i++) { const from = mark(); const r = await rig.pay(w, RESEARCH); seen.push(`${r.status}:${orderOf(w, from)}`); }
    rig.st.settleAnswer = null;
    await ok(seen.slice(0, 2).every((x) => x.endsWith(":upstream-first")) && seen[2].endsWith(":settle-only") && !seen.some((x) => x.startsWith("429")),
      `research, budget mode: a wallet with history whose settlements fail for its own reason (insufficient funds) is served twice, then settles first and runs no model call, never refused (${seen.join(" ")})`);
    await sleep(200);
    const after = (await meterOf())?.unsettledUsd24h ?? 0;
    await ok(after - before > 0.5, `research, budget mode: those unsettled report runs feed the settle-first budget meter (${before} -> ${after})`);
  } finally {
    await rig.stop();
  }
}

// =============================================================================
// boot F: a daily usage ceiling already reached is refused before any settle
// call (HARDCAP_OPENAI_CALLS=1: the first image run takes the day's one unit)
// =============================================================================
rig = await bootPaidWires({ label: "settle-first-routes-f", env: () => ({ ...ENV, GATEWAY_SETTLE_FIRST: "always", HARDCAP_OPENAI_CALLS: "1" }) });
installUpstreams();
try {
  const IMG = ROUTES.find((x) => x.slug === "image-gen").route;
  const a = await fresh(IMG);
  const ra = await rig.pay(a, IMG);
  await ok(ra.status === 200 && rig.outcomesOf(a).settled === 1, `image-gen: the run that takes the last unit of the day settles first (${ra.status})`);
  const b = await fresh(IMG);
  const from = mark();
  const rb = await rig.pay(b, IMG);
  await sleep(100);
  await ok(rb.status === 503 && /usage limit/.test(rb.json?.error || "") && rig.outcomesOf(b).attempts === 0 && orderOf(b, from) === "nothing" && !(await refunds()).some((x) => x.payer === b.address.toLowerCase()),
    `image-gen: with the daily ceiling reached, the next run is refused 503 before any settle call, and nothing is owed (${rb.status} ${orderOf(b, from)})`);
} finally {
  await rig.stop();
}

// =============================================================================
// boot G: a payment's own expiry bounds a run only while its money is still to
// be taken (src/settle-first.js paymentExpiryBinds). The server counts a 13 s
// Solana life, so its window ends a run's upstream work after about 3 s, and
// its clock can be moved past an authorization's expiry
// (scripts/lib/payment-life-preload.js).
// =============================================================================
{
  const LIFE = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import ./scripts/lib/payment-life-preload.js`.trim(), TEST_SVM_LIFE_SECONDS: "13" };
  const SLOW_MS = 5_000; // past the 3 s window, inside every route's own timeout
  const RESEARCH = { method: "POST", path: "/v1/research", body: { query: "How do agents pay per request over HTTP?" } };
  const CHAT = { method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] } };
  const SLOW_ROUTES = [["chat", CHAT], ["image-gen", ROUTES.find((x) => x.slug === "image-gen").route], ["tts-lite", ROUTES.find((x) => x.slug === "tts-lite").route]];
  let slowMs = 0;
  /** The stub upstreams of this boot: every model call waits `slowMs` first; a report's calls are answered. */
  const install = () => {
    installUpstreams();
    const shared = rig.st.llmHook;
    rig.st.llmHook = async (c) => {
      if (slowMs) await sleep(slowMs);
      if (failing.has("llm") || !/chat\/completions/.test(c.path)) return shared(c);
      const msg = (content, extra = {}) => { c.reply(200, { id: "gen-g", object: "chat.completion", created: 1, model: c.j.model || "x", choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.001 } }); return true; };
      if (c.j.response_format?.type === "json_object") return msg(JSON.stringify({ sub_questions: ["What is x402?", "How is a payment settled?", "Who verifies it?"], outline: ["Overview"] }));
      if (Array.isArray(c.j.plugins) && c.j.plugins.some((p) => p?.id === "web")) {
        const n = Math.floor(Math.random() * 1e9);
        return msg("x402 carries a signed payment in an HTTP header [1].", { annotations: [1, 2].map((k) => ({ type: "url_citation", url_citation: { url: `https://127.0.0.1/source-${n}-${k}`, title: `Source ${n}-${k}`, content: "x402 carries a signed payment in an HTTP header and a facilitator settles it." } })) });
      }
      return msg("Agents pay per request by sending a signed payment in an HTTP header, which a facilitator settles [1].");
    };
  };
  const fundedSvm = async (route) => { const w = await rig.wallet("svm"); rig.fund(w, (await rig.priceOf(w, route)) * 10n); return w; };

  rig = await bootPaidWires({ label: "settle-first-routes-g", env: () => ({ ...ENV, ...LIFE, GATEWAY_SETTLE_FIRST: "always" }) });
  install();
  try {
    // A Solana payment settled before the run: the blockhash window is over
    // long before the upstream answers, and the call still completes.
    slowMs = SLOW_MS;
    for (const [name, route] of SLOW_ROUTES) {
      const w = await fundedSvm(route);
      const from = mark(), r = await rig.pay(w, route);
      await ok(r.status === 200 && orderOf(w, from) === "settle-first" && rig.outcomesOf(w).settled === 1,
        `${name}: a Solana payment settled before the run completes past its blockhash window, charged once (${r.status} ${orderOf(w, from)} ${r.status !== 200 ? r.text.slice(0, 200) : ""})`);
    }
    slowMs = 0;
    // The free retry: the payment settled, the run failed, and the same
    // authorization comes back after it expired.
    const owed = [];
    for (const [name, route, slug, good] of [["research", RESEARCH, "research", (j) => typeof j?.report === "string"], ["chat", CHAT, "v1-chat", (j) => Array.isArray(j?.choices)]]) {
      const w = await fresh(route, 4);
      const cred = await rig.credentialFor(w, route, { validForSeconds: 290 });
      failing.add("llm");
      const failed = await rig.send(route, cred);
      failing.delete("llm");
      const row = await refundOf((x) => x.payer === w.address.toLowerCase() && x.slug === slug);
      await ok(failed.status >= 500 && rig.outcomesOf(w).settled === 1 && row?.status === "owed" && !/not charged|nothing was charged/i.test(failed.text), `${name}: setup, the payment settled and its run failed (${failed.status} ${row?.status})`);
      owed.push({ name, route, slug, good, w, cred });
    }
    rig.child.kill("SIGUSR2");
    await waitUntil(() => rig.log().includes("[payment-life-preload] clock moved"), { deadlineMs: 10_000, stepMs: 20 });
    for (const { name, route, slug, good, w, cred } of owed) {
      const again = await rig.send(route, cred);
      await ok(again.status === 200 && good(again.json) && rig.outcomesOf(w).attempts === 1,
        `${name}: the same payment sent again after its authorization expired is served free, with no second settle call (${again.status} ${JSON.stringify(rig.outcomesOf(w))} ${again.status !== 200 ? again.text.slice(0, 300) : ""})`);
      const closed = await refundOf((x) => x.payer === w.address.toLowerCase() && x.slug === slug && x.status === "void");
      await ok(!!closed, `${name}: the served retry voids the debt`);
    }
  } finally {
    slowMs = 0; failing.clear();
    await rig.stop();
  }

  // Controls, settle first off: the money is still to be taken after the run,
  // so the same payments are held to their expiry and charged nothing.
  rig = await bootPaidWires({ label: "settle-first-routes-h", env: () => ({ ...ENV, ...LIFE, GATEWAY_SETTLE_FIRST: "off" }) });
  install();
  try {
    slowMs = SLOW_MS;
    for (const [name, route] of SLOW_ROUTES) {
      const w = await fundedSvm(route);
      const r = await rig.pay(w, route);
      await ok(r.status >= 500 && rig.outcomesOf(w).attempts === 0, `control, ${name}: an unsettled Solana payment's run is ended by its window, uncharged (${r.status})`);
    }
    slowMs = 0;
    const w = await fresh(RESEARCH, 4);
    const from = mark();
    const short = await rig.pay(w, RESEARCH, { validForSeconds: 100 });
    await ok(short.status === 422 && /expires too soon/.test(short.json?.error || "") && orderOf(w, from) === "nothing" && rig.outcomesOf(w).attempts === 0,
      `control, research: an unsettled authorization too short for the run is refused before it, uncharged (${short.status} ${orderOf(w, from)})`);
    // The routes served outside the kit dispatcher take the same rules: an
    // Algorand payment with two rounds of life left is answered the route's own 402.
    const EXTRACT = { method: "POST", path: "/api/extract", body: { url: "http://127.0.0.1:9/" } };
    const a = await rig.wallet("avm");
    rig.fund(a, 10n ** 12n);
    const open = await rig.pay(a, EXTRACT);
    await ok(open.status === 400, `control, extract: an Algorand payment whose remaining life cannot be read reaches the handler (${open.status})`);
    rig.st.algodRound = 1998;
    const late = await rig.pay(a, EXTRACT);
    await ok(late.status === 402 && late.json?.reason === "payment_expires_before_run" && late.json?.charged === false && !!late.headers.get("payment-required") && rig.outcomesOf(a).attempts === 0,
      `extract: an Algorand payment about to expire is answered the route's own 402 before the run, uncharged (${late.status} ${late.text.slice(0, 160)})`);
  } finally {
    slowMs = 0;
    await rig.stop();
  }
}

// The batch tool: a payment that can settle first does, after the first input;
// an upto one is served and settled after its run.
{
  const BATCH = { method: "POST", path: "/api/batch", body: { slug: "sql-guard", inputs: [{ sql: "select 1" }, { sql: "select 2" }] } };
  rig = await bootPaidWires({ label: "settle-first-routes-i", env: () => ({ ...ENV, BATCH_JOBS: "on", GATEWAY_SETTLE_FIRST: "always", X402_UPTO_NETWORKS: "eip155:8453" }) });
  try {
    const armed = async () => (await rig.operator("/api/gateway-status"))?.settleFailures?.settleFirst;
    const a = await fresh(BATCH);
    const exact = await rig.pay(a, BATCH);
    const after = await armed();
    await ok(exact.status === 200 && exact.json?.complete === true && after?.settled === 1 && rig.outcomesOf(a).settled === 1, `batch: a new wallet's exact payment settles first, once, and the batch is served (${exact.status} ${after?.settled})`);
    const b = await fresh(BATCH);
    const upto = await rig.send(BATCH, await rig.credentialFor(b, BATCH, { scheme: "upto" }));
    const last = await armed();
    await ok(upto.status === 200 && last?.exactRequired === 0 && last?.settled === 1, `batch: a new wallet's upto payment is served (${upto.status} ${upto.text?.slice(0, 120)})`);
  } finally { await rig.stop(); }
  // The model and report budget spent: a new batch buyer is still served first.
  rig = await bootPaidWires({ label: "settle-first-routes-j", env: () => ({ ...ENV, BATCH_JOBS: "on", GATEWAY_SETTLE_FIRST_BUDGET_USD: "0.001" }) });
  installUpstreams();
  try {
    const SEARCH = ROUTES[0].route, SMALL = { ...BATCH, body: { slug: "sql-guard", inputs: [{ sql: "select 1" }] } };
    const view = async () => (await rig.operator("/api/gateway-status"))?.settleFailures?.settleFirst;
    const broke = await fresh(SEARCH);
    rig.st.settleAnswer = ({ id, network, payer }) => (id === broke.id ? { status: 200, body: { success: false, errorReason: "insufficient_funds", transaction: "", network, payer } } : null);
    await rig.pay(broke, SEARCH);
    rig.st.settleAnswer = null;
    await sleep(200);
    const spent = await view();
    const b = await fresh(BATCH);
    const r = await rig.pay(b, SMALL);
    const two = await rig.pay(await fresh(BATCH), BATCH);
    const still = await view();
    await ok(spent?.meter?.budgetMode === "on" && spent?.batchMeter?.budgetMode === "off" && r.status === 200 && two.status === 200 && still?.settled === spent?.settled, `batch: the other routes' spent budget does not charge a new batch buyer first (${spent?.meter?.budgetMode}/${spent?.batchMeter?.budgetMode} ${r.status} ${two.status} ${still?.settled})`);
    const c = await rig.pay(await fresh(SEARCH), SEARCH);
    await ok(c.status === 200 && (await view())?.settled === (still?.settled ?? 0) + 1, `control: a new search buyer is charged first (${c.status})`);
  } finally { await rig.stop(); }
}

console.log(`\n${pass} passed, 0 failed`);
