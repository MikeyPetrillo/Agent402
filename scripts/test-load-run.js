#!/usr/bin/env node
// The load run (scripts/load-run.js, .github/workflows/load-run.yml): the
// load set's filter, the money cap, the failure stop, the health stop, the
// internal-booking marker, and one whole run of the script against a loopback
// stub that answers 402, records each signed authorization and settles
// nothing. The key is a throwaway; nothing reaches a chain.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const SECRET = randomBytes(16).toString("hex");
process.env.POW_SECRET = SECRET;
const { verifyHeartbeatToken } = await import("../src/pow.js");
const {
  parseLoadInputs, selectLoadTools, loadExclusion, healthVerdict, statusWords, markInternal, heartbeatToken,
  runLoad, statusClass, exitCodeOf, HARD_MAX_USD, LOAD_DEFAULTS,
} = await import("./load-run.js");
const { examplesFromSpec } = await import("./refresh-bazaar.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- inputs ---
{
  const d = parseLoadInputs({});
  ok(d.count === 10_000 && d.maxUsd === 25 && d.perSecond === 2 && d.maxMicros === 25_000_000, "defaults: 10000 calls, $25 cap, 2 a second");
  ok(LOAD_DEFAULTS.maxUsd === 25 && HARD_MAX_USD === 30, "the hard cap is 30");
  ok(!parseLoadInputs({ LOAD_MAX_USD: "30" }).error, "control: max_usd 30 is accepted");
  ok(/hard cap/.test(parseLoadInputs({ LOAD_MAX_USD: "30.01" }).error || ""), "max_usd above 30 is refused");
  ok(parseLoadInputs({ LOAD_MAX_USD: "abc" }).error && parseLoadInputs({ LOAD_MAX_USD: "0" }).error && parseLoadInputs({ LOAD_MAX_USD: "-1" }).error, "a max_usd that is not a positive number is refused");
  ok(parseLoadInputs({ LOAD_COUNT: "0" }).error && parseLoadInputs({ LOAD_COUNT: "10001" }).error && parseLoadInputs({ LOAD_COUNT: "1.5" }).error, "a count outside 1..10000 or not whole is refused");
  ok(parseLoadInputs({ LOAD_PER_SECOND: "6" }).error && parseLoadInputs({ LOAD_PER_SECOND: "0" }).error && !parseLoadInputs({ LOAD_PER_SECOND: "5" }).error, "per_second is held above 0 and at most 5");
}

// --- the load set ---
const row = (slug, extra = {}) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.002", computePayable: true, modelBacked: false, ...extra });
{
  const rows = [
    row("hash"),
    row("cheap-get", { method: "GET", price: "$0.001" }),
    row("at-ceiling", { price: "$0.005" }),
    row("over-ceiling", { price: "$0.006" }),
    row("egress", { computePayable: false }),
    row("model", { modelBacked: true }),
    row("ai", { aiGenerated: true }),
    row("quoted", { quoted: true, fromUsd: 0.001 }),
    row("by-model", { pricedByModel: true }),
    row("formula", { quoteFormula: "x" }),
    row("memory-write", { identityBound: true }),
    row("attest"),
    row("route-execute"),
    row("slow", { async: true }),
    row("free", { price: "$0" }),
    row("range", { price: "from $0.001" }),
    row("upload"),
  ];
  const spec = { paths: { "/api/upload": { post: { requestBody: { content: { "multipart/form-data": { example: { lang: "en" } } } } } } } };
  const set = selectLoadTools(rows, { examples: examplesFromSpec(spec) });
  ok(JSON.stringify(set.map((t) => t.slug)) === JSON.stringify(["at-ceiling", "cheap-get", "hash"]), `only pure-CPU fixed-price tools at or under the ceiling are kept (${set.map((t) => t.slug).join(",")})`);
  ok(set.find((t) => t.slug === "cheap-get").priceMicros === 1000 && set.find((t) => t.slug === "cheap-get").method === "GET", "a kept tool carries its price in micro-USD and its method");
  const why = Object.fromEntries(rows.map((r) => [r.slug, loadExclusion(r, { multipartKeys: new Set(["POST /api/upload"]) })]));
  ok(why.egress === "not pure CPU" && why.model === "model-backed" && why.ai === "model-backed" && why.quoted === "quoted" && why["by-model"] === "quoted" && why.formula === "quoted", "egress, model-backed and quoted tools are left out");
  ok(why["memory-write"] === "identity-bound" && why.attest === "lasting-effect" && why["route-execute"] === "route-execute" && why.slow === "async", "identity-bound, lasting-effect (the keep-alive plan's list), route-execute and async tools are left out");
  ok(why.free === "no fixed price" && why.range === "no fixed price" && why["over-ceiling"] === "over the price ceiling" && why.upload === "multipart", "a free, ranged, dearer or multipart tool is left out");
}

// --- health ---
{
  const good = { configured: true, status: "ok", upstreamBuyerEvm: { status: "ok", chains: { arc: { configured: true, status: "ok" } } }, solanaHistory: { status: "fallback" }, sharedLimits: { status: "on", alert: "ok" }, upstreamCaps: "ok", legend: { ok: "Working", low: "Low" }, loopLag: { watching: true } };
  ok(healthVerdict({ ok: true }, good) === null, "control: ok health and healthy words read healthy");
  ok(statusWords(good).some(([p]) => p === "upstreamBuyerEvm.chains.arc.status") && !statusWords(good).some(([p]) => p.startsWith("legend")), "nested words are read and the legend is not");
  ok(/toolFailures\.status reads degraded/.test(healthVerdict({ ok: true }, { ...good, toolFailures: { status: "degraded" } }) || ""), "one unhealthy word stops, named with its field");
  ok(/arc\.status reads low/.test(healthVerdict({ ok: true }, { ...good, upstreamBuyerEvm: { status: "ok", chains: { arc: { status: "low" } } } }) || ""), "a nested unhealthy word stops");
  ok(/alert reads sustained/.test(healthVerdict({ ok: true }, { ...good, sharedLimits: { status: "on", alert: "sustained" } }) || ""), "an alert word stops");
  ok(/reads unknown/.test(healthVerdict({ ok: true }, { ...good, upstreamCaps: "unknown" }) || ""), "unknown is not healthy");
  ok(healthVerdict({ ok: false }, good) === "health: not ok" && healthVerdict(null, good) === "health: unreadable" && healthVerdict({ ok: true }, null) === "gateway-status: unreadable", "health not ok, or an unreadable read, stops");
}

// --- the run loop against stubs ---
const tools = [{ slug: "a", method: "POST", path: "/api/a", priceMicros: 1000 }, { slug: "b", method: "POST", path: "/api/b", priceMicros: 2000 }];
const fast = { sleep: async () => {}, now: () => 0 };
const paid = (status = 200) => async (tool, cap) => ({ status, settled: status === 200, signedMicros: cap, latencyMs: 5 });
{
  const done = await runLoad({ tools, count: 50, maxMicros: 1_000_000, perSecond: 2, callOnce: paid(), readHealth: async () => null, ...fast });
  ok(done.stopReason === "completed" && done.started === 50 && done.settled === 50 && done.byClass["2xx"] === 50 && exitCodeOf(done.stopReason) === 0, `control: under the cap every call runs (${done.stopReason}, ${done.started})`);
  ok(done.p50Ms === 5 && done.p95Ms === 5 && done.settledMicros === done.signedMicros, "latency percentiles and the settled spend are reported");
}
{
  // Slow calls, eight at once: reservations hold the cap while calls are in flight.
  const slow = async (tool, cap) => { await new Promise((r) => setTimeout(r, 2)); return { status: 200, settled: true, signedMicros: cap, latencyMs: 2 }; };
  const capped = await runLoad({ tools, count: 10_000, maxMicros: 25_500, perSecond: 5, concurrency: 8, callOnce: slow, readHealth: async () => null, ...fast });
  ok(capped.stopReason === "money cap" && capped.signedMicros <= 25_500 && capped.peakCommittedMicros <= 25_500 && capped.signedMicros > 25_500 - 2000 - 1, `the run stops when the next call would pass the cap (signed ${capped.signedMicros}, peak ${capped.peakCommittedMicros})`);
  ok(exitCodeOf(capped.stopReason) === 0, "reaching the money cap is a clean end");
  // A call that reports more than its price is counted at its price, never less.
  const over = await runLoad({ tools: [tools[0]], count: 3, maxMicros: 1_000_000, perSecond: 2, callOnce: async () => ({ status: 200, settled: true, signedMicros: 999_999, latencyMs: 1 }), readHealth: async () => null, ...fast });
  ok(over.signedMicros === 3000, "a signature is counted at most at its tool's price (the guard holds it there)");
  // A call that throws after signing counts at its price.
  const threw = await runLoad({ tools: [tools[0]], count: 2, maxMicros: 1_000_000, perSecond: 2, callOnce: async () => { throw new Error("x"); }, readHealth: async () => null, ...fast });
  ok(threw.signedMicros === 2000 && threw.byClass.transport === 2, "a call that throws is counted as signed and as a transport failure");
}
{
  const failing = await runLoad({ tools, count: 500, maxMicros: 1_000_000, perSecond: 2, concurrency: 1, callOnce: paid(502), readHealth: async () => null, ...fast });
  ok(failing.stopReason === "20 failures in a row" && failing.started === 20 && failing.byClass["5xx"] === 20 && exitCodeOf(failing.stopReason) === 1, `20 failures in a row stop the run (${failing.stopReason}, started ${failing.started})`);
  let n = 0;
  const flaky = async (tool, cap) => ({ status: ++n % 19 === 0 ? 200 : 402, settled: false, signedMicros: 0, latencyMs: 1 });
  const reset = await runLoad({ tools, count: 100, maxMicros: 1_000_000, perSecond: 2, concurrency: 1, callOnce: flaky, readHealth: async () => null, ...fast });
  ok(reset.stopReason === "completed" && reset.byClass["402"] > 90, "control: a 200 inside every 19 failures resets the count");
}
{
  let reads = 0;
  const turns = async () => (++reads >= 3 ? "gateway-status: toolFailures.status reads failing" : null);
  const sick = await runLoad({ tools, count: 1000, maxMicros: 1_000_000, perSecond: 2, callOnce: paid(), readHealth: turns, ...fast });
  ok(sick.stopReason === "gateway-status: toolFailures.status reads failing" && sick.started === 400 && reads === 3 && exitCodeOf(sick.stopReason) === 1, `health is read before the start and every 200 calls, and a bad read stops the run (started ${sick.started}, reads ${reads})`);
  const before = await runLoad({ tools, count: 10, maxMicros: 1_000_000, perSecond: 2, callOnce: paid(), readHealth: async () => "health: not ok", ...fast });
  ok(before.started === 0 && /^health before start/.test(before.stopReason), "an unhealthy read before the start makes no call");
  const empty = await runLoad({ tools: [], count: 10, maxMicros: 1_000_000, perSecond: 2, callOnce: paid(), readHealth: async () => null, ...fast });
  ok(empty.started === 0 && empty.stopReason === "empty tool set", "an empty set makes no call");
}
{
  // Pacing: starts are spaced 1/perSecond apart on the run's clock.
  let clock = 0;
  const starts = [];
  await runLoad({ tools, count: 5, maxMicros: 1_000_000, perSecond: 2, callOnce: async (t, c) => { starts.push(clock); return { status: 200, settled: true, signedMicros: c, latencyMs: 1 }; }, readHealth: async () => null, now: () => clock, sleep: async (ms) => { clock += ms; } });
  ok(JSON.stringify(starts) === JSON.stringify([0, 500, 1000, 1500, 2000]), `calls start at most per_second a second (${starts.join(",")})`);
  ok(statusClass(null) === "transport" && statusClass(402) === "402" && statusClass(429) === "429" && statusClass(503) === "5xx" && statusClass(200) === "2xx", "status classes");
}

// --- the marker ---
{
  const seen = [];
  const f = markInternal(async (req) => { seen.push(req); return new Response("{}"); }, SECRET);
  await f(new Request("http://127.0.0.1/api/x", { method: "POST", headers: { "PAYMENT-SIGNATURE": "sig" }, body: "{}" }));
  await f("http://127.0.0.1/api/y", { method: "GET" });
  ok(seen.every((r) => verifyHeartbeatToken(r.headers.get("x-heartbeat-token"))), "every request carries a token the server's own check accepts");
  ok(seen[0].headers.get("payment-signature") === "sig" && seen[0].method === "POST", "the paid retry keeps its payment header and method");
  ok(!verifyHeartbeatToken(heartbeatToken("another-secret")), "control: a token from another secret is refused");
  let threw = false;
  try { markInternal(fetch, ""); } catch { threw = true; }
  ok(threw, "no marker without POW_SECRET");
}

// --- the whole script against a loopback stub ---
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TX = `0x${"ab".repeat(32)}`;
async function stubRun(env, { gateway = { status: "ok", toolFailures: { status: "ok" } } } = {}) {
  const endpoints = [row("hash", { price: "$0.001" }), row("echo-get", { method: "GET", price: "$0.002" }), row("egress", { computePayable: false, price: "$0.001" })];
  const spec = { paths: {
    "/api/hash": { post: { requestBody: { content: { "application/json": { example: { text: "hello" } } } } } },
    "/api/echo-get": { get: { parameters: [{ name: "q", in: "query", example: "x" }] } },
  } };
  const requests = [];
  const signed = [];
  const srv = createServer((req, res) => {
    req.resume();
    requests.push({ url: req.url, marked: verifyHeartbeatToken(req.headers["x-heartbeat-token"]) });
    const json = (code, body, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (req.url === "/api/pricing") return json(200, { endpoints });
    if (req.url === "/openapi.json") return json(200, spec);
    if (req.url === "/health") return json(200, { ok: true });
    if (req.url === "/api/gateway-status") return json(200, gateway);
    const slug = req.url.split("?")[0].replace("/api/", "");
    const r = endpoints.find((e) => e.slug === slug);
    if (!r) return json(404, {});
    const sig = req.headers["payment-signature"];
    if (sig) {
      const p = JSON.parse(Buffer.from(sig, "base64").toString());
      signed.push([slug, Number(p.payload.authorization?.value)]);
      return json(200, { ok: true }, { "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: TX, network: "eip155:8453" })).toString("base64") });
    }
    const price = Number(String(r.price).slice(1)) * 1e6;
    const pr = { x402Version: 2, error: "payment required", resource: { url: `http://127.0.0.1${req.url}`, description: "", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(price), asset: USDC_BASE, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") }).end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "load-run-"));
  const summaryFile = join(dir, "summary.json");
  const key = `0x${randomBytes(32).toString("hex")}`;
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL("./load-run.js", import.meta.url))], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: `http://127.0.0.1:${srv.address().port}`, BURNER_KEY: key, POW_SECRET: SECRET, LOAD_SUMMARY_FILE: summaryFile, ...env },
    });
    let o = "";
    p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d));
    p.on("close", (code) => resolve({ code, out: o }));
  });
  srv.close();
  let summary = null;
  try { summary = JSON.parse(readFileSync(summaryFile, "utf8")); } catch { /* none written */ }
  return { ...out, requests, signed, summary, total: signed.reduce((s, [, v]) => s + v, 0) };
}
{
  const capped = await stubRun({ LOAD_COUNT: "40", LOAD_MAX_USD: "0.0105", LOAD_PER_SECOND: "5", PUBLIC_LOG: "1" });
  ok(capped.code === 0 && /stop reason: money cap/.test(capped.out), `a run stops at its money cap and ends clean (exit ${capped.code})\n${capped.out.slice(-400)}`);
  ok(capped.total <= 10_500 && capped.total > 10_500 - 2000 - 1, `the signed total stays under the cap (${capped.total})`);
  ok(capped.signed.every(([slug, v]) => (slug === "hash" && v === 1000) || (slug === "echo-get" && v === 2000)) && !capped.signed.some(([s]) => s === "egress"), "each signature is its tool's list price, and a tool outside the set is never called");
  ok(capped.requests.length > 0 && capped.requests.every((r) => r.marked), `every request the script sent carried a valid marker, the paid ones included (${capped.requests.length})`);
  ok(!/0x[0-9a-fA-F]{8,}/.test(capped.out) && !capped.out.includes(TX), "the log names no address and no transaction hash");
  ok(!/\$\d/.test(capped.out) && /\$\[withheld\]/.test(capped.out), "under PUBLIC_LOG=1 the log withholds every dollar figure");
  ok(/by class: \{"2xx":\d+\}/.test(capped.out) && /settled: \d+ of \d+/.test(capped.out) && /latency: p50 \d+ ms, p95 \d+ ms/.test(capped.out), "the log carries counts per class, the settled count and p50/p95 latency");
  ok(capped.summary && capped.summary.stopReason === "money cap" && capped.summary.settled === capped.signed.length && !("spentUsd" in capped.summary) && !("signedUsd" in capped.summary), "the summary file is written, without its money figures under PUBLIC_LOG=1");
  const byHand = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_PER_SECOND: "5" });
  ok(byHand.code === 0 && /stop reason: completed/.test(byHand.out) && byHand.signed.length === 4 && byHand.summary?.spentUsd === byHand.total / 1e6, `control: by hand a run under its cap makes every call and reports its spend (exit ${byHand.code})`);
  const sick = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1" }, { gateway: { status: "ok", toolFailures: { status: "failing" } } });
  ok(sick.code === 1 && sick.signed.length === 0 && /stop reason: health before start: gateway-status: toolFailures.status reads failing/.test(sick.out), "an unhealthy production makes no paid call");
  const noSecret = await stubRun({ LOAD_COUNT: "4", POW_SECRET: "" });
  ok(noSecret.code === 2 && noSecret.signed.length === 0, "without POW_SECRET nothing is paid");
  const tooMuch = await stubRun({ LOAD_MAX_USD: "31" });
  ok(tooMuch.code === 2 && tooMuch.signed.length === 0 && tooMuch.requests.length === 0, "max_usd above 30 is refused before any request");
}

