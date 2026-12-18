#!/usr/bin/env node
// The 402 challenge header has a hard ceiling that is NOT ours to set.
//
// Measured 2026-08-29 against an external seller: a stock x402 client echoes
// every extension it is offered straight back into the payment payload -
// `info` AND the full JSON `schema` for each - so a rich 402 becomes a rich
// REQUEST header on the buyer's retry. That seller's challenge produced a
// 13,680-byte payment header; their own edge answered 431 Request Header
// Fields Too Large, and their facilitator rejected the payload before that.
// Their endpoint is effectively unpayable by a stock client.
//
// Ours is smaller but the same shape, and the size is driven by the ROUTE:
// the bazaar extension carries the tool's own input schema, so a rich tool
// has a rich challenge. A full prod sweep on 2026-08-29 put every one of 560
// paid routes under the ceiling, with 35 past the watch line and the largest
// at 10,744 (v1-chat) - NOT one of the two routes this test originally
// hardcoded, which is why it sweeps the whole catalog instead of sampling.
// Common proxy limits sit at 8 KB per header and 16 KB total.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { RAILS, GATED_RAILS } from "../src/rails.js";
import { createHmac } from "node:crypto";

const TARGET = process.env.TARGET_URL || "http://127.0.0.1:3000";
// This sweep walks every priced route on PRODUCTION on every CI run.
// Unmarked, PostHog filed each of those 402s as an outside buyer's first look
// (measured 2026-09-22). So it names itself and, when the lane holds POW_SECRET, carries the same
// signed X-Heartbeat-Token the canary sends, which is what marks a request
// synthetic on every accounting surface.
const SWEEP_UA = "agent402-ci-sweep/1.0 (+https://agent402.tools/crawler)";
const heartbeatHeaders = () => {
  const secret = (process.env.POW_SECRET || "").trim();
  if (!secret) return {};
  const minute = Math.floor(Date.now() / 60_000);
  return { "X-Heartbeat-Token": createHmac("sha256", secret).update(`heartbeat:${minute}`).digest("base64url").slice(0, 32) };
};
// PROJECTION (2026-09-10). This test measures PRODUCTION, and the extensions
// on a 402 are built from THIS tree's catalog, so a change that grows the
// challenge was caught on the run after it shipped - and the fix for it was
// then red on its own run, because prod still carried the old challenge (the
// namespace sentence in the chat tools description pushed v1-chat to 12,036;
// the trim that followed could not merge past this very lane). So with
// CHALLENGE_LOCAL_BOOT=1 the test also boots THIS tree in paid mode against a
// stub facilitator (one rail), reads the local 402 for every route, and
// PROJECTS: prod's rails and extensions with this tree's extensions and
// accept-level outputSchema swapped in. The ceiling is asserted on the
// projection - what a buyer will echo back once this tree is live - and the
// measured prod figure is printed beside it. Without the flag the old
// prod-only behaviour stands.
const LOCAL_BOOT = process.env.CHALLENGE_LOCAL_BOOT === "1";
let localBase = null, localProc = null, localFac = null;
if (LOCAL_BOOT) {
  const { bootServer } = await import("./lib/boot-server.js");
  const { createServer } = await import("node:http");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  localFac = createServer((req, res) => {
    res.writeHead(req.url === "/supported" ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} } : {}));
  });
  await new Promise((r) => localFac.listen(0, "127.0.0.1", r));
  const FAC_PORT = localFac.address().port;
  const local = await bootServer({ stores: "challenge-size", timeoutMs: 60_000, env: {
    FREE_MODE: "", TARGET_URL: "",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base",
    // MPP on, so the evm challenges in WWW-Authenticate are this tree's (they
    // are built from this tree's PAYMENT-REQUIRED); projectTotal swaps them
    // into production's header chain by chain (scripts/lib/mpp-challenge-merge.js).
    MPP_SECRET_KEY: "challenge-size-local-mpp-secret",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    // Routes production serves behind a key (X, Farcaster, Exa, judge, RugCheck,
    // speech): placeholder keys mount them so their 402 is this tree's, not
    // production's old one. Only the unpaid 402 is read; no upstream is called.
    X_BEARER_TOKEN: "challenge-size-placeholder", NEYNAR_API_KEY: "challenge-size-placeholder", EXA_API_KEY: "challenge-size-placeholder",
    TYPESAFE_API_KEY: "challenge-size-placeholder", RUGCHECK_TOOLS: "on", OPENROUTER_TTS_ENABLED: "true",
    // Mount the Decide routes too (their challenge is among the largest), with
    // a placeholder service that is never called: only the 402 is read.
    DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "challenge-size-local-placeholder-token-0000", DECIDE_LEDGER_DB: join(mkdtempSync(join(tmpdir(), "challenge-size-")), "decide.db"),
  } });
  localProc = local.child;
  localBase = local.url;
}
const stopLocal = () => { try { localProc?.kill("SIGKILL"); } catch {} try { localFac?.close(); } catch {} };
process.on("exit", stopLocal);
// Projected base64 header length for prod's challenge JSON with this tree's
// extensions and accept-level outputSchema in place of prod's.
function projectBytes(prodHeader, localHeader) {
  const dec = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
  let prod, local;
  try { prod = dec(prodHeader); local = dec(localHeader); } catch { return null; }
  // Only the bazaar extension is built from the catalog; any other extension
  // on prod's 402 is env-gated (rails, MPP, identifiers) and stays prod's.
  const merged = { ...prod, extensions: { ...(prod.extensions || {}) } };
  if (local.extensions?.bazaar !== undefined) merged.extensions.bazaar = local.extensions.bazaar; else delete merged.extensions.bazaar;
  if (!Object.keys(merged.extensions).length) delete merged.extensions;
  if (Array.isArray(prod.accepts) && Array.isArray(local.accepts)) {
    merged.accepts = prod.accepts.map((a, i) => {
      const { outputSchema: _drop, ...rest } = a || {};
      const localSchema = local.accepts[i]?.outputSchema ?? (i === 0 ? local.accepts[0]?.outputSchema : undefined);
      return localSchema !== undefined ? { ...rest, outputSchema: localSchema } : rest;
    });
  }
  return Buffer.from(JSON.stringify(withTreeRails(merged)), "utf8").toString("base64").length;
}
// Rails this tree offers that production may not yet (Arc rides on Circle's
// key and joins every 402 once it is set; Ink, a gated rail, joins once its
// facilitator list is set, so enabling it must fit too). Each is projected into prod's
// challenge as one more exact accept cloned from prod's Base accept, so the
// ceiling is judged on the challenge a buyer will get once this tree is live,
// not on the one production serves today.
const TREE_EXTRA_RAILS = [
  { network: "eip155:5042", asset: "0x3600000000000000000000000000000000000000", extra: { name: "USDC", version: "2" } },
  { network: "eip155:57073", asset: "0x2D270e6886d130D724215A266106e6832161EAEd", extra: { name: "USDC", version: "2" } },
];
// A rail in RAILS is judged by the hard ceiling; a gated rail is projected
// separately and only warns, because enabling it waits until its challenge
// fits (moving it into RAILS puts it under the hard ceiling here).
const LIVE_NETS = new Set(RAILS.map((r) => r.caip2));
const GATED_NETS = new Set(GATED_RAILS.map((r) => r.caip2));
function withTreeRails(env, { gated = false } = {}) {
  if (!env || !Array.isArray(env.accepts)) return env;
  const evm = env.accepts.find((a) => a?.scheme === "exact" && a?.network === "eip155:8453");
  if (!evm) return env;
  const { outputSchema: _drop, ...base } = evm;
  const add = TREE_EXTRA_RAILS.filter((r) => (gated ? GATED_NETS.has(r.network) : LIVE_NETS.has(r.network)) && !env.accepts.some((a) => a?.network === r.network))
    .map((r) => ({ ...base, network: r.network, asset: r.asset, extra: { ...(base.extra || {}), ...r.extra } }));
  return add.length ? { ...env, accepts: [...env.accepts, ...add] } : env;
}
/** prod's own challenge with this tree's extra rails added (no local boot). */
function projectRailsOnly(prodHeader, opts) {
  try {
    const env = JSON.parse(Buffer.from(prodHeader, "base64").toString("utf8"));
    return Buffer.from(JSON.stringify(withTreeRails(env, opts)), "utf8").toString("base64").length;
  } catch { return null; }
}
// Control: the projection must actually add the rail (a no-op projection
// would pass every run while judging the old, smaller challenge).
{
  const sample = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] })).toString("base64");
  // The live and the gated projections are checked SEPARATELY: summed, the
  // gated rail's growth alone cleared the bar with the live filter broken.
  // Each set must add at least one rail's worth (an exact accept is ~300
  // bytes of base64; 200 is the bar) per rail it holds, counted here from
  // the rail tables, not from the projection under test.
  const PER_RAIL_MIN = 200;
  for (const [label, opts, nets] of [["live", undefined, LIVE_NETS], ["gated", { gated: true }, GATED_NETS]]) {
    const expected = TREE_EXTRA_RAILS.filter((r) => nets.has(r.network)).length;
    const grown = (projectRailsOnly(sample, opts) ?? sample.length) - sample.length;
    if (expected && !(grown >= PER_RAIL_MIN * expected)) { console.log(`FAIL - control: the ${label} projection adds this tree's ${expected} ${label} rail${expected === 1 ? "" : "s"} to a prod challenge (+${grown} bytes, at least ${PER_RAIL_MIN * expected} expected)`); process.exit(1); }
    if (!expected && grown !== 0) { console.log(`FAIL - control: the ${label} projection adds ${grown} bytes with no ${label} rail to add`); process.exit(1); }
    console.log(`ok - control: the ${label} projection adds this tree's ${label} rails to a prod challenge (+${grown} bytes for ${expected} rail${expected === 1 ? "" : "s"})`);
  }
}
// A buyer's retry carries roughly the challenge plus its own signature and
// authorization (~700 bytes measured), so budget below the common 8 KB limit.
const MAX_HEADER_BYTES = Number(process.env.MAX_CHALLENGE_HEADER_BYTES) || 12_000;
const WARN_HEADER_BYTES = Number(process.env.WARN_CHALLENGE_HEADER_BYTES) || 9_000;
// The whole 402, every header: a Node fetch client reads at most 16 KB of
// response headers, and past that the buyer sees a header overflow, not a
// paywall. The challenge shares that budget with the MPP challenge, CORS and
// the security headers, so the bound is on the total. 16 offers and the MPP
// challenge are fixed per route; the per-route part has its own budget
// (CHALLENGE_VARIABLE_MAX_BYTES in src/payments.js). 15,484 leaves 900 bytes
// under Node's 16,384, for what the CDN may add (a cookie). The room left under
// it is less than one more rail; the watch line flags the routes to look at
// before a rail is added, and a new rail needs a new decision, not a higher
// ceiling.
const MAX_TOTAL_HEADER_BYTES = Number(process.env.MAX_TOTAL_HEADER_BYTES) || 15_484;
const WARN_TOTAL_HEADER_BYTES = Number(process.env.WARN_TOTAL_HEADER_BYTES) || 15_300;
// The body that provokes the largest challenge on the gateway: a priced
// model widens the MPP challenge (its quote rides in every method's request).
const GATEWAY_BODY = JSON.stringify({ model: "openai/gpt-5", max_tokens: 300, messages: [{ role: "user", content: "Reply with the single word: settled" }] });

