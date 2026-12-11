// Load run: N paid x402 calls to production from the CI burner, under a hard
// total cap. Dispatched by hand only (.github/workflows/load-run.yml).
//
// Each call picks one tool at random from the load set and sends its published
// example (the request scripts/refresh-bazaar.js builds from /openapi.json),
// paid with x402 exact on Base by BURNER_KEY. The load set is read from the
// live /api/pricing at the start of the run (selectLoadTools):
//   - computePayable: the server's own proof-of-work list (src/free-tier.js
//     less WALLET_ONLY_SLUGS in src/pow.js), the same signal the keep-alive's
//     zero-upstream pass reads (UPSTREAM_FREE_ONLY in scripts/refresh-bazaar.js):
//     pure CPU, no egress, no upstream key, no model;
//   - not modelBacked or aiGenerated, not quoted, model-priced or formula
//     priced, not identity-bound, not async, not multipart;
//   - not an exempt kind of the keep-alive plan (scripts/lib/keepalive-plan.js
//     exemptKind: the lasting-effect list in src/lasting-effect-slugs.js, the
//     route-execute tiers, and the rows the server flags);
//   - a fixed list price above zero and at or under LOAD_MAX_PRICE_USD.
//
// Caps, each checked before a call starts:
//   - money: what has been signed plus what in-flight calls may sign plus the
//     next call's price must stay at or under max_usd (refused above
//     HARD_MAX_USD). Each call's signature is held to its tool's list price
//     (scripts/lib/buyer-guard.js), so the total signed never passes max_usd;
//   - failures: 20 non-200 answers in a row stop the run;
//   - health: /health must read ok and every status word on
//     /api/gateway-status must be a healthy word (HEALTHY_WORDS), read before
//     the first call and every HEALTH_EVERY calls.
//
// Every request carries X-Heartbeat-Token (HMAC of POW_SECRET over the UTC
// minute, the marker paid-canary.js sends), so every surface books these buys
// as ours. The run refuses to start without POW_SECRET.
//
// The log carries counts per status class, the settled count, the spend, the
// p50/p95 latency and the stop reason. It runs under PUBLIC_LOG=1 in the
// workflow (scripts/lib/public-log.js), which withholds the dollar figures;
// no address or transaction hash is printed. The summary JSON goes to
// LOAD_SUMMARY_FILE through forPublicFile.
//
// Exit codes: 0 = the run reached its count or its money cap · 1 = stopped
// early (failures or health) · 2 = misconfigured (inputs, key, secret, set).
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { exemptKind, usdMicros, microsToUsd } from "./lib/keepalive-plan.js";
import { assertOwnPaidTarget, guardCappedSigning, signedEvmValueOf } from "./lib/buyer-guard.js";
import { installPublicLog, figure, forPublicFile } from "./lib/public-log.js";
import { examplesFromSpec, sweepRequest } from "./refresh-bazaar.js";
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { WORD_KEYS, NON_WORD_FIELDS } from "../src/gateway-status-legend.js";

export const LOAD_DEFAULTS = Object.freeze({ count: 10_000, maxUsd: 25, perSecond: 2 });
/** The most one run may be asked to spend; a larger max_usd is refused. */
export const HARD_MAX_USD = 30;
/** The most calls one run makes (10,000 at 2 a second fits the job's timeout). */
export const MAX_COUNT = 10_000;
/** The fastest start rate a run may ask for. */
export const MAX_PER_SECOND = 5;
/** The dearest tool in the load set. */
export const LOAD_MAX_PRICE_USD = 0.005;
export const HEALTH_EVERY = 200;
export const MAX_CONSECUTIVE_FAILURES = 20;
export const CALL_TIMEOUT_MS = 60_000;
export const BASE = "eip155:8453";

const positive = (raw, fallback) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : NaN;
};

/** The run's inputs from the environment, or { error } naming the one refused. */
export function parseLoadInputs(env = process.env) {
  const count = positive(env.LOAD_COUNT, LOAD_DEFAULTS.count);
  const maxUsd = positive(env.LOAD_MAX_USD, LOAD_DEFAULTS.maxUsd);
  const perSecond = positive(env.LOAD_PER_SECOND, LOAD_DEFAULTS.perSecond);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) return { error: `count must be a whole number from 1 to ${MAX_COUNT}` };
  if (!(maxUsd > 0)) return { error: "max_usd must be a positive number" };
  if (maxUsd > HARD_MAX_USD) return { error: `max_usd is over the hard cap of ${HARD_MAX_USD}; refused` };
  if (!(perSecond > 0) || perSecond > MAX_PER_SECOND) return { error: `per_second must be above 0 and at most ${MAX_PER_SECOND}` };
  return { count, maxUsd, perSecond, maxMicros: usdMicros(maxUsd) };
}