// --- the workflow ---
{
  const wf = load(readFileSync(new URL("../.github/workflows/load-run.yml", import.meta.url), "utf8"));
  const on = wf.on || wf[true];
  ok(Object.keys(on).length === 1 && on.workflow_dispatch, "dispatch only: no schedule and no push");
  const inputs = on.workflow_dispatch.inputs;
  ok(inputs.count.default === "10000" && inputs.max_usd.default === "25" && inputs.per_second.default === "2", "inputs default to 10000 calls, a $25 cap and 2 a second");
  ok(wf.concurrency?.group === "load-run" && wf.concurrency["cancel-in-progress"] === false, "a concurrency group of its own");
  const job = wf.jobs.load;
  ok(job["timeout-minutes"] === 120 && job.env.PUBLIC_LOG === "1", "a 120-minute timeout, and PUBLIC_LOG=1");
  const first = job.steps[0];
  ok(/refs\/heads\/main/.test(first.run) && /exit 1/.test(first.run) && first.env.REF === "${{ github.ref }}", "the first step refuses a run off main");
  const run = job.steps.find((s) => /scripts\/load-run\.js/.test(s.run || ""));
  ok(run.env.BURNER_KEY === "${{ secrets.BURNER_KEY }}" && run.env.POW_SECRET === "${{ secrets.POW_SECRET }}" && !Object.values(run.env).some((v) => /secrets\.(?!BURNER_KEY|POW_SECRET)/.test(String(v))), "the run holds BURNER_KEY and POW_SECRET and no other secret");
  ok(!/\$\{\{\s*inputs\./.test(run.run), "inputs reach the script through env, never the shell text");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
