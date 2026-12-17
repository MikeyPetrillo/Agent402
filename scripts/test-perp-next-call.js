// scripts/test-perp-next-call.js
// The raw perpetuals reads name perp-signal as their next call (src/next-call.js):
//   - on an answer given straight to its caller, as one added field, every
//     other field as it was; never on a step of another answer, a referral
//     copy or a call outside a route (the AWS gate);
//   - on the route's 402 JSON body, with the PAYMENT-REQUIRED header (the
//     listing) not naming it; another tool's 402 carries nothing (the control);
// and the example bot (examples/perp-signal-bot.js) pays one call a cycle and
// sends the cursor back. Offline: fixtures for the venue, a stub facilitator.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

const { DERIVATIVES_TOOLS } = await import("../src/tools/derivatives-kit.js");
const { NEXT_CALL_FROM, SIGNAL_FEED_TOOLS } = await import("../src/tools/signal-feed-kit.js");
const { CRYPTO_SCREENS_TOOLS } = await import("../src/tools/crypto-screens-kit.js");
const { namesNextCall } = await import("../src/next-call.js");
const { runAsRouteCall, runAsStep } = await import("../src/not-charged.js");
const { runAsReferral } = await import("../src/referral-run.js");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const signal = SIGNAL_FEED_TOOLS[0];
const NEXT = { slug: "perp-signal", route: "POST /api/perp-signal", price: signal.price };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- the venue, from fixtures
const NOW = Date.now();
const J = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const META = { universe: [{ szDecimals: 5, name: "BTC", maxLeverage: 40 }, { szDecimals: 4, name: "ETH", maxLeverage: 25 }] };
const CTXS = [
  { funding: "0.0000125", openInterest: "36000", prevDayPx: "76968", dayNtlVlm: "4679441788", premium: "0.0003", oraclePx: "77236", markPx: "77267", midPx: "77266" },
  { funding: "-0.00005", openInterest: "754447", prevDayPx: "2380", dayNtlVlm: "3396726206", premium: "-0.0002", oraclePx: "2428", markPx: "2429", midPx: "2429" },
];
let book = { bid: "3.0", ask: "1.0" };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url) !== "https://api.hyperliquid.xyz/info") return realFetch(url, init);
  const b = JSON.parse(init.body);
  switch (b.type) {
    case "metaAndAssetCtxs": return J([META, CTXS]);
    case "meta": return J(META);
    case "fundingHistory": return J(Array.from({ length: 30 }, (_, k) => ({ coin: b.coin, fundingRate: "0.0000125", premium: "0.0001", time: NOW - (30 - k) * 3_600_000 })).filter((f) => f.time >= b.startTime));
    case "candleSnapshot": return J(Array.from({ length: 24 }, (_, k) => ({ t: NOW - (24 - k) * 3_600_000, o: "77000", c: "77100", h: "77400", l: "76900", v: "10", n: 100 })));
    case "l2Book": return J({ coin: b.coin, time: NOW, levels: [[{ px: "77279", sz: book.bid, n: 10 }], [{ px: "77280", sz: book.ask, n: 4 }]] });
    case "predictedFundings": return J([["BTC", [["HlPerp", { fundingRate: "0.0000125", nextFundingTime: NOW + 600_000, fundingIntervalHours: 1 }]]]]);
    default: throw new Error(`unexpected read ${b.type}`);
  }
};

// ---- answers
const perps = NEXT_CALL_FROM.filter((s) => s !== "funding-screener");
ok(perps.length === 5 && NEXT_CALL_FROM.length === 6, "six raw reads name it");
for (const slug of perps) {
  const def = DERIVATIVES_TOOLS.find((t) => t.slug === slug);
  const input = def.discovery.input;
  const quiet = (a) => { const { fetchedAt: _t, next: _n, ...rest } = a; return rest; };
  const plain = await def.handler(input);
  const direct = await runAsRouteCall(() => def.handler(input));
  const step = await runAsRouteCall(() => runAsStep(() => def.handler(input)));
  const referral = await runAsReferral(() => runAsRouteCall(() => def.handler(input)));
  ok(same(direct.next, { ...NEXT, input: { coin: direct.next?.input?.coin } }) && ["BTC", "ETH"].includes(direct.next.input.coin), `${slug}: a direct answer names the next call with a coin from the answer (${JSON.stringify(direct.next)})`);
  ok(!("next" in plain) && !("next" in step) && !("next" in referral), `${slug}: no step, referral copy or call outside a route names it`);
  ok(same(quiet(direct), quiet(plain)) && Object.keys(direct).at(-1) === "next", `${slug}: every other field is as it was`);
  ok(!("next" in def.discovery.output.example) && def.discovery.output.optional?.next?.type === "object", `${slug}: an optional output field; the published example is unchanged`);
}
// A handler's marks decide where its tool may be served (the referral copies
// read __underBudget): naming a next call keeps every one.
ok(NEXT_CALL_FROM.every((slug) => [...DERIVATIVES_TOOLS, ...CRYPTO_SCREENS_TOOLS].find((t) => t.slug === slug).handler.__underBudget), "each raw read keeps its handler's budget mark");
{
  const real = CRYPTO_SCREENS_TOOLS.find((t) => t.slug === "funding-screener");
  ok(same(real.nextCall, NEXT), "funding-screener names it too");
  // Its coin goes along only when the venue perp-signal reads is in the answer.
  const signalRun = await runAsRouteCall(() => signal.handler({ coin: "BTC" }));
  ok(!("next" in signalRun), "control: perp-signal itself names no next call");
  const t = namesNextCall({ slug: "t", discovery: { output: {} }, handler: async () => ({ a: 1 }) }, signal, () => null);
  ok(same(await runAsRouteCall(() => t.handler()), { a: 1, next: NEXT }), "with no coin in the answer, the call is named without an input");
  const bytes = namesNextCall({ slug: "t", discovery: { output: {} }, handler: async () => [1] }, signal);
  ok(same(await runAsRouteCall(() => bytes.handler()), [1]), "an answer that is not a JSON object is left alone");
}

