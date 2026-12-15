#!/usr/bin/env node
// No answer leaves through the CDN with status 502 or 504.
//
// The CDN replaces an origin 502 or 504 with a page of its own and passes a
// 503 through, so src/cdn-status-remap.js sends a 502 or 504 as 503 on every
// request the CDN carried, with `originalStatus` in a JSON body and the
// X-Agent402-Original-Status header. Every reader in the process keeps the
// status the handler set. Three parts, all offline:
//   1. the middleware on its own (express, port 0): JSON by res.json, by
//      res.end, a binary body, a JSON-RPC body, a reason phrase, the three
//      modes, controls (200, 400, 402, 404, 503) and a direct request;
//   2. a FREE_MODE server whose model upstream is a local stub: /v1 wires
//      (buffered and streamed, a 502 and a 504), a binary tool (speech) that
//      fails, /mcp, discovery and a 404,
//      each through the CDN (CF-Ray) and directly (the status as before);
//   3. a PAID server (scripts/lib/paid-wires-rig.js) with settle first forced:
//      a run charged then failed keeps charged, retry, transaction,
//      refundStatusUrl and the payment receipt header through the CDN, and is
//      booked owed with http 502 exactly as before; the 402 offer and a paid
//      200 are unchanged.
//
//   node scripts/test-cdn-status-remap.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { bootServer } from "./lib/boot-server.js";
import { cdnStatusRemap, cdnStatusRemapMode, withOriginalStatus, ORIGINAL_STATUS_HEADER } from "../src/cdn-status-remap.js";
import { responseOn } from "../src/response-events.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CDN = { "cf-ray": "8f00000000000000-IAD" };
const H = ORIGINAL_STATUS_HEADER.toLowerCase();
async function read(r) {
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json, headers: r.headers, type: r.headers.get("content-type") || "" };
}