// Read a 402 with a raised header limit: a plain fetch refuses response
// headers over 16 KB, and an oversized challenge is exactly what this test
// must measure. Answers like a fetch Response for the fields used here.
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
function read402(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method, headers, maxHeaderSize: 262144, timeout: timeoutMs }, (res) => {
      res.resume();
      const map = new Map();
      for (let i = 0; i < res.rawHeaders.length; i += 2) { const k = res.rawHeaders[i].toLowerCase(); map.set(k, map.has(k) ? `${map.get(k)}, ${res.rawHeaders[i + 1]}` : res.rawHeaders[i + 1]); }
      const lines = []; for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
      res.on("end", () => resolve({ status: res.statusCode, lines, headers: { get: (k) => map.get(String(k).toLowerCase()) ?? null, forEach: (fn) => map.forEach((v, k) => fn(v, k)) } }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const bodyFor = (t) => (t.method !== "POST" ? undefined : /^\/v1\//.test(t.path) ? GATEWAY_BODY : "{}");
const headerBytes = (res) => { let n = 20; res.headers.forEach((v, k) => { n += k.length + v.length + 4; }); return n; };
const headerMap = (res) => { const m = new Map(); res.headers.forEach((v, k) => m.set(k, v.length)); return m; };
import { mergeEvmChallenges } from "./lib/mpp-challenge-merge.js";
// The projected total: this tree's headers where the local boot answered
// them, prod's for what only prod carries (the MPP challenge, the edge's own
// headers), and the projected challenge in place of either payment-required.
function projectTotal(prodRes, localRes, projectedPR) {
  const prod = headerMap(prodRes), local = headerMap(localRes);
  let n = 20;
  for (const k of new Set([...prod.keys(), ...local.keys()])) {
    if (k === "payment-required") { n += k.length + projectedPR + 4; continue; }
    // Production's challenges, with each evm one this tree issues swapped in
    // (the Tempo challenges and any chain the local boot lacks stay prod's).
    if (k === "www-authenticate") {
      if (prod.has(k)) { const v = mergeEvmChallenges(prodRes.headers.get(k), localRes.headers.get(k) || ""); if (v) n += k.length + v.length + 4; }
      continue;
    }
    if (local.has(k) && !CONNECTION_HEADERS.has(k)) { n += k.length + local.get(k) + 4; continue; }
    if (prod.has(k) && !LOCAL_DECIDES.has(k)) n += k.length + prod.get(k) + 4;
  }
  return n;
}
// Headers this tree decides on its own (present or absent by code, not by
// deployment), so prod's copy is not carried over when the local boot omits it.
// A 402's ETag is one: this tree sends none (src/cors.js).
const LOCAL_DECIDES = new Set(["etag", "content-security-policy", "x-frame-options", "permissions-policy", "x-permitted-cross-domain-policies", "referrer-policy", "x-content-type-options"]);
// Headers the connection decides, not the tree: production's are the buyer's.
const CONNECTION_HEADERS = new Set(["keep-alive", "connection", "content-length", "transfer-encoding"]);
const CONCURRENCY = Number(process.env.CHALLENGE_CONCURRENCY) || 8;
// One header line, measured as `name: value`: a parser that caps a line
// (Python aiohttp's default max_field_size is 8,190) refuses the whole 402 on
// one line past it. Every line but PAYMENT-REQUIRED is held to it here. The
// default PAYMENT-REQUIRED is the full offer the Bazaar harvests whole (every
// accept and extension land in the listing; scripts/listing-coverage.js), so
// a line-capped client reads the compact one (X-Payment-Compact: 1, or an
// aiohttp User-Agent; scripts/test-402-real-clients.js) and the routes whose
// default line is over are reported, not failed.
const MAX_LINE_BYTES = Number(process.env.MAX_HEADER_LINE_BYTES) || 8_190;
const lineBytesOf = (name, value) => Buffer.byteLength(`${name}: ${value}`, "utf8");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// Every paid route, from the booted server's own catalog. An override exists
// for a quick spot check; the default is the whole surface, because the
// largest challenge belongs to whichever tool has the largest input schema
// and that moves whenever a kit is added.
let probes = [];
const override = (process.env.CHALLENGE_ROUTES || "").split(",").map((r) => r.trim()).filter(Boolean);
if (override.length) {
  probes = override.map((path) => ({ path, method: "POST", slug: path }));
} else {
  // Single-retry, because this reads LIVE production and a reading taken while
  // our own deploy swaps containers can fail on its own. Measured 2026-08-30 -
  // this lane failed with "the catalog listed no endpoints" while the merge
  // that triggered it was still swapping containers, and the same check passed
  // seconds later.
  // One reading is never a verdict here; a real fault fails both. Same doctrine
  // as every heartbeat probe and the Postgres alarm.
  const readCatalog = async () => {
    const res = await fetch(`${TARGET}/api/pricing`, { signal: AbortSignal.timeout(30000) });
    const body = await res.json();
    // A credits-only route (paymentMethods ["credits"], e.g. form-inbox) answers
    // 402 with credits instructions and no x402 or MPP challenge: nothing here
    // to measure, so it is not probed.
    return (body.endpoints || [])
      .filter((e) => !(Array.isArray(e.paymentMethods) && e.paymentMethods.length && e.paymentMethods.every((m) => m === "credits")))
      .map((e) => ({ path: e.path, method: e.method || "GET", slug: e.slug || e.path }));
  };
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      probes = await readCatalog();
      if (probes.length) break;
      lastErr = new Error("the catalog listed no endpoints");
    } catch (e) { lastErr = e; }
    if (attempt === 1) {
      console.log(`  catalog unreadable (${String(lastErr.message).slice(0, 60)}) - re-reading in 30s, production may be mid-deploy`);
      await new Promise((r) => setTimeout(r, 30000));
    }
  }
  if (!probes.length) {
    console.log(`FAIL - could not read the catalog from ${TARGET}/api/pricing after a retry (${String(lastErr?.message).slice(0, 80)})`);
    process.exit(1);
  }
}

const rows = [];
const skipped = [];
const statuses = {};
const queue = [...probes];
async function worker() {
  while (queue.length) {
    const t = queue.shift();
    let res;
    try {
      res = await read402(`${TARGET}${t.path}`, {
        method: t.method,
        headers: { "content-type": "application/json", "user-agent": SWEEP_UA, ...heartbeatHeaders() },
        body: bodyFor(t),
      });
    } catch (e) { skipped.push(`${t.slug}: ${String(e.message).slice(0, 40)}`); continue; }
    if (res.status !== 402) { statuses[res.status] = (statuses[res.status] || 0) + 1; continue; } // free tier, or FREE_MODE: nothing to bound
    const h = res.headers.get("payment-required") || "";
    if (!h) { rows.push({ slug: t.slug, bytes: -1 }); continue; }
    const total = headerBytes(res);
    let projected = null, projectedTotalLocal = null, wwwProjected = null;
    if (localBase) {
      try {
        const lr = await read402(`${localBase}${t.path}`, { method: t.method, headers: { "content-type": "application/json" }, body: bodyFor(t), timeoutMs: 20000 });
        const lh = lr.status === 402 ? (lr.headers.get("payment-required") || "") : "";
        if (lh) { projected = projectBytes(h, lh); if (projected != null) projectedTotalLocal = projectTotal(res, lr, projected); }
        const pw = res.headers.get("www-authenticate");
        if (lh && pw) wwwProjected = mergeEvmChallenges(pw, lr.headers.get("www-authenticate") || "") || null;
      } catch { /* a route this tree does not serve (retired) keeps the measured figure */ }
    }
    // The longest line but PAYMENT-REQUIRED, as sent (WWW-Authenticate as
    // projected with this tree's evm challenges when the local boot ran).
    let otherLine = { name: null, bytes: 0 };
    for (const [k, v] of res.lines) {
      if (/^payment-required$/i.test(k)) continue;
      const bytes = /^www-authenticate$/i.test(k) && wwwProjected ? lineBytesOf(k, wwwProjected) : lineBytesOf(k, v);
      if (bytes > otherLine.bytes) otherLine = { name: k, bytes };
    }
    // Without the local boot, the projection is prod's own challenge plus this
    // tree's extra rails, and the total grows by the same bytes.
    if (projected == null) {
      const railsOnly = projectRailsOnly(h);
      if (railsOnly != null && railsOnly !== h.length) { projected = railsOnly; projectedTotalLocal = total + (railsOnly - h.length); }
    }
    // The total is projected the same way: prod's other headers stay, the
    // challenge is this tree's.
    const gatedOnly = projectRailsOnly(h, { gated: true });
    rows.push({ slug: t.slug, bytes: h.length, projected, total, projectedTotal: projectedTotalLocal, gatedExtra: gatedOnly != null ? Math.max(0, gatedOnly - h.length) : 0, otherLine });
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

const headerless = rows.filter((r) => r.bytes < 0);
const sized = rows.filter((r) => r.bytes >= 0).sort((a, b) => b.bytes - a.bytes);

if (!sized.length) {
  // FREE_MODE boots answer 200 everywhere - there is no challenge to bound,
  // and reporting that as a pass would be a green run that proved nothing.
  // A local FREE_MODE boot has nothing to measure. Production always has paid
  // routes, so no 402 from it means the sweep could not read what a buyer gets:
  // that is a failure, never a pass that proved nothing.
  const seen = `statuses ${JSON.stringify(statuses)}; ${skipped.length} unreadable${skipped.length ? ` (${skipped.slice(0, 3).join("; ")})` : ""}`;
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(TARGET)) {
    console.log(`FAIL - no paywalled route on ${TARGET} answered a readable 402 (${seen})`);
    process.exit(1);
  }
  console.log(`no paywalled route answered a 402 on ${TARGET} - this guard needs a PAID-mode server (${seen})`);
  console.log("SKIPPED: nothing to measure");
  process.exit(0);
}

ok(headerless.length === 0, `every 402 carried a PAYMENT-REQUIRED header${headerless.length ? ` (missing on ${headerless.slice(0, 3).map((r) => r.slug).join(", ")})` : ""}`);

// The ceiling is judged on THIS tree's challenge (the projection) when the
// local boot ran; the measured prod figure is reported beside it, and a prod
// challenge already over the ceiling is called out loudly until this tree
// deploys. Without the local boot the measured figure is the verdict.
const judged = (r) => (r.projected != null ? r.projected : r.bytes);
const projectedCount = sized.filter((r) => r.projected != null).length;
if (localBase) ok(projectedCount >= sized.length * 0.9, `this tree answered a 402 for ${projectedCount} of ${sized.length} prod routes (projection is only honest when it covers the catalog)`);
const over = sized.filter((r) => judged(r) > MAX_HEADER_BYTES);
ok(over.length === 0, `no challenge over the ${MAX_HEADER_BYTES}-byte ceiling${localBase ? " (projected with this tree's extensions)" : ""}${over.length ? `: ${over.slice(0, 5).map((r) => `${r.slug} ${judged(r)}`).join(", ")} - a buyer echoes this back and proxies refuse oversized headers` : ` (${sized.length} paid routes probed)`}`);
const overOnProd = sized.filter((r) => r.bytes > MAX_HEADER_BYTES && judged(r) <= MAX_HEADER_BYTES);
if (overOnProd.length) console.log(`WARNING: production currently serves ${overOnProd.length} challenge(s) over the ceiling (${overOnProd.slice(0, 3).map((r) => `${r.slug} ${r.bytes} -> ${r.projected} with this tree`).join(", ")}) - this tree brings them under; deploy it`);

const judgedTotal = (r) => (r.projectedTotal != null ? r.projectedTotal : r.total);
const overTotal = sized.filter((r) => judgedTotal(r) > MAX_TOTAL_HEADER_BYTES);
ok(overTotal.length === 0, `no 402 over ${MAX_TOTAL_HEADER_BYTES} total header bytes${localBase ? " (projected with this tree's challenge)" : ""}${overTotal.length ? `: ${overTotal.slice(0, 5).map((r) => `${r.slug} ${judgedTotal(r)}`).join(", ")}` : ""}`);
// Gated rails: report what enabling them would do, without failing. Enabling
// one moves it into RAILS, and from then on the hard ceilings above judge it.
if (GATED_NETS.size) {
  const gatedOver = sized.filter((r) => r.gatedExtra > 0 && judgedTotal(r) + r.gatedExtra > MAX_TOTAL_HEADER_BYTES);
  const gatedOverChallenge = sized.filter((r) => r.gatedExtra > 0 && judged(r) + r.gatedExtra > MAX_HEADER_BYTES);
  const names = [...GATED_NETS].join(", ");
  if (gatedOver.length || gatedOverChallenge.length) console.log(`WARNING: gated rail(s) ${names} cannot be enabled yet: ${gatedOver.length} 402(s) would exceed ${MAX_TOTAL_HEADER_BYTES} total header bytes and ${gatedOverChallenge.length} challenge(s) ${MAX_HEADER_BYTES} bytes (worst: ${[...gatedOver].sort((a, b) => (judgedTotal(b) + b.gatedExtra) - (judgedTotal(a) + a.gatedExtra)).slice(0, 3).map((r) => `${r.slug} ${judgedTotal(r) + r.gatedExtra}`).join(", ")})`);
  else console.log(`ok - gated rail(s) ${names} would fit every 402 once enabled`);
}
// One header line.
const lineOver = sized.filter((r) => r.otherLine.bytes > MAX_LINE_BYTES);
const longestLine = [...sized].sort((a, b) => b.otherLine.bytes - a.otherLine.bytes)[0];
ok(lineOver.length === 0, `on every 402 every header line but PAYMENT-REQUIRED is ${MAX_LINE_BYTES} bytes or less (longest ${longestLine.otherLine.name} ${longestLine.otherLine.bytes} on ${longestLine.slug})${lineOver.length ? `: ${lineOver.slice(0, 5).map((r) => `${r.slug} ${r.otherLine.name} ${r.otherLine.bytes}`).join(", ")} - a parser that caps a line refuses that 402 whatever PAYMENT-REQUIRED it asks for` : ""}`);
const prLineOver = sized.filter((r) => lineBytesOf("PAYMENT-REQUIRED", "x".repeat(judged(r))) > MAX_LINE_BYTES);
if (prLineOver.length) {
  const w = [...prLineOver].sort((a, b) => judged(b) - judged(a))[0];
  console.log(`note: the default PAYMENT-REQUIRED line is over ${MAX_LINE_BYTES} bytes on ${prLineOver.length} of ${sized.length} routes (longest ${lineBytesOf("PAYMENT-REQUIRED", "x".repeat(judged(w)))} on ${w.slug}); a line-capped client reads them through the compact header, and the full offer stays whole for the Bazaar`);
}
const overTotalOnProd = sized.filter((r) => r.total > MAX_TOTAL_HEADER_BYTES && judgedTotal(r) <= MAX_TOTAL_HEADER_BYTES);
if (overTotalOnProd.length) console.log(`WARNING: production currently serves ${overTotalOnProd.length} 402(s) over ${MAX_TOTAL_HEADER_BYTES} total header bytes (${overTotalOnProd.slice(0, 3).map((r) => `${r.slug} ${r.total} -> ${r.projectedTotal}`).join(", ")}) - this tree brings them under`);
const warnTotal = sized.filter((r) => judgedTotal(r) > WARN_TOTAL_HEADER_BYTES && judgedTotal(r) <= MAX_TOTAL_HEADER_BYTES);
const byTotal = [...sized].sort((a, b) => judgedTotal(b) - judgedTotal(a));
console.log(`largest 402 in total header bytes: ${byTotal[0].slug} at ${judgedTotal(byTotal[0])}${byTotal[0].projectedTotal != null ? ` projected (measured on prod ${byTotal[0].total})` : ""}`);
if (warnTotal.length) console.log(`WARNING: ${warnTotal.length} route(s) past the ${WARN_TOTAL_HEADER_BYTES}-byte total watch line`);
const warn = sized.filter((r) => judged(r) > WARN_HEADER_BYTES && judged(r) <= MAX_HEADER_BYTES);
const byJudged = [...sized].sort((a, b) => judged(b) - judged(a));
console.log(`\nlargest challenge: ${byJudged[0].slug} at ${judged(byJudged[0])} bytes${byJudged[0].projected != null ? ` projected (measured on prod ${byJudged[0].bytes})` : ""} (smallest ${judged(byJudged[byJudged.length - 1])})`);
if (warn.length) {
  console.log(`WARNING: ${warn.length} route(s) past the ${WARN_HEADER_BYTES}-byte watch line - trim an extension before adding a rail`);
  for (const r of warn.slice(0, 10)) console.log(`   ${String(judged(r)).padStart(6)}  ${r.slug}`);
}
if (skipped.length) console.log(`(${skipped.length} route(s) could not be probed: ${skipped.slice(0, 3).join("; ")})`);
console.log(`${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