// ---- the example bot
{
  const dir = mkdtempSync(join(tmpdir(), "perp-bot-"));
  const seen = [];
  const KEY = `a402_${"x".repeat(40)}`;
  const host = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith("/api/pricing")) return send(200, { endpoints: [{ slug: signal.slug, method: "POST", path: "/api/perp-signal", price: signal.price, priceUsd: Number(signal.price.slice(1)), computePayable: false }] });
    if (req.url !== "/api/perp-signal") return send(404, { error: "no such route" });
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(402, { error: "Payment required" });
    const input = JSON.parse(raw);
    seen.push({ input, auth: req.headers.authorization });
    if (seen.length === 2) book = { bid: "1.0", ask: "3.0" };
    return send(200, await signal.handler(input));
  });
  let child = null;
  try {
    await new Promise((r) => host.listen(0, "127.0.0.1", r));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"), "dir");
    cpSync(join(ROOT, "examples", "perp-signal-bot.js"), join(dir, "bot.mjs"));
    let out = "", err = "";
    child = spawn(process.execPath, [join(dir, "bot.mjs"), "BTC"], { env: { PATH: process.env.PATH, AGENT402_URL: `http://127.0.0.1:${host.address().port}`, AGENT402_CREDITS_KEY: KEY, CYCLE_MS: "20" } });
    child.stdout.on("data", (c) => { out += c; }); child.stderr.on("data", (c) => { err += c; });
    await waitUntil(() => seen.length >= 4 && out.trim().split("\n").length >= 2, { deadlineMs: 20_000 }).catch(() => {});
    const lines = out.trim().split("\n");
    ok(seen.length >= 4 && seen.every((s) => s.auth === `Bearer ${KEY}`), `the bot pays one call a cycle (${seen.length} calls, ${new Set(seen.map((s) => s.auth)).size} credential${err ? `; ${err.slice(0, 200)}` : ""})`);
    ok(seen[0]?.input.cursor === undefined && seen.slice(1).every((s) => typeof s.input.cursor === "string"), "it sends the cursor back after the first answer");
    ok(lines.length === 2 && /"bookPressure":"bid-heavy"/.test(lines[0]) && /"bookPressure":"ask-heavy"/.test(lines[1]) && /"fundingRegime"/.test(lines[1]), `it acts when a state changed and keeps the states that did not (${lines.length} lines)`);
  } finally { child?.kill(); host.close(); rmSync(dir, { recursive: true, force: true }); }
}

// ---- the 402, from a paid-mode server
{
  const fac = createServer((req, res) => {
    req.resume();
    if (req.url === "/supported") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: ["bazaar"], signers: {} })); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  let srv = null;
  try {
    srv = await bootServer({ stores: "perp-next-call", timeoutMs: 90_000, env: { FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: `http://127.0.0.1:${fac.address().port}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", REDIS_URL: "" } });
    const quote = async (method, path) => {
      const r = await fetch(`${srv.url}${path}`, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      return { status: r.status, body: await r.json(), header: Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8") };
    };
    for (const slug of NEXT_CALL_FROM) {
      const route = (DERIVATIVES_TOOLS.find((t) => t.slug === slug) || CRYPTO_SCREENS_TOOLS.find((t) => t.slug === slug)).route.split(" ");
      const q = await quote(route[0], route[1]);
      ok(q.status === 402 && same(q.body.next, NEXT) && Array.isArray(q.body.accepts), `${slug}: its 402 names the next call beside the offer (${q.status}, ${JSON.stringify(q.body.next)})`);
      ok(q.header.includes("accepts") && !/"next":/.test(q.header), `${slug}: the listing in the PAYMENT-REQUIRED header does not carry it`);
    }
    const other = await quote("POST", "/api/perp-orderbook"), own = await quote("POST", "/api/perp-signal");
    ok(other.status === 402 && !("next" in other.body) && own.status === 402 && !("next" in own.body), "control: a tool off the list, and perp-signal itself, name none");
    const listed = JSON.parse(own.header), sample = listed.extensions.bazaar.info.output.example;
    ok(sample.signals?.crowding?.state === "none" && Number.isFinite(sample.signals.crowding.premiumBps), `perp-signal's 402 shows its sample answer, not a pointer (${JSON.stringify(sample).slice(0, 80)})`);
    ok(/eight named states/.test(listed.resource.description) && /method/.test(listed.resource.description) && /cursor/.test(listed.resource.description), "its listing text says there are eight states, a stated method and a cursor");
  } finally { await srv?.stop(); fac.close(); }
}

console.log(`\ntest-perp-next-call: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
