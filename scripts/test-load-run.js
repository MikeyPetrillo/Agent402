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
import { oursMs } from "./lib/ours-clock.js";
import { leakedForms } from "./lib/secret-leak.js";

const SECRET = randomBytes(16).toString("hex");
process.env.POW_SECRET = SECRET;
const { verifyHeartbeatToken } = await import("../src/pow.js");
const {
  parseLoadInputs, selectLoadTools, loadExclusion, healthVerdict, statusWords, markInternal, heartbeatToken,
  runLoad, statusClass, exitCodeOf, HARD_MAX_USD, LOAD_DEFAULTS,
  BASE, SOLANA, NETWORK_CHOICES, publishedPayTos, samePayTo, guardPayTo, buildPayClient, makeCallOnce, transportCause, solanaRpcConfig,
  acceptsOfHeader, offersNetwork, solanaLoadSet, startOffsetMs, DEFAULT_RAMP_SECONDS, RAMP_START_FRACTION,
  sharedBlockhash, withSharedBlockhash, payerMismatch, BLOCKHASH_REUSE_MS,
} = await import("./load-run.js");
const { x402Client } = await import("@x402/core/client");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { examplesFromSpec } = await import("./refresh-bazaar.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- inputs ---
{
  const d = parseLoadInputs({});
  ok(d.count === 10_000 && d.maxUsd === 25 && d.perSecond === 2 && d.maxMicros === 25_000_000, "defaults: 10000 calls, $25 cap, 2 a second");
  ok(LOAD_DEFAULTS.maxUsd === 25 && HARD_MAX_USD === 40, "the hard cap is 40");
  ok(!parseLoadInputs({ LOAD_MAX_USD: "30" }).error, "control: max_usd 30 is accepted");
  ok(/hard cap/.test(parseLoadInputs({ LOAD_MAX_USD: "40.01" }).error || ""), "max_usd above 40 is refused");
  ok(parseLoadInputs({ LOAD_MAX_USD: "abc" }).error && parseLoadInputs({ LOAD_MAX_USD: "0" }).error && parseLoadInputs({ LOAD_MAX_USD: "-1" }).error, "a max_usd that is not a positive number is refused");
  ok(parseLoadInputs({ LOAD_COUNT: "0" }).error && parseLoadInputs({ LOAD_COUNT: "30001", LOAD_PER_SECOND: "20" }).error && parseLoadInputs({ LOAD_COUNT: "1.5" }).error, "a count outside 1..30000 or not whole is refused");
  ok(/fit 100 minutes/.test(parseLoadInputs({ LOAD_COUNT: "12002", LOAD_PER_SECOND: "2", LOAD_RAMP_SECONDS: "0" }).error || "") && !parseLoadInputs({ LOAD_COUNT: "12001", LOAD_PER_SECOND: "2", LOAD_RAMP_SECONDS: "0" }).error && !parseLoadInputs({ LOAD_COUNT: "24000", LOAD_PER_SECOND: "20" }).error, "a run planned past 100 minutes is refused; a 20-minute step at 20 a second is not");
  // The ramp: default 60 s, 0 to 600 whole seconds, and its slower start counts toward the 100 minutes.
  ok(d.rampSeconds === 60 && DEFAULT_RAMP_SECONDS === 60 && parseLoadInputs({ LOAD_RAMP_SECONDS: "0" }).rampSeconds === 0 && parseLoadInputs({ LOAD_RAMP_SECONDS: "600" }).rampSeconds === 600, "ramp_seconds defaults to 60 and takes 0 (no ramp) to 600");
  ok(["-1", "601", "1.5", "abc"].every((v) => /ramp_seconds must be a whole number from 0 to 600/.test(parseLoadInputs({ LOAD_RAMP_SECONDS: v }).error || "")), "a ramp_seconds outside 0..600 or not whole is refused");
  ok(/with the ramp\) must fit 100 minutes/.test(parseLoadInputs({ LOAD_COUNT: "12001", LOAD_PER_SECOND: "2" }).error || "") && !parseLoadInputs({ LOAD_COUNT: "11955", LOAD_PER_SECOND: "2" }).error, "the ramp's slower start counts toward the 100 minutes (12001 at 2/s fits only without it)");
  ok(parseLoadInputs({ LOAD_PER_SECOND: "21" }).error && parseLoadInputs({ LOAD_PER_SECOND: "0" }).error && !parseLoadInputs({ LOAD_PER_SECOND: "20" }).error, "per_second is held above 0 and at most 20");
  ok(/base only/.test(parseLoadInputs({ LOAD_PER_SECOND: "6", LOAD_NETWORK: "solana" }).error || "") && /base only/.test(parseLoadInputs({ LOAD_PER_SECOND: "6", LOAD_NETWORK: "both" }).error || "") && !parseLoadInputs({ LOAD_PER_SECOND: "5", LOAD_NETWORK: "solana" }).error, "above 5 a second is Base only");
  ok(parseLoadInputs({}).maxP95Ms === 3000 && parseLoadInputs({ LOAD_MAX_P95_MS: "499" }).error && parseLoadInputs({ LOAD_MAX_P95_MS: "1.5" }).error && parseLoadInputs({ LOAD_MAX_P95_MS: "2000" }).maxP95Ms === 2000, "max_p95_ms defaults to 3000 and is held to 500..60000");
  // The network input.
  ok(d.network === "base" && JSON.stringify(d.networks) === JSON.stringify([BASE]) && parseLoadInputs({ LOAD_NETWORK: "" }).network === "base", "control: no network input pays on Base only");
  ok(JSON.stringify(parseLoadInputs({ LOAD_NETWORK: "solana" }).networks) === JSON.stringify([SOLANA]) && JSON.stringify(parseLoadInputs({ LOAD_NETWORK: " Both " }).networks) === JSON.stringify([BASE, SOLANA]), "network solana pays on Solana only, both on Base then Solana");
  ok(["ethereum", "constructor", "toString", "base,solana"].every((n) => /network must be one of base, solana, both/.test(parseLoadInputs({ LOAD_NETWORK: n }).error || "")), "any other network value is refused");
  ok(SOLANA === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" && Object.isFrozen(NETWORK_CHOICES.both), "Solana is mainnet");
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
  ok(sick.stopReason === "gateway-status: toolFailures.status reads failing" && sick.started === 400 && reads === 4 && exitCodeOf(sick.stopReason) === 1, `health is read before the start and every 200 calls, and a bad read that stays bad on its re-read stops the run (started ${sick.started}, reads ${reads})`);
  {
    let k = 0;
    const slowing = async () => ({ status: 200, settled: true, signedMicros: 1000, latencyMs: ++k > 300 ? 4000 : 800 });
    const slow = await runLoad({ tools, count: 2000, maxMicros: 1_000_000_000, perSecond: 20, concurrency: 1, maxP95Ms: 3000, callOnce: slowing, readHealth: async () => null, ...fast });
    ok(/^p95 latency 4000 ms over 3000 ms/.test(slow.stopReason) && slow.completed > 300 && slow.completed <= 320 && exitCodeOf(slow.stopReason) === 1, `a rolling p95 over max_p95_ms stops the run near where calls slowed (${slow.stopReason}, completed ${slow.completed})`);
    const steady = await runLoad({ tools, count: 2000, maxMicros: 1_000_000_000, perSecond: 20, concurrency: 1, maxP95Ms: 3000, callOnce: async () => ({ status: 200, settled: true, signedMicros: 1000, latencyMs: 2900 }), readHealth: async () => null, ...fast });
    ok(steady.stopReason === "completed" && steady.completed === 2000, "control: a p95 under max_p95_ms runs to its count");
  }
  let reads2 = 0;
  const blip = async () => (++reads2 === 3 ? "gateway-status: xSearchAuthors.status reads unknown" : null);
  const once = await runLoad({ tools, count: 600, maxMicros: 1_000_000_000, perSecond: 2, callOnce: paid(), readHealth: blip, ...fast });
  ok(once.stopReason === "completed" && once.started === 600 && reads2 === 4, `one unhealthy read that reads healthy again does not stop the run (${once.stopReason}, reads ${reads2})`);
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
  // The ramp: the rate starts at a quarter of per_second and rises in a line to it.
  ok(RAMP_START_FRACTION === 0.25 && startOffsetMs(0, { perSecond: 4, rampSeconds: 60 }) === 0 && startOffsetMs(1, { perSecond: 4, rampSeconds: 60 }) > 900 && startOffsetMs(1, { perSecond: 4, rampSeconds: 60 }) < 1000, `the first gap is about 1 / (a quarter of per_second) (${startOffsetMs(1, { perSecond: 4, rampSeconds: 60 })} ms)`);
  const inRamp = 60 * (1 + 4) / 2; // 150 calls by the end of a 60 s ramp from 1/s to 4/s
  ok(Math.abs(startOffsetMs(inRamp, { perSecond: 4, rampSeconds: 60 }) - 60_000) < 1e-6 && Math.abs(startOffsetMs(inRamp + 4, { perSecond: 4, rampSeconds: 60 }) - 61_000) < 1e-6, "the ramp reaches per_second at its end and holds it after");
  const gaps = [];
  for (let i = 1; i < inRamp; i++) gaps.push(startOffsetMs(i, { perSecond: 4, rampSeconds: 60 }) - startOffsetMs(i - 1, { perSecond: 4, rampSeconds: 60 }));
  ok(gaps.every((g, k) => k === 0 || g <= gaps[k - 1] + 1e-9) && gaps[gaps.length - 1] > 250 && gaps[gaps.length - 1] < 260, `gaps shrink through the ramp toward 1 / per_second (last ${gaps[gaps.length - 1].toFixed(1)} ms)`);
  ok(startOffsetMs(7, { perSecond: 2, rampSeconds: 0 }) === 3500, "control: no ramp is i / per_second");
  clock = 0;
  const rampStarts = [];
  await runLoad({ tools, count: 160, maxMicros: 1_000_000_000, perSecond: 4, rampSeconds: 60, concurrency: 64, callOnce: async (t, c) => { rampStarts.push(clock); return { status: 200, settled: true, signedMicros: c, latencyMs: 1 }; }, readHealth: async () => null, now: () => clock, sleep: async (ms) => { clock += ms; } });
  const firstTen = rampStarts.filter((t) => t < 10_000).length, lastTen = rampStarts.filter((t) => t >= 50_000 && t < 60_000).length;
  ok(rampStarts.length === 160 && firstTen >= 10 && firstTen <= 16 && lastTen >= 36 && lastTen <= 40, `runLoad follows the ramp: ${firstTen} starts in the first 10 s, ${lastTen} in the last 10 s of it`);
  {
    const c = transportCause(Object.assign(new TypeError("fetch failed"), { cause: new Error("429 Too Many Requests from https://rpc.example/abc?key=SECRET for 0x" + "ab".repeat(20) + " and 4Nd1mZQ6bEZ4CY2vXk6xRuGnWQWjVt6YDcX9Mc5H8sTp") }));
    ok(c.startsWith("TypeError: fetch failed <- Error: 429 Too Many Requests") && !/rpc\.example|SECRET|abab|4Nd1m/.test(c) && c.length <= 200, `a transport cause keeps the error and its status and drops URLs, keys and addresses (${c})`);
    const bare = ["connect ECONNREFUSED solana-mainnet.rpc-host.example/v2/AbCdEf0123456789xyzQWERTY", "getaddrinfo ENOTFOUND mainnet.rpc-host.example:8899/?api-key=k3y-v4lue-SECRET", "429 from rpc-host.example/k/Zz9_SECRETxSECRETxSECRETx", "request to wss://ws.rpc-host.example/SECRET failed", "bad key=SECRETVALUE sent"];
    const leaked = bare.map((m) => transportCause(Object.assign(new TypeError("fetch failed"), { cause: new Error(m) }))).filter((c) => /rpc-host|SECRET|k3y|AbCdEf/.test(c));
    ok(leaked.length === 0, `a bare host and path, a key parameter and a long token are dropped (${JSON.stringify(leaked)})`);
    // The class: a key after any credential label, in any address written
    // with no scheme (an IP and port with a path, a user and password before a
    // host), at any length, in the message or its cause, never reaches the log.
    {
      const keys = ["k3Yq9PzR2mVb7XcW1t", "Zq81xw", "a-b_c.d~e9", "S3cr3tS3cr3tS3cr3tS3cr3tS3cr3t"];
      const shapes = [
        (k) => `request to 203.0.113.9:8545/${k} failed, reason: connect ECONNREFUSED`,
        (k) => `request to 203.0.113.9/${k} failed`,
        (k) => `request to [2001:db8::1]:8545/${k} failed`,
        (k) => `connect ECONNREFUSED localhost:8545/${k}`,
        (k) => `getaddrinfo ENOTFOUND u:${k}@rpc.example-rpc.io`,
        (k) => `getaddrinfo ENOTFOUND ${k}@rpc.example-rpc.io`,
        (k) => `fetch rpc.example-rpc.io?apikey=${k} failed`,
        (k) => `Invalid API key: ${k}`,
        (k) => `invalid api-key=${k}`,
        (k) => `Authorization: Bearer ${k}`,
        (k) => `authorization:${k}`,
        (k) => `Bearer ${k} rejected`,
        (k) => `x-api-key: ${k}`,
        (k) => `token: ${k}`,
        (k) => `secret=${k}`,
        (k) => `password: ${k}`,
        (k) => `Credentials: ${k}`,
      ];
      const leaks = [];
      for (const k of keys) for (const shape of shapes) for (const wrap of [(m) => new Error(m), (m) => Object.assign(new TypeError("fetch failed"), { cause: new Error(m) })]) {
        const out = transportCause(wrap(shape(k)));
        if (out.includes(k)) leaks.push(out);
      }
      ok(leaks.length === 0, `no credential shape reaches the cause (${keys.length * shapes.length * 2} cases; ${JSON.stringify(leaks.slice(0, 3))})`);
      const ctl = ["connect ECONNREFUSED 127.0.0.1:8899", "other side closed (UND_ERR_SOCKET) after 3 tries", "Status: 429 Too Many Requests", "unexpected token in JSON at position 5", "socket hang up", "The operation was aborted due to timeout"];
      const changed = ctl.filter((m) => !transportCause(new Error(m)).endsWith(m));
      ok(changed.length === 0, `controls: plain causes read whole (${JSON.stringify(changed)})`);
    }
    const kept = transportCause(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8899"), { name: "Error" }) }));
    const kept2 = transportCause(new Error("other side closed (UND_ERR_SOCKET) after 3 tries"));
    ok(kept.includes("ECONNREFUSED") && kept2.includes("other side closed (UND_ERR_SOCKET) after 3 tries"), `controls: an error code and plain words stay readable (${kept} | ${kept2})`);
    const t0 = oursMs();
    transportCause(new Error("a".repeat(1_000_000) + ".b".repeat(100_000)));
    ok(oursMs() - t0 < 500, "a huge message is read in bounded time");
    ok(solanaRpcConfig("https://rpc.example/k")?.rpcUrl === "https://rpc.example/k" && solanaRpcConfig("") === undefined && solanaRpcConfig("http://rpc.example") === undefined && solanaRpcConfig("not a url") === undefined, "the Solana scheme reads SOLANA_RPC_URL only when it is an https address");
    const thrower = makeCallOnce({ x402Client: class { register() { return this; } }, wrapFetchWithPayment: () => async () => { throw new TypeError("fetch failed"); }, fetchImpl: fetch, examples: {}, target: "http://127.0.0.1:1", registerByNetwork: { [BASE]: () => {} }, payToByNetwork: { [BASE]: "0x" + "1".repeat(40) } });
    const r = await thrower({ slug: "x", route: "/api/x", method: "GET", priceMicros: 1000 }, 1000, BASE);
    ok(r.status === null && typeof r.cause === "string" && r.cause.length > 0, `a call that throws carries its cause (${r.cause})`);
    const tally = await runLoad({ tools, count: 3, maxMicros: 1_000_000, perSecond: 2, concurrency: 1, callOnce: async () => ({ status: null, settled: false, signedMicros: 0, latencyMs: null, cause: "TypeError: fetch failed" }), readHealth: async () => null, ...fast });
    ok(tally.transportCauses["TypeError: fetch failed"] === 3, "transport causes are counted in the summary");
  }
  ok(statusClass(null) === "transport" && statusClass(402) === "402" && statusClass(429) === "429" && statusClass(503) === "5xx" && statusClass(200) === "2xx", "status classes");
}

// --- networks in the run loop ---
{
  // both: calls alternate Base then Solana, each from its own network's set.
  const seen = [];
  const solOnly = [{ slug: "s", method: "POST", path: "/api/s", priceMicros: 1000 }];
  const both = await runLoad({ tools, networks: [BASE, SOLANA], toolsByNetwork: { [BASE]: tools, [SOLANA]: solOnly }, count: 6, maxMicros: 1_000_000, perSecond: 2, concurrency: 1,
    callOnce: async (tool, cap, network) => { seen.push([network, tool.slug]); return { status: 200, settled: true, signedMicros: cap, latencyMs: 1 }; }, readHealth: async () => null, ...fast });
  ok(JSON.stringify(seen.map(([n]) => n)) === JSON.stringify([BASE, SOLANA, BASE, SOLANA, BASE, SOLANA]), "both: the calls alternate, Base first");
  ok(seen.filter(([n]) => n === SOLANA).every(([, slug]) => slug === "s") && seen.filter(([n]) => n === BASE).every(([, slug]) => slug !== "s"), "each call picks from its own network's set");
  ok(both.byNetwork.base.calls === 3 && both.byNetwork.solana.calls === 3 && both.byNetwork.solana.settled === 3 && both.byNetwork.base.settled === 3, "per-network counts of calls and settled");
  // The money cap is one total: each network alone stays under it, together they do not.
  const one = [{ slug: "a", method: "POST", path: "/api/a", priceMicros: 1000 }];
  const capped = await runLoad({ tools: one, networks: [BASE, SOLANA], toolsByNetwork: { [BASE]: one, [SOLANA]: one }, count: 20, maxMicros: 10_000, perSecond: 2, callOnce: paid(), readHealth: async () => null, ...fast });
  ok(capped.stopReason === "money cap" && capped.signedMicros === 10_000 && capped.started === 10 && capped.byNetwork.base.calls === 5 && capped.byNetwork.solana.calls === 5, `both: max_usd caps the two networks together (started ${capped.started}, signed ${capped.signedMicros})`);
  const baseOnly = await runLoad({ tools: one, count: 10, maxMicros: 10_000, perSecond: 2, callOnce: paid(), readHealth: async () => null, ...fast });
  ok(baseOnly.stopReason === "completed" && baseOnly.started === 10 && Object.keys(baseOnly.byNetwork).join() === "base", "control: base mode makes every call under the same cap, all on Base");
  // Slow calls in flight: the reservation covers both networks.
  const slow = async (tool, cap) => { await new Promise((r) => setTimeout(r, 2)); return { status: 200, settled: true, signedMicros: cap, latencyMs: 2 }; };
  const inflight = await runLoad({ tools, networks: [BASE, SOLANA], toolsByNetwork: { [BASE]: tools, [SOLANA]: tools }, count: 10_000, maxMicros: 25_500, perSecond: 5, concurrency: 8, callOnce: slow, readHealth: async () => null, ...fast });
  ok(inflight.stopReason === "money cap" && inflight.peakCommittedMicros <= 25_500 && inflight.signedMicros <= 25_500, `both: in-flight reservations hold the one cap (peak ${inflight.peakCommittedMicros})`);
  let k = 0;
  const mixed = await runLoad({ tools, networks: [SOLANA], toolsByNetwork: { [SOLANA]: tools }, count: 3, maxMicros: 1_000_000, perSecond: 2, concurrency: 1,
    callOnce: async () => [{ status: 200, settled: true, signedMicros: 1000 }, { status: 402, settled: false, signedMicros: 0 }, { status: 502, settled: false, signedMicros: 0 }][k++], readHealth: async () => null, ...fast });
  ok(JSON.stringify(mixed.byNetwork) === JSON.stringify({ solana: { calls: 3, settled: 1, refused: 1, failed: 1 } }), `a 402 is counted refused and any other non-200 failed (${JSON.stringify(mixed.byNetwork)})`);
  const noSol = await runLoad({ tools, networks: [BASE, SOLANA], toolsByNetwork: { [BASE]: tools, [SOLANA]: [] }, count: 4, maxMicros: 1_000_000, perSecond: 2, callOnce: paid(), readHealth: async () => null, ...fast });
  ok(noSol.started === 0 && noSol.stopReason === "empty tool set on solana", "both with no Solana tool makes no call");
}

// --- the Solana load set ---
{
  const sol = (extra = {}) => ({ scheme: "exact", network: SOLANA, amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "So1Pay", ...extra });
  const base = { scheme: "exact", network: BASE, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD" };
  ok(offersNetwork([base, sol()], SOLANA) && !offersNetwork([base], SOLANA) && !offersNetwork([sol({ asset: "NotUsdc111111111111111111111111111" })], SOLANA) && !offersNetwork([sol({ scheme: "upto" })], SOLANA) && !offersNetwork(null, SOLANA), "a Solana accept is exact USDC on Solana mainnet");
  const hdr = (accepts) => Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64");
  ok(acceptsOfHeader(hdr([sol()])).length === 1 && acceptsOfHeader("%%%") === null && acceptsOfHeader(undefined) === null, "the accepts are read from the PAYMENT-REQUIRED header");
  const set = [{ slug: "both" }, { slug: "base-only" }, { slug: "unreadable" }, { slug: "throws" }];
  const by = { both: [base, sol()], "base-only": [base], unreadable: null };
  const out = await solanaLoadSet(set, async (t) => { if (t.slug === "throws") throw new Error("x"); return by[t.slug]; });
  ok(JSON.stringify(out.tools.map((t) => t.slug)) === JSON.stringify(["both"]) && JSON.stringify(out.skipped) === JSON.stringify(["base-only", "unreadable", "throws"]), "a tool with no Solana accept, or an unreadable 402, is skipped and counted");
}

// --- the published payTo and the paying client ---
const SOL_PAYTO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const BASE_PAYTO = "0x000000000000000000000000000000000000dEaD";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
{
  const m = { payment: { x402: { payTo: BASE_PAYTO, payToByNetwork: { evm: BASE_PAYTO, solana: SOL_PAYTO } } } };
  const p = publishedPayTos(m);
  ok(p[BASE] === BASE_PAYTO && p[SOLANA] === SOL_PAYTO, "the published payTo per network is read from /.well-known/x402");
  ok(publishedPayTos({ payment: { x402: { payTo: "nope", payToByNetwork: { solana: "0OIl" } } } })[SOLANA] === null && publishedPayTos(null)[BASE] === null, "an unreadable published address is none");
  ok(samePayTo(BASE, BASE_PAYTO.toLowerCase(), BASE_PAYTO) && !samePayTo(SOLANA, SOL_PAYTO.toLowerCase(), SOL_PAYTO) && samePayTo(SOLANA, SOL_PAYTO, SOL_PAYTO), "EVM addresses compare without case; a Solana address is never case-folded");
}
const fakeSvm = (record) => ({ scheme: "exact", createPaymentPayload: async (v, req) => { record.push(req); return { x402Version: v, payload: { transaction: `signed-${req.payTo}-${req.amount}` } }; } });
const solAccept = (extra = {}) => ({ scheme: "exact", network: SOLANA, amount: "1000", asset: USDC_SOL, payTo: SOL_PAYTO, maxTimeoutSeconds: 60, extra: {}, ...extra });
const baseAccept = (extra = {}) => ({ scheme: "exact", network: BASE, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: BASE_PAYTO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...extra });
const pr = (accepts) => ({ x402Version: 2, resource: { url: "http://127.0.0.1/api/x", description: "", mimeType: "application/json" }, accepts });
async function signWith(accepts, { capMicros = 1000, payTo = SOL_PAYTO } = {}) {
  const record = [];
  let signed = null;
  const client = buildPayClient({ x402Client, network: SOLANA, capMicros, payTo, register: (c) => c.register(SOLANA, fakeSvm(record)), onSigned: (m) => { signed = m; } });
  try { const payload = await client.createPaymentPayload(pr(accepts)); return { payload, record, signed }; }
  catch (e) { return { error: String(e?.message || e), record, signed }; }
}
{
  const good = await signWith([solAccept()]);
  ok(good.payload && good.record.length === 1 && good.record[0].payTo === SOL_PAYTO && good.signed === 1000, `control: a Solana accept at the list price to the published address is signed (${good.error || "signed"})`);
  const wrongPayTo = await signWith([solAccept({ payTo: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" })]);
  ok(wrongPayTo.error && wrongPayTo.record.length === 0, `a Solana accept to another address is refused before signing (${wrongPayTo.error})`);
  const folded = await signWith([solAccept({ payTo: SOL_PAYTO.toLowerCase() })]);
  ok(folded.error && folded.record.length === 0, "a case-folded Solana address is another address and is refused");
  const pick = await signWith([solAccept({ payTo: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }), solAccept()]);
  ok(pick.payload && pick.record.length === 1 && pick.record[0].payTo === SOL_PAYTO, "of two Solana accepts, only the one to the published address is signed");
  const dear = await signWith([solAccept({ amount: "1001" })]);
  ok(dear.error && dear.record.length === 0, "a Solana accept above the list price is refused before signing");
  const baseOnly = await signWith([baseAccept()]);
  ok(baseOnly.error && baseOnly.record.length === 0, "a Solana client never pays a Base accept");
  let threw = false;
  try { guardPayTo(new x402Client(), { network: SOLANA, payTo: null }); } catch { threw = true; }
  ok(threw, "no payTo pin without a published address");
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
const MANIFEST = { payment: { x402: { payTo: BASE_PAYTO, payToByNetwork: { evm: BASE_PAYTO, solana: SOL_PAYTO } } } };
async function stubServer({ gateway = { status: "ok", toolFailures: { status: "ok" } }, manifest = MANIFEST, solPayTo = SOL_PAYTO } = {}) {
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
    if (req.url === "/.well-known/x402") return manifest ? json(200, manifest) : json(404, {});
    const slug = req.url.split("?")[0].replace("/api/", "");
    const r = endpoints.find((e) => e.slug === slug);
    if (!r) return json(404, {});
    const sig = req.headers["payment-signature"];
    if (sig) {
      const p = JSON.parse(Buffer.from(sig, "base64").toString());
      const network = p.accepted?.network;
      signed.push([slug, network === SOLANA ? Number(p.accepted.amount) : Number(p.payload.authorization?.value), network, p.accepted?.payTo]);
      return json(200, { ok: true }, { "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: TX, network })).toString("base64") });
    }
    const price = Number(String(r.price).slice(1)) * 1e6;
    const pr = { x402Version: 2, error: "payment required", resource: { url: `http://127.0.0.1${req.url}`, description: "", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(price), asset: USDC_BASE, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    // Only hash offers a Solana accept; echo-get is Base only.
    if (slug === "hash") pr.accepts.push({ scheme: "exact", network: SOLANA, amount: String(price), asset: USDC_SOL, payTo: solPayTo, maxTimeoutSeconds: 60, extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } });
    res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") }).end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, requests, signed, endpoints, spec, target: `http://127.0.0.1:${srv.address().port}` };
}
async function stubRun(env, opts = {}) {
  const { srv, requests, signed, target } = await stubServer(opts);
  const dir = mkdtempSync(join(tmpdir(), "load-run-"));
  const summaryFile = join(dir, "summary.json");
  const key = `0x${randomBytes(32).toString("hex")}`;
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL("./load-run.js", import.meta.url))], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: target, BURNER_KEY: key, POW_SECRET: SECRET, LOAD_SUMMARY_FILE: summaryFile, ...env },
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
  ok(/5\/s \(ramp 60 s from 1\.25\/s\)/.test(capped.out) && capped.summary?.inputs?.rampSeconds === 60, "the first line and the summary name the ramp");
  const byHand = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_PER_SECOND: "5" });
  const badRamp = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_RAMP_SECONDS: "601" });
  ok(badRamp.code === 2 && badRamp.signed.length === 0 && badRamp.requests.length === 0, "a ramp_seconds over 600 is refused before any request");
  ok(byHand.code === 0 && /stop reason: completed/.test(byHand.out) && byHand.signed.length === 4 && byHand.summary?.spentUsd === byHand.total / 1e6, `control: by hand a run under its cap makes every call and reports its spend (exit ${byHand.code})`);
  const sick = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1" }, { gateway: { status: "ok", toolFailures: { status: "failing" } } });
  ok(sick.code === 1 && sick.signed.length === 0 && /stop reason: health before start: gateway-status: toolFailures.status reads failing/.test(sick.out), "an unhealthy production makes no paid call");
  const noSecret = await stubRun({ LOAD_COUNT: "4", POW_SECRET: "" });
  ok(noSecret.code === 2 && noSecret.signed.length === 0, "without POW_SECRET nothing is paid");
  const tooMuch = await stubRun({ LOAD_MAX_USD: "41" });
  ok(tooMuch.code === 2 && tooMuch.signed.length === 0 && tooMuch.requests.length === 0, "max_usd above 40 is refused before any request");
  // Base mode: every signature is on Base to the published Base address, though hash also offers Solana.
  ok(capped.signed.every(([, , n, to]) => n === BASE && to === BASE_PAYTO) && /network base: calls \d+, settled \d+, refused 0, failed 0/.test(capped.out) && !/network solana/.test(capped.out), "control: base mode pays only on Base and logs Base counts only");
  const noManifest = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1" }, { manifest: null });
  ok(noManifest.code === 2 && noManifest.signed.length === 0 && /receiving address for base could not be read/.test(noManifest.out), "without the published receiving address nothing is paid");
  const otherBase = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1" }, { manifest: { payment: { x402: { payTo: "0x1111111111111111111111111111111111111111" } } } });
  ok(otherBase.signed.length === 0 && /network base: calls 4, settled 0, refused 0, failed 4/.test(otherBase.out), `a Base accept to an address other than the published one is never signed (${otherBase.signed.length})`);
  const noSolKey = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_NETWORK: "solana" });
  ok(noSolKey.code === 2 && noSolKey.signed.length === 0 && /no SOLANA_BURNER_KEY/.test(noSolKey.out), "solana without SOLANA_BURNER_KEY pays nothing");
  const noSolPayTo = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_NETWORK: "both", SOLANA_BURNER_KEY: "x" }, { manifest: { payment: { x402: { payTo: BASE_PAYTO } } } });
  ok(noSolPayTo.code === 2 && noSolPayTo.signed.length === 0 && /receiving address for solana could not be read/.test(noSolPayTo.out), "both without a published Solana address pays nothing, on either network");
  const badSolKey = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_NETWORK: "solana", SOLANA_BURNER_KEY: "not-a-key", PUBLIC_LOG: "1" });
  ok(badSolKey.code === 2 && badSolKey.signed.length === 0 && /solana: 1 tools offer a Solana accept; skipped \(no Solana accept\) 1/.test(badSolKey.out) && !badSolKey.out.includes("not-a-key"), `solana reads each tool's 402, counts the skipped ones, and an unreadable key pays nothing and is not printed (exit ${badSolKey.code})`);
  ok(/network base, count/.test(capped.out) && /network solana, count/.test(badSolKey.out), "the first line names the network");
}