// ---- 1. the middleware on its own --------------------------------------------
{
  ok(cdnStatusRemapMode({}) === "cdn" && cdnStatusRemapMode({ CDN_STATUS_REMAP: "all" }) === "all" && cdnStatusRemapMode({ CDN_STATUS_REMAP: "off" }) === "off" && cdnStatusRemapMode({ CDN_STATUS_REMAP: "yes" }) === "cdn", "modes: unset or unknown is cdn; all and off are read");
  ok(withOriginalStatus(JSON.stringify({ jsonrpc: "2.0", error: {}, id: 1 }), 504) === null && withOriginalStatus("[1]", 502) === null && withOriginalStatus("<html>", 502) === null, "a JSON-RPC, array or non-JSON body is left as written");
  const seenAtFinish = [];
  const build = (env) => {
    const app = express();
    app.use(cdnStatusRemap({ env }));
    app.use((req, res, next) => { responseOn(res, "finish", () => seenAtFinish.push(`${req.path}:${res.statusCode}`)); next(); });
    app.get("/json/:code", (req, res) => { res.set("Agent402-Receipt", "receipt-x").set("PAYMENT-RESPONSE", "pr-x"); res.status(Number(req.params.code)).json({ error: "failed", charged: true, retry: "same-payment" }); });
    app.get("/end/:code", (req, res) => { res.statusCode = Number(req.params.code); res.setHeader("Content-Type", "application/json"); const b = JSON.stringify({ error: "ended" }); res.setHeader("Content-Length", String(Buffer.byteLength(b))); res.end(b); });
    app.get("/binary", (_req, res) => { res.status(502).type("image/png").send(Buffer.from([0x89, 0x50, 0x4e, 0x47])); });
    app.get("/rpc", (_req, res) => { res.status(504).json({ jsonrpc: "2.0", error: { code: -32603, message: "deadline" }, id: 7 }); });
    app.get("/reason", (_req, res) => { res.writeHead(502, "Bad Gateway", { "Content-Type": "text/plain" }); res.end("bad"); });
    app.get("/sent/:code", (req, res) => { res.status(Number(req.params.code)).json({ error: "control" }); });
    // An async job's own loopback replay (its middleware marks the request and removes the token).
    app.get("/replay", (req, res) => { req.asyncJobLoopback = true; res.status(502).json({ error: "replayed" }); });
    return app;
  };
  const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const srv = await listen(build({}));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = async (p, headers = CDN) => read(await fetch(`${base}${p}`, { headers }));
  try {
    for (const code of [502, 504]) {
      const r = await get(`/json/${code}`);
      ok(r.status === 503 && r.headers.get(H) === String(code), `res.json ${code} through the CDN: 503 with ${ORIGINAL_STATUS_HEADER} ${code} (${r.status} ${r.headers.get(H)})`);
      ok(r.json?.originalStatus === code && r.json?.charged === true && r.json?.retry === "same-payment" && r.json?.error === "failed", `res.json ${code}: the body keeps every field and gains originalStatus (${r.text})`);
      ok(r.headers.get("agent402-receipt") === "receipt-x" && r.headers.get("payment-response") === "pr-x", `res.json ${code}: the receipt and payment response headers survive`);
      const d = await get(`/json/${code}`, {});
      ok(d.status === code && d.headers.get(H) === null && d.json?.originalStatus === undefined, `res.json ${code} directly (no CDN): sent as before (${d.status})`);
      const e = await get(`/end/${code}`);
      ok(e.status === 503 && e.json?.originalStatus === code && e.json?.error === "ended", `res.end ${code} with a whole JSON body: 503 and the field, Content-Length right (${e.status} ${e.text})`);
    }
    await sleep(50);
    ok(seenAtFinish.includes("/json/502:502") && seenAtFinish.includes("/json/504:504") && !seenAtFinish.some((s) => s.endsWith(":503")), `a reader at the response's end keeps the handler's status (${seenAtFinish.join(" ")})`);
    const b = await get("/binary");
    ok(b.status === 503 && b.headers.get(H) === "502" && b.type.startsWith("image/png") && b.text.length === 4, `a binary 502: 503, the header, the bytes untouched (${b.status} ${b.type})`);
    const rpc = await get("/rpc");
    ok(rpc.status === 503 && rpc.headers.get(H) === "504" && rpc.json?.jsonrpc === "2.0" && !("originalStatus" in (rpc.json || {})), `a JSON-RPC 504: 503 and the header, members exactly as written (${rpc.text})`);
    const rr = await new Promise((resolve) => {
      import("node:http").then(({ get: hget }) => hget(`${base}/reason`, { headers: CDN }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode, message: res.statusMessage })); }));
    });
    ok(rr.status === 503 && rr.message === "Service Unavailable", `a reason phrase written for 502 is not sent with 503 (${rr.status} ${rr.message})`);
    const rp = await get("/replay");
    ok(rp.status === 502 && rp.headers.get(H) === null && rp.json?.originalStatus === undefined, `our own async job replay, even with CF-Ray: 502 as before, read in process (${rp.status})`);
    for (const code of [200, 400, 402, 404, 500, 503]) {
      const c = await get(`/sent/${code}`);
      ok(c.status === code && c.headers.get(H) === null && c.json?.originalStatus === undefined, `control ${code} through the CDN: unchanged (${c.status})`);
    }
  } finally { srv.close(); }
  const all = await listen(build({ CDN_STATUS_REMAP: "all" }));
  const off = await listen(build({ CDN_STATUS_REMAP: "off" }));
  try {
    const a = await read(await fetch(`http://127.0.0.1:${all.address().port}/json/502`));
    ok(a.status === 503 && a.json?.originalStatus === 502, `CDN_STATUS_REMAP=all: a direct request is remapped too (${a.status})`);
    const o = await read(await fetch(`http://127.0.0.1:${off.address().port}/json/504`, { headers: CDN }));
    ok(o.status === 504 && o.headers.get(H) === null, `CDN_STATUS_REMAP=off: nothing is remapped (${o.status})`);
  } finally { all.close(); off.close(); }
}