/** A fixed list price in micro-USD ("$0.002" -> 2000), or 0 when the price is not a plain figure. */
export function fixedPriceMicros(price) {
  const s = String(price ?? "").trim();
  return /^\$\d+(?:\.\d+)?$/.test(s) ? usdMicros(s) : 0;
}

/** Why a /api/pricing row is left out of the load set, or null. */
export function loadExclusion(row, { maxPriceMicros = usdMicros(LOAD_MAX_PRICE_USD), multipartKeys = new Set() } = {}) {
  if (!row || typeof row !== "object" || typeof row.slug !== "string" || typeof row.path !== "string") return "unreadable";
  if (row.computePayable !== true) return "not pure CPU";
  if (row.modelBacked === true || row.aiGenerated === true) return "model-backed";
  if (row.quoted === true || row.pricedByModel === true || row.quoteFormula !== undefined || row.fromUsd !== undefined) return "quoted";
  if (row.identityBound === true) return "identity-bound";
  if (row.async === true) return "async";
  const kind = exemptKind(row);
  if (kind) return kind;
  if (multipartKeys.has(`${String(row.method || "").toUpperCase()} ${row.path}`)) return "multipart";
  const p = fixedPriceMicros(row.price);
  if (!(p > 0)) return "no fixed price";
  if (p > maxPriceMicros) return "over the price ceiling";
  return null;
}

/** The load set: { slug, method, path, priceMicros } for each row that passes. */
export function selectLoadTools(rows, { examples = null, maxPriceMicros = usdMicros(LOAD_MAX_PRICE_USD) } = {}) {
  const multipartKeys = new Set(examples?.multipart ? [...examples.multipart.keys()] : []);
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => loadExclusion(r, { maxPriceMicros, multipartKeys }) === null)
    .map((r) => ({ slug: r.slug, method: String(r.method || "GET").toUpperCase(), path: r.path, priceMicros: fixedPriceMicros(r.price) }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The status words read as healthy. Any other word stops the run. */
export const HEALTHY_WORDS = Object.freeze(new Set([
  "ok", "on", "off", "fresh", "clear", "none", "publics", "fallback", "idle", "starting",
  "unconfigured", "disabled", "verify-only", "observe", "refuse",
]));

/** Every status word in a /api/gateway-status answer: [path, word]. */
export function statusWords(body) {
  const out = [];
  const walk = (v, path, depth) => {
    if (!v || typeof v !== "object" || depth > 4) return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && WORD_KEYS.includes(k)) out.push([`${path}.${k}`, x]);
      else if (x && typeof x === "object" && !Array.isArray(x)) walk(x, `${path}.${k}`, depth + 1);
    }
  };
  for (const [field, v] of Object.entries(body || {})) {
    if (NON_WORD_FIELDS.includes(field)) continue;
    if (typeof v === "string") out.push([field, v]);
    else walk(v, field, 0);
  }
  return out;
}

/** Why production does not read healthy, or null. `health` and `gateway` are
 *  the parsed answers, or null when the read failed. */
export function healthVerdict(health, gateway) {
  if (!health || typeof health !== "object") return "health: unreadable";
  if (health.ok !== true) return "health: not ok";
  if (!gateway || typeof gateway !== "object") return "gateway-status: unreadable";
  const words = statusWords(gateway);
  if (!words.length) return "gateway-status: no status words";
  const bad = words.find(([, w]) => !HEALTHY_WORDS.has(w));
  return bad ? `gateway-status: ${bad[0]} reads ${bad[1]}` : null;
}

/** The marker paid-canary.js sends: HMAC(POW_SECRET, "heartbeat:<UTC minute>"). */
export function heartbeatToken(secret, nowMs = Date.now()) {
  return createHmac("sha256", secret).update(`heartbeat:${Math.floor(nowMs / 60_000)}`).digest("base64url").slice(0, 32);
}

/** A fetch that adds the marker to every request, the paid retry included:
 *  built as a Request so the payment header the x402 client set is kept. */
export function markInternal(fetchImpl, secret, now = Date.now) {
  if (!secret) throw new Error("markInternal needs POW_SECRET");
  return (input, init) => {
    const req = new Request(input, init);
    req.headers.set("X-Heartbeat-Token", heartbeatToken(secret, now()));
    return fetchImpl(req);
  };
}