// --- the Solana share's own RPC reads: one mint read and one blockhash per
// BLOCKHASH_REUSE_MS for the whole run, never one per payment ---
{
  const BH1 = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", BH2 = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
  let clock = 1_000_000, reads = 0;
  const hashes = [BH1, BH2];
  const src = sharedBlockhash({ now: () => clock, sleep: async () => {}, fetchLatest: async () => { reads++; await new Promise((r) => setTimeout(r, 5)); return { blockhash: hashes[Math.min(reads - 1, 1)], lastValidBlockHeight: 300n + BigInt(reads) }; } });
  const many = await Promise.all(Array.from({ length: 50 }, () => src()));
  ok(reads === 1 && many.every((v) => v.blockhash === BH1 && v.lastValidBlockHeight === "301"), `50 calls at once share one blockhash read (${reads} reads)`);
  clock += BLOCKHASH_REUSE_MS - 1;
  ok((await src()).blockhash === BH1 && reads === 1, "inside the reuse window no read is made");
  clock += 1;
  ok((await src()).blockhash === BH2 && reads === 2, "past the window one fresh read is made");
  ok(BLOCKHASH_REUSE_MS <= 30_000, "a blockhash is reused for at most 30 s, well inside its life");
  let tries = 0;
  const flaky = sharedBlockhash({ sleep: async () => {}, fetchLatest: async () => { if (++tries < 3) throw new Error("HTTP 429"); return { blockhash: BH1, lastValidBlockHeight: 9 }; } });
  ok((await flaky()).blockhash === BH1 && tries === 3, "a refused read is retried with backoff");
  let deadTries = 0, threw = null;
  const dead = sharedBlockhash({ sleep: async () => {}, fetchLatest: async () => { deadTries++; throw new Error("HTTP 429"); } });
  try { await dead(); } catch (e) { threw = String(e.message); }
  ok(threw === "HTTP 429" && deadTries === 3, "a read refused every time throws after three tries (that call fails)");
  let junk = null;
  try { await sharedBlockhash({ sleep: async () => {}, attempts: 1, fetchLatest: async () => ({ blockhash: "", lastValidBlockHeight: 1 }) })(); } catch (e) { junk = e.message; }
  ok(junk === "unreadable blockhash", "an empty blockhash is never used");

  // Through the paying client: the scheme is handed the blockhash, the payment names the accept unchanged.
  const record = [];
  const client = buildPayClient({ x402Client, network: SOLANA, capMicros: 1000, payTo: SOL_PAYTO, register: (c) => c.register(SOLANA, withSharedBlockhash(fakeSvm(record), async () => ({ blockhash: BH1, lastValidBlockHeight: "301" }))) });
  const payload = await client.createPaymentPayload(pr([solAccept({ extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } })]));
  ok(record[0]?.extra?.recentBlockhash === BH1 && record[0]?.extra?.lastValidBlockHeight === "301" && record[0]?.extra?.feePayer, "the scheme signs against the shared blockhash, the accept's own extra kept");
  ok(payload.accepted && !("recentBlockhash" in (payload.accepted.extra || {})), "the payment names the accept as the server sent it");
  const rec2 = [];
  await withSharedBlockhash(fakeSvm(rec2), async () => { throw new Error("not read"); }).createPaymentPayload(2, solAccept({ extra: { recentBlockhash: BH2 } }));
  ok(rec2[0]?.extra?.recentBlockhash === BH2, "an accept that already carries a blockhash is passed through without a read");

  // The real scheme: with the shared blockhash it makes no RPC read of its own;
  // the control (no wrapper) reads getLatestBlockhash from the same RPC.
  const { ExactSvmScheme } = await import("@x402/svm/exact/client");
  const kit = await import("@solana/kit");
  const signer = await kit.generateKeyPairSigner();
  const methods = [];
  const rpcStub = createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const m = JSON.parse(b); methods.push(m.method);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { context: { slot: 1 }, value: { blockhash: BH2, lastValidBlockHeight: 500 } } }));
    });
  });
  await new Promise((r) => rpcStub.listen(0, "127.0.0.1", r));
  const rpcUrl = `http://127.0.0.1:${rpcStub.address().port}`;
  const real = () => {
    const s = new ExactSvmScheme(signer, { rpcUrl });
    s.mintCache.set(`${SOLANA}:${USDC_SOL}`, Promise.resolve({ decimals: 6, programAddress: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }));
    return s;
  };
  const accept = solAccept({ payTo: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } });
  const shared = withSharedBlockhash(real(), async () => ({ blockhash: BH1, lastValidBlockHeight: "301" }));
  const signedTx = [];
  for (let i = 0; i < 5; i++) signedTx.push((await shared.createPaymentPayload(2, accept)).payload.transaction);
  ok(methods.length === 0 && signedTx.length === 5 && new Set(signedTx).size === 5, `the real scheme signs five distinct payments with no RPC read of its own (${JSON.stringify(methods)})`);
  await real().createPaymentPayload(2, accept);
  ok(methods.includes("getLatestBlockhash"), `control: unwrapped, the real scheme reads a blockhash per payment (${JSON.stringify(methods)})`);
  rpcStub.close();

  // The payer pin.
  ok(payerMismatch("9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o", "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o") === null && payerMismatch("", "anything") === null, "control: the expected payer's key, or no pin, is accepted");
  ok(payerMismatch("9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o", "9emaayafbr32j5d3apeag3ndkarrbtaqn7la8c2wrm5o") && payerMismatch("9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o", signer.address), "any other key, a case-folded address included, is refused");
  // A pinned key (never funded) whose first byte, 4, also opens "count 4," in the
  // script's first line: the leak check below must not read that as the key.
  const { createPrivateKey, createPublicKey } = await import("node:crypto");
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => (4 + i * 37) & 255));
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const pub = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  const otherKey = JSON.stringify([...seed, ...pub]);
  const wrong = await stubRun({ LOAD_COUNT: "4", LOAD_MAX_USD: "1", LOAD_NETWORK: "solana", SOLANA_BURNER_KEY: otherKey, LOAD_SOLANA_PAYER: "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o" });
  // The leak check reads only forms the key itself writes (scripts/lib/secret-leak.js): a
  // single byte with a comma after it is also in "count 4," and failed one run in 256.
  const leaked = leakedForms(wrong.out, [...seed, ...pub]);
  ok(wrong.code === 2 && wrong.signed.length === 0 && /SOLANA_BURNER_KEY is not the key of LOAD_SOLANA_PAYER; nothing is paid/.test(wrong.out) && leaked.length === 0, `a Solana key for another wallet pays nothing and is not printed (exit ${wrong.code}, ${leaked.length} key forms in the log)`);
}