// ---- 2. a FREE_MODE server ----------------------------------------------------
// The stub model upstream: an HTML 502 page, or no answer in time (our 504).
const upstream = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [] })); }
    if (/SCN=audio/.test(raw) && /audio\/speech/.test(req.url)) { res.writeHead(200, { "Content-Type": "audio/mpeg" }); return res.end(Buffer.alloc(2048, 7)); }
    if (/SCN=hang/.test(raw)) { setTimeout(() => { try { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); } catch { /* closed */ } }, 6000); return; }
    res.writeHead(502, { "Content-Type": "text/html" });
    res.end("<html><body><h1>502 Bad gateway</h1></body></html>");
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${upstream.address().port}`;
{
  const free = await bootServer({
    args: ["--import", "./scripts/lib/openrouter-stub-preload.js"], stores: "cdn-status-remap",
    env: {
      FREE_MODE: "true", OPENROUTER_STUB_URL: STUB, MODEL_CATALOG_URL: `${STUB}/api/v1/models`, OPENROUTER_API_KEY: "test-key-never-used",
      BASE_URL: "http://agent402.test", TRUST_PROXY_HOPS: "1", SLOW_SYNC_WINDOW_SECONDS: "off", LLM_ATTEMPT_MAX_MS: "1500",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
      DIRECT_UPSTREAM_URL: "", DIRECT_UPSTREAM_KEY: "", DIRECT_UPSTREAM_MODELS: "", OPENAI_API_KEY: "", TARGET_URL: "", CDN_STATUS_REMAP: "", OPENROUTER_TTS_ENABLED: "true",
      UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: join(ROOT, "docs/example-upstream-costs.json"),
    },
  });
  let ip = 0;
  const post = async (path, body, headers = {}) => read(await fetch(`${free.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.89.${(ip >> 8) & 255}.${ip++ & 255}`, ...headers }, body: JSON.stringify(body) }));
  const MODEL = "openai/gpt-4o-mini";
  const WIRES = [
    { name: "chat", path: "/v1/chat/completions", body: (s) => ({ model: MODEL, messages: [{ role: "user", content: `SCN=${s}` }], max_tokens: 16 }) },
    { name: "chat stream", path: "/v1/chat/completions", body: (s) => ({ model: MODEL, messages: [{ role: "user", content: `SCN=${s}` }], max_tokens: 16, stream: true }) },
    { name: "generateContent", path: "/v1/gemini", body: (s) => ({ model: MODEL, contents: [{ role: "user", parts: [{ text: `SCN=${s}` }] }], generationConfig: { maxOutputTokens: 16 } }) },
  ];
  try {
    for (const w of WIRES) {
      for (const [scn, want] of [["page", 502], ["hang", 504]]) {
        const direct = await post(w.path, w.body(scn));
        // A streamed wire ends a silent upstream as a 502 (no frame) rather than a 504.
        ok((direct.status === want || (w.name.endsWith("stream") && direct.status === 502)) && direct.headers.get(H) === null, `${w.name}, ${scn}, direct: ${direct.status} as before (${direct.text.slice(0, 100)})`);
        const r = await post(w.path, w.body(scn), CDN);
        ok(r.status === 503 && r.headers.get(H) === String(direct.status), `${w.name}, ${scn}, through the CDN: 503 with ${ORIGINAL_STATUS_HEADER} ${direct.status} (${r.status})`);
        ok(/json/.test(r.type) && typeof r.json?.error === "string" && r.json?.originalStatus === direct.status, `${w.name}, ${scn}, through the CDN: our JSON with originalStatus (${r.text.slice(0, 160)})`);
        const { originalStatus: _o, ...rest } = r.json || {};
        const keys = (j) => Object.keys(j || {}).filter((k) => !/^(requestId|id|created)$/.test(k)).sort().join(",");
        ok(keys(rest) === keys(direct.json), `${w.name}, ${scn}: the same fields as the direct answer, plus originalStatus (${keys(rest)} / ${keys(direct.json)})`);
      }
    }
    // A binary tool (speech: raw audio bytes on success) whose every link fails: its 502.
    {
      const speech = (scn) => ({ input: `Hello SCN=${scn}`, voice: "alloy" });
      const ok200 = await post("/v1/audio/speech", speech("audio"), CDN);
      ok(ok200.status === 200 && /^audio\//.test(ok200.type) && ok200.headers.get(H) === null, `speech through the CDN, served: 200 ${ok200.type}, unchanged`);
      const direct = await post("/v1/audio/speech", speech("page"));
      ok(direct.status === 502 && direct.headers.get(H) === null, `speech whose upstream fails, direct: 502 as before (${direct.status} ${direct.text.slice(0, 100)})`);
      const r = await post("/v1/audio/speech", speech("page"), CDN);
      ok(r.status === 503 && r.headers.get(H) === "502", `speech whose upstream fails, through the CDN: 503 with ${ORIGINAL_STATUS_HEADER} 502 (${r.status})`);
      ok(!/<html/i.test(r.text) && (r.text === "" || (r.json?.originalStatus === 502 && typeof r.json?.error === "string")), `and its body is ours (JSON with originalStatus), never a page (${r.type}: ${r.text.slice(0, 160)})`);
    }
    // Route-and-execute (12-15 listing pass: a route-execute-pro 502 reached
    // the buyer as the CDN's own page): its routed tool fails upstream, the
    // answer is our non-empty JSON failure body, and through the CDN it is
    // that body as a 503 with originalStatus 502.
    {
      const task = { task: "ask a language model a question", params: { question: "SCN=page what is two plus two, in a sentence?" } };
      const direct = await post("/api/route/execute-pro", task);
      ok(direct.status === 502 && /application\/json/.test(direct.type) && direct.text.length > 0 && typeof direct.json?.error === "string" && direct.json?.tool === "route-execute-pro" && direct.headers.get(H) === null, `route-execute-pro whose routed tool fails, direct: 502 with our non-empty JSON body (${direct.status} ${direct.text.slice(0, 120)})`);
      const r = await post("/api/route/execute-pro", task, CDN);
      ok(r.status === 503 && r.headers.get(H) === "502" && r.json?.originalStatus === 502 && r.json?.error === direct.json?.error && r.json?.errorCode === direct.json?.errorCode, `...through the CDN: 503, the same JSON body plus originalStatus 502 (${r.status} ${r.text.slice(0, 120)})`);
    }
    // /mcp answers JSON-RPC: a list call is a 200 either way.
    const mcp = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { ...CDN, accept: "application/json, text/event-stream" });
    ok(mcp.status === 200 && mcp.headers.get(H) === null, `/mcp tools/list through the CDN: 200, unchanged (${mcp.status})`);
    const nf = await read(await fetch(`${free.url}/api/no-such-route-here`, { headers: CDN }));
    ok(nf.status === 404 && nf.headers.get(H) === null, `an unknown path through the CDN: 404, unchanged (${nf.status})`);
    const h = await read(await fetch(`${free.url}/health`, { headers: CDN }));
    ok(h.status === 200 && h.headers.get(H) === null, `/health through the CDN: 200, unchanged (${h.status})`);
    const bad = await post("/v1/chat/completions", { model: MODEL }, CDN);
    ok(bad.status === 400 && bad.headers.get(H) === null, `a bad /v1 body through the CDN: 400, unchanged (${bad.status})`);
    const cors = await read(await fetch(`${free.url}/api/pricing`, { headers: CDN }));
    ok(String(cors.headers.get("access-control-expose-headers") || "").includes(ORIGINAL_STATUS_HEADER), "a browser client can read the header (CORS exposes it)");
  } finally {
    await free.stop();
  }
}

// ---- 3. a PAID server: a run charged, then failed -----------------------------
{
  const { bootPaidWires } = await import("./lib/paid-wires-rig.js");
  const rig = await bootPaidWires({ label: "cdn-status-remap", env: { GATEWAY_SETTLE_FIRST: "always", REFUND_OWED_NOTICE_MINUTES: "0", LLM_ATTEMPT_MAX_MS: "1500", OPENAI_API_KEY: "stub-key-never-used" } });
  const decode = (h) => { try { return JSON.parse(Buffer.from(String(h), "base64").toString("utf8")); } catch { return null; } };
  const CHAT = { method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] }, headers: CDN };
  try {
    const offer = await rig.send(CHAT);
    ok(offer.status === 402 && offer.headers.get(H) === null && !!offer.headers.get("payment-required"), `the 402 offer through the CDN: unchanged (${offer.status})`);
    const fresh = async () => { const w = await rig.wallet("evm"); rig.fund(w, (await rig.priceOf(w, CHAT)) * 10n); return w; };
    const served = await rig.pay(await fresh(), CHAT);
    ok(served.status === 200 && served.headers.get(H) === null, `a paid call through the CDN: 200, unchanged (${served.status})`);

    const w = await fresh();
    rig.st.llmStatus = 500;
    const r = await rig.pay(w, CHAT);
    rig.st.llmStatus = 0;
    const receipt = decode(r.headers.get("payment-response"));
    ok(r.status === 503 && r.headers.get(H) === "502", `a run settled first that failed (502), through the CDN: 503 with ${ORIGINAL_STATUS_HEADER} 502 (${r.status})`);
    ok(r.json?.originalStatus === 502 && r.json?.charged === true && r.json?.retry === "same-payment" && /^0x[0-9a-f]{64}$/.test(r.json?.transaction || "") && String(r.json?.refundStatusUrl || "").includes(r.json?.transaction),
      `its body keeps charged, retry, transaction and refundStatusUrl (${JSON.stringify(r.json).slice(0, 240)})`);
    ok(receipt?.success === true && String(receipt.transaction).toLowerCase() === String(r.json?.transaction).toLowerCase(), "its PAYMENT-RESPONSE receipt header survives and names the same transaction");
    let row = null;
    await waitUntil(async () => {
      const list = (await rig.operator("/__operator/refunds.json?status=all&limit=500"))?.refunds || [];
      row = list.find((x) => x.payer === w.address.toLowerCase() && x.slug === "v1-chat") || null;
      return !!row;
    }, { deadlineMs: 60_000, stepMs: 100 });
    ok(row?.status === "owed" && row?.httpStatus === 502 && row?.note === "settle-first-failed: answer http 502",
      `the charge is booked owed with http 502 exactly as before (${JSON.stringify(row && { status: row.status, httpStatus: row.httpStatus, note: row.note })})`);
  } finally {
    await rig.stop();
    upstream.close();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