/** The class a call's answer is counted under. */
export function statusClass(status) {
  if (!Number.isInteger(status)) return "transport";
  if (status === 402) return "402";
  if (status === 429) return "429";
  return `${Math.floor(status / 100)}xx`;
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/**
 * The run loop, with every effect handed in (tested offline against stubs).
 *   callOnce(tool, capMicros) -> { status, settled, signedMicros, latencyMs }
 *     signs at most capMicros (the tool's price) and never throws.
 *   readHealth() -> null when healthy, else the reason.
 * Calls start at most perSecond a second, at most `concurrency` at once.
 */
export async function runLoad({
  tools, count, maxMicros, perSecond, callOnce, readHealth,
  concurrency = Math.min(16, Math.max(2, Math.ceil(perSecond * 4))),
  healthEvery = HEALTH_EVERY, maxConsecutiveFailures = MAX_CONSECUTIVE_FAILURES,
  random = Math.random, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onProgress = null,
}) {
  const s = {
    started: 0, completed: 0, settled: 0, byClass: {}, byTool: {},
    signedMicros: 0, settledMicros: 0, reservedMicros: 0, peakCommittedMicros: 0,
    latencies: [], consecutiveFailures: 0, stopReason: null,
  };
  const inflight = new Set();
  const stop = (reason) => { if (!s.stopReason) s.stopReason = reason; };
  if (!Array.isArray(tools) || !tools.length) { stop("empty tool set"); return finish(); }

  const first = await readHealth();
  if (first) stop(`health before start: ${first}`);
  const t0 = now();
  const gapMs = 1000 / perSecond;

  for (let i = 0; i < count && !s.stopReason; i++) {
    if (i > 0 && i % healthEvery === 0) {
      const why = await readHealth();
      if (why) { stop(why); break; }
    }
    if (s.stopReason) break;
    const tool = tools[Math.min(tools.length - 1, Math.floor(random() * tools.length))];
    const committed = s.signedMicros + s.reservedMicros;
    if (committed + tool.priceMicros > maxMicros) { stop("money cap"); break; }
    const due = t0 + i * gapMs - now();
    if (due > 0) await sleep(due);
    while (inflight.size >= concurrency) await Promise.race(inflight);
    if (s.stopReason) break;
    s.reservedMicros += tool.priceMicros;
    s.peakCommittedMicros = Math.max(s.peakCommittedMicros, s.signedMicros + s.reservedMicros);
    s.started++;
    const p = (async () => {
      let r;
      try { r = await callOnce(tool, tool.priceMicros); } catch { r = { status: null, settled: false, signedMicros: tool.priceMicros, latencyMs: null }; }
      s.reservedMicros -= tool.priceMicros;
      // A signature is held to the tool's price; a figure above it is counted at the price.
      const signed = Math.min(tool.priceMicros, Math.max(0, Number(r?.signedMicros) || 0));
      s.signedMicros += signed;
      if (r?.status === 200 && r?.settled === true) { s.settled++; s.settledMicros += signed; }
      const cls = statusClass(r?.status);
      s.byClass[cls] = (s.byClass[cls] || 0) + 1;
      const t = (s.byTool[tool.slug] ||= {});
      t[cls] = (t[cls] || 0) + 1;
      if (Number.isFinite(r?.latencyMs)) s.latencies.push(r.latencyMs);
      s.completed++;
      if (r?.status === 200) s.consecutiveFailures = 0;
      else if (++s.consecutiveFailures >= maxConsecutiveFailures) stop(`${maxConsecutiveFailures} failures in a row`);
      if (onProgress && s.completed % 1000 === 0) onProgress(s);
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  }
  await Promise.all(inflight);
  if (!s.stopReason) stop("completed");
  return finish();

  function finish() {
    const sorted = [...s.latencies].sort((a, b) => a - b);
    return {
      stopReason: s.stopReason, started: s.started, completed: s.completed, settled: s.settled,
      byClass: s.byClass, byTool: s.byTool,
      signedMicros: s.signedMicros, settledMicros: s.settledMicros, peakCommittedMicros: s.peakCommittedMicros,
      p50Ms: percentile(sorted, 50), p95Ms: percentile(sorted, 95),
    };
  }
}

/** The exit code a finished run ends with. */
export const exitCodeOf = (stopReason) => (stopReason === "completed" || stopReason === "money cap" ? 0 : 1);

async function readJson(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) { await r.text().catch(() => ""); return null; }
    return await r.json();
  } catch { return null; }
}

// --- CLI (network). Importing this module for tests runs none of this. ---
export async function main(env = process.env) {
  installPublicLog();
  const inputs = parseLoadInputs(env);
  if (inputs.error) { console.error(`load-run: ${inputs.error}`); return 2; }
  let target;
  try { target = assertOwnPaidTarget(env.TARGET_URL || "https://agent402.tools", "load-run", { env, throwOnRefuse: true }).replace(/\/+$/, ""); }
  catch (e) { console.error(String(e?.message || e)); return 2; }
  const pk = String(env.BURNER_KEY || "").trim();
  if (!pk) { console.error("load-run: no BURNER_KEY; nothing is paid"); return 2; }
  const secret = String(env.POW_SECRET || "").trim();
  if (!secret) { console.error("load-run: no POW_SECRET; the buys could not be booked as ours, so none is made"); return 2; }
  const marked = markInternal(fetch, secret);

  const [pricing, spec] = await Promise.all([readJson(`${target}/api/pricing`, marked), readJson(`${target}/openapi.json`, marked)]);
  if (!pricing || !spec) { console.error("load-run: /api/pricing or /openapi.json unreadable; nothing is paid"); return 2; }
  const examples = examplesFromSpec(spec);
  const tools = selectLoadTools(pricing.endpoints, { examples });
  if (!tools.length) { console.error("load-run: the load set is empty; nothing is paid"); return 2; }
  console.log(`load-run: ${tools.length} tools in the load set (pure CPU, fixed price at or under ${LOAD_MAX_PRICE_USD} USD); count ${inputs.count}, ${inputs.perSecond}/s, cap $${figure(inputs.maxUsd, env)}`);

  const [{ privateKeyToAccount }, { x402Client }, { registerExactEvmScheme }, { wrapFetchWithPayment }] = await Promise.all([
    import("viem/accounts"), import("@x402/core/client"), import("@x402/evm/exact/client"), import("@x402/fetch"),
  ]);
  const account = privateKeyToAccount(pk);

  const callOnce = async (tool, capMicros) => {
    let signedMicros = 0;
    const client = disableVendorSpendControls(new x402Client());
    registerExactEvmScheme(client, { signer: account });
    guardCappedSigning(client, { maxUsd: microsToUsd(capMicros), networks: [BASE], log: () => {} });
    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      const v = signedEvmValueOf(paymentPayload);
      signedMicros = v === null ? capMicros : Number(v);
    });
    const payFetch = wrapFetchWithPayment(marked, client);
    const started = Date.now();
    try {
      const { url, init } = await sweepRequest(tool, examples, { target });
      const res = await payFetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      const settled = Boolean(res.headers.get("payment-response") || res.headers.get("x-payment-response"));
      await res.arrayBuffer().catch(() => null);
      return { status: res.status, settled, signedMicros, latencyMs: Date.now() - started };
    } catch {
      return { status: null, settled: false, signedMicros, latencyMs: null };
    }
  };
  const readHealth = async () => healthVerdict(await readJson(`${target}/health`, marked), await readJson(`${target}/api/gateway-status`, marked));

  const startedAt = new Date().toISOString();
  const out = await runLoad({
    tools, count: inputs.count, maxMicros: inputs.maxMicros, perSecond: inputs.perSecond, callOnce, readHealth,
    onProgress: (s) => console.log(`progress: ${s.completed} done, by class ${JSON.stringify(s.byClass)}, settled ${s.settled}`),
  });
  const spent = microsToUsd(out.settledMicros);
  console.log(`by class: ${JSON.stringify(out.byClass)}`);
  console.log(`settled: ${out.settled} of ${out.completed}`);
  console.log(`spent: $${figure(spent.toFixed(6), env)} (signed $${figure(microsToUsd(out.signedMicros).toFixed(6), env)})`);
  console.log(`latency: p50 ${out.p50Ms ?? "n/a"} ms, p95 ${out.p95Ms ?? "n/a"} ms`);
  console.log(`stop reason: ${out.stopReason}`);
  const file = String(env.LOAD_SUMMARY_FILE || "").trim();
  if (file) {
    const summary = {
      startedAt, endedAt: new Date().toISOString(), inputs: { count: inputs.count, perSecond: inputs.perSecond },
      toolCount: tools.length, stopReason: out.stopReason, started: out.started, completed: out.completed, settled: out.settled,
      byClass: out.byClass, byTool: out.byTool, p50Ms: out.p50Ms, p95Ms: out.p95Ms,
      spentUsd: spent, signedUsd: microsToUsd(out.signedMicros), maxUsd: inputs.maxUsd,
    };
    writeFileSync(file, JSON.stringify(forPublicFile(summary, env), null, 2) + "\n");
  }
  return exitCodeOf(out.stopReason);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e) => { console.error(`load-run: ${String(e?.message || e).slice(0, 200)}`); process.exit(1); });
}