// --- the Solana paid call, end to end over HTTP, with a stand-in SVM signer ---
{
  const st = await stubServer();
  const examples = examplesFromSpec(st.spec);
  const hash = { slug: "hash", method: "POST", path: "/api/hash", priceMicros: 1000 };
  const echo = { slug: "echo-get", method: "GET", path: "/api/echo-get", priceMicros: 2000 };
  const record = [];
  const callOnce = makeCallOnce({ x402Client, wrapFetchWithPayment, fetchImpl: fetch, examples, target: st.target,
    registerByNetwork: { [SOLANA]: (c) => c.register(SOLANA, fakeSvm(record)) }, payToByNetwork: { [SOLANA]: SOL_PAYTO } });
  const r1 = await callOnce(hash, 1000, SOLANA);
  ok(r1.status === 200 && r1.settled === true && r1.signedMicros === 1000 && st.signed.length === 1 && st.signed[0][2] === SOLANA && st.signed[0][3] === SOL_PAYTO, `a Solana call pays the Solana accept to the published address (${JSON.stringify(r1)})`);
  const r2 = await callOnce(echo, 2000, SOLANA);
  ok(r2.status === null && st.signed.length === 1 && record.length === 1, "a tool whose 402 offers no Solana accept is never paid on Base by a Solana call");
  const r3 = await callOnce(hash, 1000, BASE);
  ok(r3.status === null && r3.signedMicros === 0 && st.signed.length === 1, "a network with no registered signer pays nothing");
  st.srv.close();
  const wrong = await stubServer({ solPayTo: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" });
  const rec2 = [];
  const call2 = makeCallOnce({ x402Client, wrapFetchWithPayment, fetchImpl: fetch, examples, target: wrong.target,
    registerByNetwork: { [SOLANA]: (c) => c.register(SOLANA, fakeSvm(rec2)) }, payToByNetwork: { [SOLANA]: SOL_PAYTO } });
  const r4 = await call2(hash, 1000, SOLANA);
  ok(r4.status === null && rec2.length === 0 && wrong.signed.length === 0, "a 402 whose Solana accept pays another address is never signed");
  wrong.srv.close();
}

// --- the workflow ---
{
  const wf = load(readFileSync(new URL("../.github/workflows/load-run.yml", import.meta.url), "utf8"));
  const on = wf.on || wf[true];
  ok(Object.keys(on).length === 1 && on.workflow_dispatch, "dispatch only: no schedule and no push");
  const inputs = on.workflow_dispatch.inputs;
  ok(inputs.count.default === "10000" && inputs.max_usd.default === "25" && inputs.per_second.default === "2", "inputs default to 10000 calls, a $25 cap and 2 a second");
  ok(inputs.ramp_seconds?.default === String(DEFAULT_RAMP_SECONDS) && /0 to 600/.test(inputs.ramp_seconds.description || ""), "a ramp_seconds input, default 60, described with its bounds");
  ok(wf.concurrency?.group === "load-run" && wf.concurrency["cancel-in-progress"] === false, "a concurrency group of its own");
  const job = wf.jobs.load;
  ok(job["timeout-minutes"] === 120 && job.env.PUBLIC_LOG === "1", "a 120-minute timeout, and PUBLIC_LOG=1");
  const first = job.steps[0];
  ok(/refs\/heads\/main/.test(first.run) && /exit 1/.test(first.run) && first.env.REF === "${{ github.ref }}", "the first step refuses a run off main");
  const run = job.steps.find((s) => /scripts\/load-run\.js/.test(s.run || ""));
  ok(run.env.SOLANA_RPC_URL === "${{ (inputs.network == 'solana' || inputs.network == 'both') && secrets.SOLANA_RPC_URL || '' }}" && /add-mask::\$SOLANA_RPC_URL/.test(run.run), "the Solana RPC address is held only for a Solana share, and masked");
  ok(run.env.BURNER_KEY === "${{ inputs.network != 'solana' && secrets.BURNER_KEY || '' }}" && run.env.SOLANA_BURNER_KEY === "${{ (inputs.network == 'solana' || inputs.network == 'both') && secrets.SOLANA_BURNER_KEY || '' }}" && run.env.POW_SECRET === "${{ secrets.POW_SECRET }}" && !Object.values(run.env).some((v) => /secrets\.(?!BURNER_KEY\b|SOLANA_BURNER_KEY\b|SOLANA_RPC_URL\b|POW_SECRET\b)/.test(String(v))), "the run holds BURNER_KEY only for a Base share, SOLANA_BURNER_KEY only for a Solana share, POW_SECRET, the Solana RPC address, and no other secret");
  ok(/add-mask::\$BURNER_KEY"/.test(run.run) && /add-mask::\$SOLANA_BURNER_KEY"/.test(run.run), "both keys are masked in the log");
  ok(run.env.LOAD_SOLANA_PAYER === "9EMAayAfBR32J5d3ApEAG3NdKArRBtAqN7LA8c2WRM5o", "the Solana share is pinned to the test wallet's address");
  const net = inputs.network;
  ok(net && net.type === "choice" && net.default === "base" && JSON.stringify(net.options) === JSON.stringify(["base", "solana", "both"]) && run.env.LOAD_NETWORK === "${{ inputs.network }}", "the network input: base, solana or both, default base, passed through env");
  const install = job.steps.find((s) => /npm ci/.test(s.run || ""));
  // The SVM client's pin: the paid canary's, which is the lockfile's version.
  const canaryPin = (readFileSync(new URL("../.github/workflows/paid-canary.yml", import.meta.url), "utf8").match(/@x402\/svm@(\d+\.\d+\.\d+)/) || [])[1];
  const lockPin = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")).packages?.["node_modules/@x402/svm"]?.version;
  ok(canaryPin && canaryPin === lockPin, `the paid canary pins the SVM client at the lockfile's version (${canaryPin}, lockfile ${lockPin})`);
  ok(install.env?.NETWORK === "${{ inputs.network }}" && /"\$NETWORK" = "solana" \] \|\| \[ "\$NETWORK" = "both"/.test(install.run) && install.run.includes(`@x402/svm@${canaryPin} "@solana/kit@$SOLKIT"`) && !/\$\{\{\s*inputs\./.test(install.run), `a Solana share installs the SVM client pinned as the paid canary pins it (${canaryPin})`);
  ok(!/\$\{\{\s*inputs\./.test(run.run), "inputs reach the script through env, never the shell text");
  ok(run.env.LOAD_RAMP_SECONDS === "${{ inputs.ramp_seconds }}", "ramp_seconds reaches the script as LOAD_RAMP_SECONDS, validated there like the other inputs");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
