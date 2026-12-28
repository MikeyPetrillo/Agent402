#!/usr/bin/env node
// The listing pass (scripts/registry-listing-pass.js), offline: route selection
// with no per-route cap by default (and the optional one), the run ceiling,
// --only and --limit, quoted routes priced by their own 402 (stubbed fetch),
// the chain premium, the signing ceiling policy, the preflight that refuses to
// spend when the preference is not honored, the receipt reader, the flag
// parser, and whole legs through main() against stubs: Base chain selection
// and its signer, the settle-via header on PayAI buys only, PayAI's
// /supported check on Base, the Bazaar Solana check, the spend ceiling, and
// nothing bought when coverage says listed. Nothing here pays.
//
//   node scripts/test-registry-listing-pass.js
import assert from "node:assert/strict";
import { CHAINS, coverageFor } from "./listing-coverage.js";
import { selectPass, candidatesOf, quoteOf, quoteRoutes, ceilingPolicy, routeKeyOf, preferenceHonored, receiptOf, parseArgs, main, DEFAULT_MAX_PRICE_USD, DEFAULT_MAX_SPEND_USD, SETTLE_VIA, isMultipartExample, premiumOf, supportsExact, legHeaders, keyEnvFor, boughtKeyOf, purchasesOf, loadPurchaseMemory, oneAttemptOnly, mayRetry, statusAsWritten, DEFAULT_REBUY_AFTER_DAYS, parseInputs, purposefulInputFor, identifyingHeaders, keptBody, BODY_KEEP_BYTES, buildPayFetchFor } from "./registry-listing-pass.js";
import { pickArtifacts, fetchMemory, MEMORY_ARTIFACTS } from "./listing-pass-memory.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { isHost } from "./lib/url-host.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const SOL = CHAINS.solana, BASE = CHAINS.base;
const ORIGIN = "https://agent402.tools";

const pricing = {
  payment: { networks: ["base", "solana"] },
  endpoints: [
    { method: "POST", path: "/api/hash", slug: "hash", price: "$0.001", computePayable: true },
    { method: "GET", path: "/api/answer", slug: "answer", price: "$0.08", computePayable: true },
    { method: "POST", path: "/api/premium", slug: "premium", price: "$0.50", computePayable: true },
    { method: "POST", path: "/api/listed", slug: "listed", price: "$0.001", computePayable: true },
    { method: "POST", path: "/api/memory", slug: "memory-write", price: "$0.001", computePayable: true, identityBound: true },
    { method: "POST", path: "/api/evm-only", slug: "evm-only", price: "$0.001", computePayable: true, networks: [BASE] },
    { method: "POST", path: "/v1/metered", slug: "metered", price: "$0.001", computePayable: true, quoted: true },
    { method: "POST", path: "/api/free-shape", slug: "free-shape", price: "$0", computePayable: true },
    { method: "POST", path: "/api/mid", slug: "mid", price: "$0.25", computePayable: true },
    { method: "POST", path: "/api/model-call", slug: "model-call", price: "$0.01", modelBacked: true },
  ],
};
const cov = coverageFor({ pricing, payaiItems: [{ resource: "https://agent402.tools/api/listed", accepts: [{ network: SOL }] }], origin: ORIGIN, chains: ["base", "solana"] });

{
  const plan = selectPass(cov);
  ok(!plan.selected.some((r) => r.slug === "model-call") && plan.skipped.some((r) => r.slug === "model-call" && /upstream vendor/.test(r.why)), "a route that serves through a vendor call is skipped by default, with the reason");
  ok(selectPass(cov, { includeUpstream: true }).selected.some((r) => r.slug === "model-call"), "--include-upstream buys it");
  ok(parseArgs(["--include-upstream"]).includeUpstream === true && parseArgs([]).includeUpstream === false, "the flag parses");
  ok(plan.missing === 7, `seven routes sold on Solana lack a PayAI row (${plan.missing}): the identity-bound and EVM-only ones never count`);
  ok(DEFAULT_MAX_PRICE_USD === Infinity, "there is no per-route cap by default");
  ok(plan.selected.map((r) => r.slug).join() === "hash,answer,mid,premium", `selected cheapest first, the dearest route included (${plan.selected.map((r) => r.slug).join()})`);
  ok(plan.skipped.find((r) => r.slug === "metered")?.why === "quoted per request, no 402 quote read" && plan.skipped.find((r) => r.slug === "free-shape")?.why === "no fixed price", "the quoted-without-a-quote and unpriced routes are skipped with a reason");
  ok(Math.abs(plan.estimateUsd - 0.831) < 1e-9, `the estimate is the list-price sum ($${plan.estimateUsd})`);
  ok(plan.selected.every((r) => r.ceilingAtomic === BigInt(Math.round(r.listPriceUsd * 1e6))), "each list-priced route's signing ceiling is its list price when the chain has no premium");
}
{
  const plan = selectPass(cov, { maxPriceUsd: 0.25 });
  ok(plan.selected.map((r) => r.slug).join() === "hash,answer,mid" && plan.skipped.find((r) => r.slug === "premium")?.why.includes("cap"), "an optional cap still holds out the premium route, with the reason");
}
{
  const plan = selectPass(cov, { premiumAtomic: 1000n });
  ok(plan.selected.find((r) => r.slug === "hash")?.ceilingAtomic === 2000n && Math.abs(plan.selected.find((r) => r.slug === "hash").priceUsd - 0.002) < 1e-12, "a chain premium is added to the price and the signing ceiling");
  ok(Math.abs(plan.estimateUsd - (0.831 + 0.004)) < 1e-9, "...and to the estimate the spend ceiling counts");
  ok(premiumOf({ atomic: 2000n, usd: 0.002 }, 0.001) === 1000n && premiumOf({ atomic: 1000n }, 0.001) === 0n && premiumOf({ atomic: 500n }, 0.001) === 0n && premiumOf({ why: "x" }, 0.001) === 0n, "the premium is the 402 amount over list, never negative, 0 when unread");
}
{
  const bz = coverageFor({ pricing, bazaarItems: [{ resource: `${ORIGIN}/api/hash`, accepts: [{ network: BASE }] }], origin: ORIGIN, chains: ["base", "solana"] });
  const base = selectPass(bz, { registry: "bazaar", chain: "base", includeUpstream: true, quotes: new Map() });
  ok(!base.selected.some((r) => r.slug === "hash") && base.selected.some((r) => r.slug === "memory-write") && base.selected.some((r) => r.slug === "evm-only"), "a Bazaar Base leg skips what the Bazaar lists on Base and includes the EVM-only routes");
  const solLeg = selectPass(bz, { registry: "bazaar", chain: "solana", includeUpstream: true, quotes: new Map() });
  ok(solLeg.selected.some((r) => r.slug === "hash") && !solLeg.selected.some((r) => r.slug === "memory-write"), "a row carrying only Base leaves the route missing on Solana; identity-bound routes never count there");
}
// --- quoted routes, priced by their own 402 ---------------------------------
{
  const qPricing = {
    payment: { networks: ["base", "solana"] },
    endpoints: [
      { method: "POST", path: "/api/hash", slug: "hash", price: "$0.001", computePayable: true },
      { method: "POST", path: "/api/dub", slug: "dub", price: "$0.140", quoted: true },
      { method: "POST", path: "/api/html-frames", slug: "html-frames", price: "$0.02", quoted: true },
      { method: "POST", path: "/api/decide", slug: "decide", price: "$0.005", quoted: true },
      { method: "POST", path: "/api/cheap-quote", slug: "cheap-quote", price: "$0.50", quoted: true, computePayable: true },
    ],
  };
  const qcov = coverageFor({ pricing: qPricing, payaiItems: [], origin: ORIGIN, chains: ["base", "solana"] });
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const challenge = (solAtomic) => enc({ x402Version: 2, accepts: [
    { scheme: "exact", network: BASE, amount: "999999999" },
    { scheme: "upto", network: SOL, amount: "1" },
    { scheme: "exact", network: SOL, amount: String(solAtomic) },
  ] });
  // dub quotes $0.21 (under the cap, above its list price), html-frames $0.40
  // (over the cap), decide answers 400 to its example, cheap-quote $0.003.
  const answers = {
    "/api/dub": { status: 402, pr: challenge(210000) },
    "/api/html-frames": { status: 402, pr: challenge(400000) },
    "/api/decide": { status: 400, pr: null },
    "/api/cheap-quote": { status: 402, pr: challenge(3000) },
  };
  const seen = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push({ path, method: init.method, body: init.body, paid: Object.keys(init.headers || {}).some((h) => /payment|x-payment/i.test(h)) });
    const a = answers[path];
    return { status: a.status, headers: { get: (k) => (k.toLowerCase() === "payment-required" ? a.pr : null) }, text: async () => "" };
  };
  const examples = { "/api/dub": { text: "hola", targetLanguage: "es" } };
  const requestFor = (r) => ({ url: `${ORIGIN}${r.path}`, body: JSON.stringify(examples[r.path] || {}) });
  const cands = candidatesOf(qcov, { chain: "solana", includeUpstream: true }).filter((r) => r.quoted);
  const quotes = await quoteRoutes(cands, { caip2: SOL, requestFor, fetchImpl });
  ok(seen.length === 4 && seen.every((x) => !x.paid && x.method === "POST") && seen.find((x) => x.path === "/api/dub")?.body === JSON.stringify(examples["/api/dub"]), "each quoted route's published example is sent once, unpaid");
  ok(quotes.get("POST /api/dub")?.atomic === 210000n && Math.abs(quotes.get("POST /api/dub").usd - 0.21) < 1e-12, "the quote is the amount on the Solana exact accept, not another chain's or scheme's");
  const plan = selectPass(qcov, { includeUpstream: true, quotes, maxPriceUsd: 0.25 });
  ok(selectPass(qcov, { includeUpstream: true, quotes }).selected.some((r) => r.slug === "html-frames"), "without a cap, a quoted route is bought at whatever its 402 quotes");
  const dub = plan.selected.find((r) => r.slug === "dub");
  ok(!!dub && Math.abs(dub.priceUsd - 0.21) < 1e-12 && dub.quotedAtomic === 210000n && Math.abs(dub.listPriceUsd - 0.14) < 1e-12, "a quoted route under the cap is selected at its 402 amount, not its list price");
  ok(plan.selected.map((r) => r.slug).join() === "hash,cheap-quote,dub", `cheapest first by the quoted amount (${plan.selected.map((r) => r.slug).join()})`);
  ok(/402 quotes \$0\.4, above the \$0\.25 cap/.test(plan.skipped.find((r) => r.slug === "html-frames")?.why || ""), "a quoted route whose 402 is over the cap is skipped with the reason");
  ok(/did not quote: HTTP 400, not 402/.test(plan.skipped.find((r) => r.slug === "decide")?.why || ""), "a quoted route whose example does not answer 402 is skipped with the reason");
  ok(Math.abs(plan.estimateUsd - (0.001 + 0.003 + 0.21)) < 1e-9, `the spend estimate sums the quoted amounts ($${plan.estimateUsd})`);
  const capped = selectPass(qcov, { includeUpstream: true, quotes, maxSpendUsd: 0.1, maxPriceUsd: 0.25 });
  ok(capped.selected.map((r) => r.slug).join() === "hash,cheap-quote" && capped.skipped.find((r) => r.slug === "dub")?.why === "past --max-spend", "--max-spend counts the quoted amount");
  const onlyDub = selectPass(qcov, { includeUpstream: true, quotes, only: ["dub"] });
  ok(onlyDub.selected.map((r) => r.slug).join() === "dub" && onlyDub.skipped.length === 0, "--only selects only the named quoted route");
  ok(candidatesOf(qcov, { only: ["dub"], includeUpstream: true }).map((r) => r.slug).join() === "dub" && candidatesOf(qcov, { only: ["dub"] }).length === 0, "--only narrows what is quoted, and a vendor-calling route is not even quoted without --include-upstream");
  ok(selectPass(qcov, { quotes }).skipped.find((r) => r.slug === "dub")?.why.includes("upstream vendor"), "a quoted vendor-calling route still needs --include-upstream");
  const thrown = await quoteRoutes([{ method: "POST", path: "/api/dub", quoted: true }], { caip2: SOL, requestFor, fetchImpl: async () => { throw new Error("socket hang up"); } });
  ok(/did not quote: socket hang up/.test(thrown.get("POST /api/dub")?.why || ""), "a quote read that throws is a skip reason, never a price");
  ok(quoteOf({ accepts: [{ scheme: "exact", network: BASE, amount: "5" }] }, SOL) === null && quoteOf({ accepts: [{ scheme: "exact", network: SOL, amount: "abc" }] }, SOL) === null && quoteOf(null, SOL) === null, "no Solana exact accept, or an unreadable amount, is no quote");
  ok(routeKeyOf({ method: "POST", path: "/api/dub" }) === "POST /api/dub", "quotes are keyed by method and path");
}
// --- the signing ceiling ---------------------------------------------------------
{
  let c = { caip2: SOL, atomic: 210000n };
  const policy = ceilingPolicy(() => c);
  const reqs = [{ network: SOL, amount: "210000" }, { network: SOL, amount: "210001" }, { network: BASE, amount: "1" }];
  ok(JSON.stringify(policy(2, reqs)) === JSON.stringify([reqs[0]]), "the client keeps only this chain's accepts at or under the quoted amount");
  c = { caip2: SOL, atomic: 100000n };
  ok(policy(2, reqs).length === 0, "a 402 that asks more than the quote leaves nothing to sign (the client refuses)");
}
{
  const plan = selectPass(cov, { only: ["answer", " mid "], limit: 1 });
  ok(plan.selected.map((r) => r.slug).join() === "answer" && plan.skipped.find((r) => r.slug === "mid")?.why === "past --limit", "--only narrows and --limit cuts the cheapest-first order, the rest reported as skipped");
}
// --- the run ceiling ----------------------------------------------------------
{
  const plan = selectPass(cov, { maxSpendUsd: 0.1 });
  ok(plan.selected.map((r) => r.slug).join() === "hash,answer" && plan.skipped.find((r) => r.slug === "mid")?.why === "past --max-spend", `--max-spend keeps the cheapest prefix whose list prices fit (${plan.selected.map((r) => r.slug).join()})`);
  ok(Math.abs(plan.estimateUsd - 0.081) < 1e-9 && plan.estimateUsd <= 0.1, `the estimate is the sum of what fits ($${plan.estimateUsd})`);
  ok(selectPass(cov, { maxSpendUsd: 0.081 }).selected.length === 2, "a ceiling equal to the prefix sum admits it (inclusive)");
  ok(selectPass(cov, { maxSpendUsd: 0 }).selected.length === 0 && selectPass(cov, { maxSpendUsd: 0 }).skipped.filter((r) => r.why === "past --max-spend").length === 4, "a zero ceiling selects nothing and says why for every priced route");
  const both = selectPass(cov, { maxSpendUsd: 0.1, limit: 1 });
  ok(both.selected.map((r) => r.slug).join() === "hash" && both.skipped.find((r) => r.slug === "answer")?.why === "past --limit", "--limit and --max-spend are both prefix cuts; the tighter one wins and the count cut names itself");
  const wide = selectPass(cov, { maxSpendUsd: 5 });
  ok(wide.selected.length === 4 && !wide.skipped.some((r) => r.why === "past --max-spend"), "a ceiling above the estimate changes nothing");
}
{
  const plan = selectPass(coverageFor({ pricing, payaiItems: pricing.endpoints.map((e) => ({ resource: `${ORIGIN}${e.path}`, accepts: [{ network: SOL }] })), origin: ORIGIN }));
  ok(plan.missing === 0 && plan.selected.length === 0 && plan.estimateUsd === 0, "a fully listed registry selects nothing");
}

// --- preflight ------------------------------------------------------------
{
  const pr = (fee) => ({ accepts: [{ scheme: "exact", network: BASE, extra: { name: "USD Coin" } }, { scheme: "exact", network: SOL, extra: { feePayer: fee } }] });
  ok(preferenceHonored(pr("A"), pr("B"), SOL).honored === true, "two 402s naming different Solana signers: honored");
  ok(preferenceHonored(pr("A"), pr("A"), SOL).honored === false, "the same signer on both: not honored, nothing may be spent");
  ok(preferenceHonored(pr("A"), { accepts: [] }, SOL).honored === false && preferenceHonored(null, pr("B"), SOL).honored === false, "a missing accept or envelope: not honored");
}

// --- the Algorand sweep, dry, against a stub ----------------------------------
{
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push(req.url);
    const rows = [{ method: "POST", path: "/api/credits-form", slug: "credits-form", price: "$0.01", paymentMethods: ["credits"] }, { method: "POST", path: "/api/hash", slug: "hash", price: "$0.001" }];
    res.writeHead(req.url === "/api/pricing" ? 200 : 402, { "content-type": "application/json" });
    res.end(req.url === "/api/pricing" ? JSON.stringify({ endpoints: rows }) : "{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  // The outside registry it also reads answers an empty page, in the child itself.
  const preload = "data:text/javascript," + encodeURIComponent('const f = globalThis.fetch; globalThis.fetch = (u, o) => (new URL(u).hostname === "127.0.0.1" ? f(u, o) : Promise.resolve(new Response(JSON.stringify({ items: [] }))));');
  const child = spawn(process.execPath, ["--import", preload, fileURLToPath(new URL("./challenge-sweep.js", import.meta.url)), "--dry"], { env: { ...process.env, TARGET_URL: `http://127.0.0.1:${srv.address().port}`, ALLOW_EXTERNAL_PAID_TARGET: "1", SWEEP_DELAY_MS: "0", POW_DB_PATH: join(mkdtempSync(join(tmpdir(), "sweep-pow-")), "pow.db") }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  await new Promise((r) => child.once("exit", r));
  srv.close();
  ok(seen.includes("/api/hash") && !seen.includes("/api/credits-form"), `the Algorand sweep asks a wallet route and not the credits-only one (${seen.join()}${seen.length ? "" : `: ${out.slice(0, 200)}`})`);
}

// --- receipt -----------------------------------------------------------------
{
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const res = (h) => ({ headers: { get: (k) => h[k.toLowerCase()] ?? null } });
  ok(receiptOf(res({ "payment-response": enc({ success: true, transaction: "sig" }) }))?.transaction === "sig", "the receipt is read from PAYMENT-RESPONSE");
  ok(receiptOf(res({})) === null && receiptOf(res({ "payment-response": "%%%" })) === null, "no header or an unreadable one reads null");
}

// --- flags -------------------------------------------------------------------
{
  const a = parseArgs(["--live", "--max-price", "0.6", "--only", "a,b", "--limit", "3", "--pause-ms", "10", "--out", "/tmp/x.json", "--settle-wait-ms", "0"]);
  ok(a.live && a.maxPriceUsd === 0.6 && a.only.join() === "a,b" && a.limit === 3 && a.pauseMs === 10 && a.out === "/tmp/x.json" && a.settleWaitMs === 0 && a.chain === "solana" && a.registry === "payai", "every flag parses");
  const d = parseArgs([]);
  ok(!d.live && d.maxPriceUsd === Infinity && d.only === null && d.limit === Infinity && d.pauseMs === 1500 && d.out === null && d.settleWaitMs === 60_000, "defaults: dry run, no per-route cap, no filter, a pause between buys");
  ok(parseArgs(["--registry", "Bazaar", "--chain", "base"]).registry === "bazaar" && parseArgs(["--chain", "base"]).chain === "base", "--registry and --chain parse");
  ok(Number.isNaN(parseArgs(["--max-price", "-1"]).maxPriceUsd) && Number.isNaN(parseArgs(["--max-price", "x"]).maxPriceUsd) && Number.isNaN(parseArgs(["--max-price", "0"]).maxPriceUsd), "a cap that was given but does not read is NaN, never silently dropped");
  ok(await main(["--max-price", "x"], {}) === 2, "main refuses an unreadable cap");
  ok(parseArgs(["--max-spend", "2"]).maxSpendUsd === 2 && parseArgs(["--max-spend", "0"]).maxSpendUsd === 0 && d.maxSpendUsd === DEFAULT_MAX_SPEND_USD && DEFAULT_MAX_SPEND_USD === 40, "--max-spend parses, zero included; absent means the default $40 ceiling");
  ok(Number.isNaN(parseArgs(["--max-spend", "two"]).maxSpendUsd) && Number.isNaN(parseArgs(["--max-spend", "-1"]).maxSpendUsd) && Number.isNaN(parseArgs(["--max-spend"]).maxSpendUsd), "a ceiling that was given but does not read is NaN, never silently unbounded");
  ok(Number.isNaN(parseArgs(["--limit", "abc"]).limit) && Number.isNaN(parseArgs(["--limit"]).limit) && Number.isNaN(parseArgs(["--limit", "1.5"]).limit) && parseArgs(["--limit", "0"]).limit === 0, "an unreadable --limit is NaN, never no limit");
  ok(await main(["--limit", "abc"], {}) === 2, "main refuses an unreadable --limit (exit 2)");
  const refused = await main(["--max-spend", "two"], {});
  ok(refused === 2, `main refuses an unreadable ceiling before any read or buy (exit ${refused})`);
  ok(SETTLE_VIA === "payai", "the pass names the facilitator the server registers");
}

{
  // The OpenAI transcription wire publishes its upload part as a "multipart"
  // placeholder; the pass sends those routes a FormData body, never JSON.
  ok(isMultipartExample({ file: "<audio bytes, multipart part named file>" }) === true, "a multipart file placeholder is a multipart example");
  ok(isMultipartExample({ file: "https://example.com/a.wav" }) === false, "a file URL in JSON is not a multipart example");
  ok(isMultipartExample({ url: "https://example.com" }) === false && isMultipartExample(undefined) === false, "an ordinary or missing example is not multipart");
}

// --- whole legs through main(), against stubs ----------------------------------
{
  ok(keyEnvFor("base") === "BURNER_KEY" && keyEnvFor("solana") === "SOLANA_BURNER_KEY", "a Base leg pays from BURNER_KEY, a Solana leg from SOLANA_BURNER_KEY");
  ok(JSON.stringify(legHeaders("payai", "t")) === JSON.stringify({ "X-Agent402-Settle-Via": "payai", "X-Operator-Token": "t" }) && JSON.stringify(legHeaders("bazaar", "t")) === "{}", "only a PayAI leg's buys name a facilitator");
  ok(supportsExact({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }] }, BASE) && !supportsExact({ kinds: [{ x402Version: 1, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "batch-settlement", network: BASE }] }, BASE) && !supportsExact(null, BASE), "PayAI's /supported counts only an exact v2 kind on the chain");

  const legPricing = {
    payment: { networks: ["base", "solana"] },
    endpoints: [
      { method: "POST", path: "/api/hash", slug: "hash", price: "$0.001", computePayable: true },
      { method: "POST", path: "/api/report", slug: "report", price: "$4.00" },
      { method: "POST", path: "/api/execute-max", slug: "route-execute-max", price: "$3.30" },
      { method: "POST", path: "/api/memory", slug: "memory-write", price: "$0.002", computePayable: true, identityBound: true },
    ],
  };
  const T = "https://target.test";
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const SOL_FEE_DEFAULT = "FeeDefault1111111111111111111111111111111111", SOL_FEE_PAYAI = "FeePayAI11111111111111111111111111111111111";
  // A stub host: every priced route answers 402 at its list price on both
  // chains; the Solana feePayer is PayAI's only on a request carrying the
  // header and the right token (or always, when `sameSigner`).
  const hostFetch = ({ sameSigner = false, payaiSupported = { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "exact", network: SOL }] } } = {}) => {
    const reads = [];
    const f = async (url, init = {}) => {
      const u = new URL(url);
      reads.push({ url: String(url), headers: init.headers || {} });
      if (u.pathname === "/openapi.json") return new Response(JSON.stringify({ paths: {} }), { status: 200 });
      if (u.pathname === "/supported") return new Response(JSON.stringify(payaiSupported), { status: 200 });
      const ep = legPricing.endpoints.find((e) => e.path === u.pathname);
      if (!ep) return new Response("", { status: 404 });
      const atomic = String(Math.round(Number(ep.price.slice(1)) * 1e6));
      const h = init.headers || {};
      const tagged = h["X-Agent402-Settle-Via"] === "payai" && h["X-Operator-Token"] === "op-token";
      const accepts = [{ scheme: "exact", network: BASE, amount: atomic }];
      if (!ep.identityBound) accepts.push({ scheme: "exact", network: SOL, amount: atomic, extra: { feePayer: tagged || sameSigner ? SOL_FEE_PAYAI : SOL_FEE_DEFAULT } });
      return new Response("", { status: 402, headers: { "payment-required": enc({ x402Version: 2, accepts }) } });
    };
    return { f, reads };
  };
  const covWith = (bazaarItems = [], payaiItems = []) => coverageFor({ pricing: legPricing, bazaarItems, payaiItems, origin: T, chains: ["base", "solana"] });
  // A live leg needs the purchase memory; an empty directory unless a test
  // names one.
  const emptyMemory = mkdtempSync(join(tmpdir(), "listing-bought-"));
  const NOW = Date.parse("2026-10-28T03:53:00Z");
  const okAnswer = () => new Response("{}", { status: 200, headers: { "payment-response": enc({ success: true, transaction: "tx" }) } });
  const runLeg = async (argv, { env = {}, cov = covWith(), host = hostFetch(), answer = null, builder = null } = {}) => {
    const built = [];
    const buys = [];
    const out = [];
    const deps = {
      fetchImpl: host.f,
      measureCoverage: async () => cov,
      sleep: async () => {},
      log: (m) => out.push(m),
      error: (m) => out.push(m),
      now: () => NOW,
      buildPayFetch: builder || (async (chainName, rawKey, getCeiling) => {
        built.push({ chainName, rawKey });
        return {
          address: "0xburner",
          payFetch: async (url, init) => {
            buys.push({ path: new URL(url).pathname, headers: init.headers, body: init.body, ceiling: getCeiling() });
            if (answer) return answer(new URL(url).pathname, buys.length, init);
            return new Response("{}", { status: 200, headers: { "payment-response": enc({ success: true, transaction: `tx-${buys.length}` }) } });
          },
        };
      }),
    };
    const memoryArgs = argv.includes("--live") && !argv.includes("--bought") && !argv.includes("--no-memory-arg") ? ["--bought", emptyMemory] : [];
    const code = await main([...argv.filter((a) => a !== "--no-memory-arg"), ...memoryArgs, "--settle-wait-ms", "0", "--pause-ms", "0"], { TARGET_URL: T, ALLOW_EXTERNAL_PAID_TARGET: "1", ...env }, deps);
    return { code, built, buys, out: out.join("\n"), reads: host.reads };
  };
  const ENV = { BURNER_KEY: "0xevmkey", SOLANA_BURNER_KEY: "solkey", AGENT402_OPERATOR_TOKEN: "op-token" };

  // PayAI on Base: the EVM signer, the tag on every buy, PayAI's /supported read.
  {
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream"], { env: ENV });
    ok(r.code === 0, `payai / base live leg exits 0 (${r.code})${r.code ? `: ${r.out.slice(-200)}` : ""}`);
    ok(r.built.length === 1 && r.built[0].chainName === "base" && r.built[0].rawKey === "0xevmkey", "payai / base builds the Base (EVM) signer from BURNER_KEY, never the Solana key");
    ok(r.buys.map((b) => b.path).join() === "/api/hash,/api/memory,/api/execute-max,/api/report", `every missing route is bought once, cheapest first, the $4 report and the route-execute tier included (${r.buys.map((b) => b.path).join()})`);
    ok(r.buys.every((b) => b.headers["X-Agent402-Settle-Via"] === "payai" && b.headers["X-Operator-Token"] === "op-token"), "every payai / base buy carries the settle-via header and the operator token");
    ok(r.buys.every((b) => b.ceiling.caip2 === BASE) && r.buys.find((b) => b.path === "/api/report").ceiling.atomic === 4_000_000n, "each buy signs on Base under its own price as the ceiling");
    ok(r.reads.some((x) => /\/supported$/.test(x.url)), "the Base leg read PayAI's /supported before spending");
  }
  {
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream"], { env: ENV, host: hostFetch({ payaiSupported: { kinds: [{ x402Version: 2, scheme: "exact", network: SOL }] } }) });
    ok(r.code === 2 && r.built.length === 0 && r.buys.length === 0 && /does not list exact v2 on eip155:8453/.test(r.out), "PayAI's /supported without Base: exit 2, no signer built, nothing bought");
  }
  {
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream"], { env: { ...ENV, AGENT402_OPERATOR_TOKEN: "wrong" } });
    ok(r.code === 2 && r.buys.length === 0 && /NOT honored/.test(r.out), "a token the server does not honor: exit 2, nothing bought");
  }
  // The spend ceiling, through main.
  {
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--max-spend", "3.4"], { env: ENV });
    const total = r.buys.reduce((s, b) => s + Number(b.ceiling.atomic), 0) / 1e6;
    ok(r.code === 0 && r.buys.map((b) => b.path).join() === "/api/hash,/api/memory,/api/execute-max" && total <= 3.4, `--max-spend 3.4 buys the cheapest prefix that fits ($${total}) and leaves the $4 report`);
    const z = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--max-spend", "0"], { env: ENV });
    ok(z.code === 0 && z.buys.length === 0 && z.built.length === 0, "a zero ceiling buys nothing and builds no signer");
  }
  // Bazaar on Base: untagged, no token needed.
  {
    const r = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream"], { env: { BURNER_KEY: "0xevmkey" } });
    ok(r.code === 0 && r.built[0]?.chainName === "base" && r.buys.length === 4, `bazaar / base buys every missing route on Base without the operator token (${r.code})`);
    ok(r.buys.every((b) => !("X-Agent402-Settle-Via" in b.headers) && !("X-Operator-Token" in b.headers)), "a Bazaar buy carries no settle-via header and no token: it settles at the boot order's first facilitator");
  }
  // Bazaar on Solana: untagged buys, after proving the untagged signer is not PayAI's.
  {
    const r = await runLeg(["--registry", "bazaar", "--chain", "solana", "--live", "--include-upstream"], { env: ENV });
    ok(r.code === 0 && r.built[0]?.chainName === "solana" && r.built[0]?.rawKey === "solkey" && r.buys.length === 3 && r.buys.every((b) => !("X-Agent402-Settle-Via" in b.headers)), `bazaar / solana pays from the Solana burner, untagged, the identity-bound route left out (${r.buys.map((b) => b.path).join()})`);
    const same = await runLeg(["--registry", "bazaar", "--chain", "solana", "--live", "--include-upstream"], { env: ENV, host: hostFetch({ sameSigner: true }) });
    ok(same.code === 2 && same.buys.length === 0 && /not PayAI's/.test(same.out), "when the untagged Solana signer is PayAI's, a Bazaar Solana leg spends nothing");
    const noTok = await runLeg(["--registry", "bazaar", "--chain", "solana", "--live", "--include-upstream"], { env: { SOLANA_BURNER_KEY: "solkey" } });
    ok(noTok.code === 2 && noTok.buys.length === 0, "without the operator token the Bazaar Solana check cannot run, so nothing is bought");
  }
  // A credits-only route, the cheapest in the catalog: its 402 names no wallet
  // payment, so no leg buys it, quotes it or reads the preflight's signers from it.
  {
    const before = legPricing.endpoints;
    legPricing.endpoints = [{ method: "POST", path: "/api/credits-form", slug: "credits-form", price: "$0.0005", computePayable: true, paymentMethods: ["credits"] }, ...before];
    try {
      const creditsHost = () => {
        const h = hostFetch();
        const f = async (url, init) => { const r = await h.f(url, init); return new URL(url).pathname === "/api/credits-form" ? new Response("{}", { status: 402 }) : r; };
        return { f, reads: h.reads };
      };
      const touched = (r) => r.reads.some((x) => x.url.includes("/api/credits-form")) || r.buys.some((b) => b.path === "/api/credits-form");
      for (const [reg, ch] of [["bazaar", "base"], ["bazaar", "solana"], ["payai", "base"], ["payai", "solana"]]) {
        const r = await runLeg(["--registry", reg, "--chain", ch, "--live", "--include-upstream"], { env: ENV, cov: covWith(), host: creditsHost() });
        ok(r.code === 0 && r.buys.length === (ch === "base" ? 4 : 3) && !touched(r), `${reg} / ${ch}: the credits-only route is passed over and every wallet route is bought (exit ${r.code}, ${r.buys.length} buys)`);
      }
      const said = await runLeg(["--registry", "payai", "--chain", "solana", "--include-upstream"], { env: ENV, cov: covWith(), host: creditsHost() });
      const leftOut = said.out.split("\n").filter((l) => /LEFT OUT/.test(l));
      ok(leftOut.length === 1 && /POST \/api\/credits-form .*paid from a credits key only/.test(leftOut[0]), `the output says the credits-only route was left out, and names no other (${leftOut.length})`);
      // The selection holds no Solana route, so the preflight falls back to
      // the catalog's cheapest one.
      const fb = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--only", "memory-write"], { env: ENV, cov: covWith(), host: creditsHost() });
      ok(fb.code === 0 && fb.buys.map((b) => b.path).join() === "/api/memory" && !touched(fb), `the preflight's fallback read is a wallet route too (exit ${fb.code})`);
      const both = coverageFor({ pricing: { ...legPricing, endpoints: [{ ...legPricing.endpoints[0], paymentMethods: ["credits", "x402"] }] }, origin: T, chains: ["base", "solana"] });
      ok(candidatesOf(both, { registry: "payai", chain: "solana" }).length === 1, "control: a route that takes credits and a wallet payment stays in the pass");
    } finally { legPricing.endpoints = before; }
  }
  // Nothing bought when coverage says listed.
  {
    const all = legPricing.endpoints.map((e) => ({ resource: `${T}${e.path}`, accepts: [{ network: BASE }, { network: SOL }] }));
    for (const [reg, ch] of [["bazaar", "base"], ["bazaar", "solana"], ["payai", "solana"], ["payai", "base"]]) {
      const r = await runLeg(["--registry", reg, "--chain", ch, "--live", "--include-upstream"], { env: ENV, cov: covWith(all, all) });
      ok(r.code === 0 && r.buys.length === 0 && r.built.length === 0 && /nothing missing/.test(r.out), `${reg} / ${ch}: fully listed, nothing bought and no signer built`);
    }
    const partial = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream"], { env: ENV, cov: covWith([], all.filter((x) => !x.resource.endsWith("/api/report"))) });
    ok(partial.code === 0 && partial.buys.map((b) => b.path).join() === "/api/report", "only the route coverage says is missing is bought");
  }

  // --- the purchase memory: a route bought in the window is never bought again
  {
    const noMem = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--no-memory-arg"], { env: ENV });
    ok(noMem.code === 2 && noMem.buys.length === 0 && noMem.built.length === 0 && /--live needs --bought/.test(noMem.out), "a live leg without --bought spends nothing (exit 2)");
    const missingDir = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", join(emptyMemory, "nope")], { env: ENV });
    ok(missingDir.code === 2 && missingDir.buys.length === 0 && /not a directory/.test(missingDir.out), "a --bought directory that does not exist spends nothing (exit 2)");

    const mem = mkdtempSync(join(tmpdir(), "listing-mem-"));
    // Today's PayAI-only pass record, in its own schema: no registry, no
    // boughtAt, chain on the file (payai-listing.yml's pass.json).
    mkdirSync(join(mem, "12355170364"), { recursive: true });
    writeFileSync(join(mem, "12355170364", "pass.json"), JSON.stringify({ target: T, chain: "base", measuredAt: "2026-10-21T14:51:44.374Z", records: [
      { slug: "hash", method: "POST", path: "/api/hash", priceUsd: 0.001, quoted: false, status: 200, tx: "t1", charged: true, error: null },
      { slug: "route-execute-max", method: "POST", path: "/api/execute-max", priceUsd: 3.3, quoted: false, status: 500, tx: null, charged: false, error: "HTTP 500" },
    ] }));
    // A four-leg record: the report bought on the Bazaar, not PayAI.
    mkdirSync(join(mem, "2", "deeper"), { recursive: true });
    writeFileSync(join(mem, "2", "deeper", "pass-bazaar-base.json"), JSON.stringify({ registry: "bazaar", chain: "base", startedAt: "2026-10-27T00:00:00Z", records: [
      { registry: "bazaar", chain: "base", slug: "report", method: "POST", path: "/api/report", charged: true, boughtAt: "2026-10-27T00:00:00Z" },
    ] }));
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", mem], { env: ENV });
    ok(r.code === 0 && !r.buys.some((b) => b.path === "/api/hash"), `a route the old PayAI pass charged 7 days ago is not bought again (${r.buys.map((b) => b.path).join()})`);
    ok(/SKIP\s+POST \/api\/hash\s.*bought 2026-10-21, awaiting registry/.test(r.out), "...and is reported as bought <date>, awaiting registry");
    ok(r.buys.some((b) => b.path === "/api/execute-max"), "a record that was not charged does not hold a route back");
    ok(r.buys.some((b) => b.path === "/api/report"), "a purchase on another registry does not hold the route back on this one");
    const bz = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--bought", mem], { env: { BURNER_KEY: "0xevmkey" } });
    ok(!bz.buys.some((b) => b.path === "/api/report") && bz.buys.some((b) => b.path === "/api/hash"), "the Bazaar leg skips the report it bought and buys the route only PayAI's leg bought");
    const old = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", mem], { env: ENV, cov: covWith() });
    ok(old.buys.length === 3, "the same memory holds back only the one route");
    // Older than the window: bought again.
    const later = mkdtempSync(join(tmpdir(), "listing-mem-"));
    writeFileSync(join(later, "pass.json"), JSON.stringify({ chain: "base", measuredAt: "2026-10-13T00:00:00Z", records: [{ slug: "hash", method: "POST", path: "/api/hash", charged: true }] }));
    const stale = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", later], { env: ENV });
    ok(stale.buys.some((b) => b.path === "/api/hash"), "a purchase older than 14 days no longer holds the route back");
    const longer = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", later, "--rebuy-after-days", "30"], { env: ENV });
    ok(!longer.buys.some((b) => b.path === "/api/hash"), "--rebuy-after-days can lengthen the window");
    ok(Number.isNaN(parseArgs(["--rebuy-after-days", "7"]).rebuyAfterDays) && Number.isNaN(parseArgs(["--rebuy-after-days", "x"]).rebuyAfterDays) && parseArgs([]).rebuyAfterDays === DEFAULT_REBUY_AFTER_DAYS && DEFAULT_REBUY_AFTER_DAYS === 14, "the window defaults to 14 days and can never be shortened");
    const short = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", later, "--rebuy-after-days", "7"], { env: ENV });
    ok(short.code === 2 && short.buys.length === 0, "a shorter window is refused before anything is bought");
    // An outcome-unknown attempt holds the route back too.
    const unk = mkdtempSync(join(tmpdir(), "listing-mem-"));
    writeFileSync(join(unk, "pass-payai-base.json"), JSON.stringify({ registry: "payai", chain: "base", records: [{ registry: "payai", chain: "base", method: "POST", path: "/api/hash", charged: false, chargeUnknown: true, boughtAt: "2026-10-27T10:00:00Z" }] }));
    const u = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", unk], { env: ENV });
    ok(!u.buys.some((b) => b.path === "/api/hash") && /bought 2026-10-27 \(outcome unknown\), awaiting registry/.test(u.out), "an attempt whose outcome is unknown holds the route back");
    // An unreadable record file: nothing spent.
    const bad = mkdtempSync(join(tmpdir(), "listing-mem-"));
    writeFileSync(join(bad, "pass.json"), "{ not json");
    const b = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--bought", bad], { env: ENV });
    ok(b.code === 2 && b.buys.length === 0 && b.built.length === 0 && /unreadable purchase record/.test(b.out), "an unreadable record file stops the leg before anything is bought");
    // Schema readers.
    const mint = purchasesOf({ registry: "bazaar", chain: "base", records: [{ registry: "bazaar", chain: "base", slug: "chain-nonce", method: "GET", path: "/api/chain/nonce?address=0x1", charged: true, boughtAt: "2026-10-21T15:00:00Z" }] });
    ok(mint.length === 1 && mint[0].key === "bazaar base GET /api/chain/nonce" && mint[0].at === Date.parse("2026-10-21T15:00:00Z"), "a mint record keys on registry, chain, method and path without the query");
    const oldPayai = purchasesOf({ chain: "solana", measuredAt: "2026-10-21T14:51:44.374Z", records: [{ slug: "llm-premium", method: "POST", path: "/api/llm-premium", charged: true }] });
    ok(oldPayai[0].key === boughtKeyOf({ registry: "payai", chain: "solana", method: "POST", path: "/api/llm-premium" }) && oldPayai[0].at === Date.parse("2026-10-21T14:51:44.374Z"), "an old PayAI pass record is PayAI's, on its file's chain, dated by its measuredAt");
    let threw = false; try { purchasesOf({ nope: 1 }); } catch { threw = true; }
    ok(threw, "a file that is not a record file throws");
    const loaded = loadPurchaseMemory(mem, { now: NOW });
    ok(loaded.files === 2 && loaded.bought.size === 2, `the memory reads record files recursively (${loaded.files} files, ${loaded.bought.size} routes)`);
  }

  // --- retries on a status: only 503/504, never on a lasting-effect, report or dear route
  {
    ok(oneAttemptOnly({ slug: "route-execute-max", priceUsd: 0.01 }) && oneAttemptOnly({ slug: "memory-write", priceUsd: 0.002 }) && oneAttemptOnly({ slug: "research", priceUsd: 0.1 }) && oneAttemptOnly({ slug: "x", priceUsd: 0.25 }) && !oneAttemptOnly({ slug: "hash", priceUsd: 0.001 }), "lasting effects, route-execute tiers, report products and routes at $0.25 or more get one attempt");
    ok(mayRetry({ slug: "hash", priceUsd: 0.001 }, 503) && mayRetry({ slug: "hash", priceUsd: 0.001 }, 504) && !mayRetry({ slug: "hash", priceUsd: 0.001 }, 502) && !mayRetry({ slug: "hash", priceUsd: 0.001 }, 500) && !mayRetry({ slug: "route-execute-max", priceUsd: 3.3 }, 503), "only 503 and 504 are retried");
    const viaCdn = (status, original) => ({ status, headers: new Headers(original ? { "X-Agent402-Original-Status": String(original) } : {}) });
    ok(statusAsWritten(viaCdn(503, 502)) === 502 && statusAsWritten(viaCdn(503, 504)) === 504 && statusAsWritten(viaCdn(503)) === 503 && statusAsWritten(viaCdn(200, 999)) === 200
      && !mayRetry({ slug: "hash", priceUsd: 0.001 }, statusAsWritten(viaCdn(503, 502))), "a 502 sent through the CDN as 503 is read as the 502 it was, and is not retried");
    const fail = (status) => () => new Response("", { status });
    const r502 = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash"], { env: ENV, answer: fail(502) });
    ok(r502.code === 1 && r502.buys.length === 1, `a 502 is not retried (${r502.buys.length} attempts)`);
    {
      const outFile = join(mkdtempSync(join(tmpdir(), "listing-cdn-")), "pass.json");
      const r502cdn = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash", "--out", outFile], { env: ENV, answer: () => new Response("", { status: 503, headers: { "X-Agent402-Original-Status": "502" } }) });
      const rec = JSON.parse(readFileSync(outFile, "utf8")).records[0];
      ok(r502cdn.code === 1 && r502cdn.buys.length === 1 && rec?.status === 502 && /^HTTP 502/.test(rec?.error), `a 502 the CDN sent as 503 is recorded as the 502 it was and not retried (${r502cdn.buys.length} attempts, ${rec?.error})`);
    }
    const r503 = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash"], { env: ENV, answer: fail(503) });
    ok(r503.code === 1 && r503.buys.length === 2, `a 503 on a cheap route is retried once (${r503.buys.length} attempts)`);
    const exec = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "route-execute-max,report"], { env: ENV, answer: fail(503) });
    ok(exec.code === 1 && exec.buys.length === 2 && exec.buys.map((x) => x.path).join() === "/api/execute-max,/api/report", `a route-execute tier and a report get one attempt each (${exec.buys.map((x) => x.path).join()})`);
    // Every signed attempt counts against the ceiling: the retry would pass it.
    const tight = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash", "--max-spend", "0.0015"], { env: ENV, answer: fail(504) });
    ok(tight.buys.length === 1 && /not retried: the retry would pass --max-spend/.test(tight.out), `a retry that would pass --max-spend is not signed (${tight.buys.length} attempts)`);
    // A retry on the first route can hold a later route back.
    const two = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash,memory-write", "--max-spend", "0.003"], { env: ENV, answer: (p, n) => (n === 1 ? new Response("", { status: 503 }) : okAnswer()) });
    ok(two.buys.map((x) => x.path).join() === "/api/hash,/api/hash" && /SKIP\s+POST \/api\/memory\s.*not attempted: the attempt would pass --max-spend/.test(two.out), `signed retries count toward the ceiling a later route must fit under (${two.buys.map((x) => x.path).join()})`);
  }

  // --- a 402 that asks for a new payment: one more, newly signed, never after a charge
  {
    const ARGS = ["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream"];
    const refusal = (body, headers = {}) => () => new Response(JSON.stringify(body), { status: 402, headers });
    const FRESH = { error: "payment refused", reason: "blockhash-expired", retry: "fresh-authorization" };
    const then = (first, next) => (p, n) => (n === 1 ? first() : next());
    const served = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: then(refusal(FRESH), okAnswer) });
    ok(served.code === 0 && served.buys.length === 2, `a 402 with retry fresh-authorization is bought again, once, and served (${served.buys.length} attempts, exit ${served.code})`);
    const twice = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: refusal(FRESH) });
    ok(twice.code === 1 && twice.buys.length === 2, `...and never a third time (${twice.buys.length} attempts)`);
    const mixed = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: then(() => new Response("", { status: 503 }), refusal(FRESH)) });
    ok(mixed.buys.length === 2, `a 503 and then a fresh-authorization 402 are two attempts, not three (${mixed.buys.length})`);
    const money = { "charged": { ...FRESH, charged: true }, "a refund owed": { ...FRESH, refundOwed: true }, "a refund status": { ...FRESH, refundStatusUrl: "/api/refunds/x" }, "a transaction": { ...FRESH, transaction: "0xabc" }, "transactions": { ...FRESH, transactions: ["0xabc"] }, "settled-refund-owed": { ...FRESH, reason: "settled-refund-owed" },
      "another verb": { ...FRESH, retry: "same-payment" }, "watch-transaction": { ...FRESH, retry: "watch-transaction" }, "no verb": { error: "payment required" } };
    for (const [name, body] of Object.entries(money)) {
      const r = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: refusal(body) });
      ok(r.code === 1 && r.buys.length === 1, `a 402 naming ${name} is not paid again (${r.buys.length} attempt)`);
    }
    const receipt = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: refusal(FRESH, { "payment-response": enc({ success: false, transaction: "0xsent" }) }) });
    ok(receipt.buys.length === 1, `a 402 whose receipt names a transaction is not paid again (${receipt.buys.length} attempt)`);
    const other = await runLeg([...ARGS, "--only", "hash"], { env: ENV, answer: () => new Response(JSON.stringify(FRESH), { status: 422 }) });
    ok(other.buys.length === 1, `the verb on another status is not a payment refusal (${other.buys.length} attempt)`);
    const exec2 = await runLeg([...ARGS, "--only", "route-execute-max,report,memory-write"], { env: ENV, answer: refusal(FRESH) });
    ok(exec2.buys.length === 3, `a lasting effect, a route-execute tier and a report keep their one attempt (${exec2.buys.map((x) => x.path).join()})`);
    const tight = await runLeg([...ARGS, "--only", "hash", "--max-spend", "0.0015"], { env: ENV, answer: refusal(FRESH) });
    ok(tight.buys.length === 1 && /not retried: the retry would pass --max-spend/.test(tight.out), `a new payment that would pass --max-spend is not signed (${tight.buys.length} attempt)`);

    // The real client against a stub server: the second payment is signed anew.
    const sent = [];
    const accepts = [{ scheme: "exact", network: BASE, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: `0x${"22".repeat(20)}`, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    const server = createServer((req, res) => {
      const pay = req.headers["payment-signature"];
      req.resume();
      if (pay) sent.push(JSON.parse(Buffer.from(pay, "base64").toString("utf8")).payload);
      if (pay && sent.length === 2) { res.writeHead(200, { "content-type": "application/json", "payment-response": enc({ success: true, transaction: "0xsecond" }) }); return res.end("{}"); }
      res.writeHead(402, { "content-type": "application/json", "payment-required": enc({ x402Version: 2, resource: { url: "http://stub/api/hash" }, accepts }) });
      res.end(JSON.stringify(pay ? FRESH : { error: "payment required" }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const real = await runLeg([...ARGS, "--only", "hash"], { env: { ...ENV, BURNER_KEY: `0x${"11".repeat(32)}`, TARGET_URL: `http://127.0.0.1:${server.address().port}` }, builder: buildPayFetchFor });
      const [a, b] = sent;
      ok(real.code === 0 && sent.length === 2 && a.authorization.nonce !== b.authorization.nonce && a.signature !== b.signature && b.authorization.value === "1000", `the stub server got two payments, the second under a new nonce and signature (${sent.length} signed, exit ${real.code})`);
    } finally { server.close(); }
  }

  // --- slow routes: Prefer: respond-async up front, the job followed to the end
  {
    const ASYNC = { recommended: true, expectedSeconds: 90, maxSeconds: 180, prefer: "respond-async", accepted: 202, statusUrl: "/api/jobs/{id}", preferWait: "wait=180", withoutPrefer: 400 };
    const slowPricing = {
      payment: { networks: ["base", "solana"] },
      endpoints: [
        { method: "POST", path: "/api/hash", slug: "hash", price: "$0.001", computePayable: true },
        { method: "POST", path: "/v1/research", slug: "research", price: "$0.10", async: ASYNC },
        // Slow on the server, but its row carries no async block: only the
        // 400 refusal says so.
        { method: "POST", path: "/v1/unmarked", slug: "unmarked", price: "$0.20" },
        // A cheap slow route that is not a report: a 504 would earn it a retry
        // on a synchronous buy.
        { method: "POST", path: "/api/slow-cheap", slug: "slow-cheap", price: "$0.01", async: ASYNC },
      ],
    };
    const slowPaths = new Set(["/v1/research", "/v1/unmarked", "/api/slow-cheap"]);
    const slowCov = coverageFor({ pricing: slowPricing, origin: T, chains: ["base", "solana"] });
    ok(slowCov.routes.find((x) => x.path === "/v1/research").async?.withoutPrefer === 400 && slowCov.routes.find((x) => x.path === "/api/hash").async === null, "a coverage row carries the pricing row's async block (null when it has none)");
    const refusal = (path) => new Response(JSON.stringify({ error: "respond_async_required", slug: path.split("/").pop(), maxSeconds: 180, syncWindowSeconds: 20, prefer: "respond-async", preferWait: "wait=180", statusUrl: "/api/jobs/{id}" }), { status: 400, headers: { "content-type": "application/json" } });
    // A stub server: a slow route refuses a paid call without the header
    // (400, before payment), answers 202 and a job with it; each job is
    // polled once running, then ends the way `ending` says.
    // A job id as the server mints it: 48 hex characters, a bearer link to the paid answer.
    const jobIdOf = (n) => `${n.toString(16)}`.padStart(48, "c");
    const slowServer = ({ ending = () => "succeeded", refuseEvenWithHeader = false } = {}) => {
      const host = hostFetch();
      const jobs = new Map();
      const polls = [];
      const f = async (url, init = {}) => {
        const u = new URL(url);
        const m = u.pathname.match(/^\/api\/jobs\/(\w+)$/);
        if (!m) {
          const ep = slowPricing.endpoints.find((e) => e.path === u.pathname);
          if (!ep) return host.f(url, init);
          return new Response("", { status: 402, headers: { "payment-required": enc({ x402Version: 2, accepts: [{ scheme: "exact", network: BASE, amount: String(Math.round(Number(ep.price.slice(1)) * 1e6)) }] }) } });
        }
        polls.push({ url: String(url), headers: init.headers || {} });
        const j = jobs.get(m[1]);
        if (!j) return new Response(JSON.stringify({ error: "job_not_found" }), { status: 404 });
        j.polls++;
        if (j.polls < 2) return new Response(JSON.stringify({ jobId: m[1], status: "working", state: "running", slug: j.slug, statusUrl: `/api/jobs/${m[1]}`, pollIntervalSeconds: 1 }), { status: 200, headers: { "retry-after": "1" } });
        const end = ending(j.slug);
        // Still pending to the buyer: the link stops answering, or forgets the job.
        if (end === "unreadable") return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
        if (end === "unknown") return new Response(JSON.stringify({ error: "job_not_found" }), { status: 404 });
        if (end === "succeeded") return new Response(JSON.stringify({ jobId: m[1], status: "completed", state: "succeeded", slug: j.slug, result: { httpStatus: 200, headers: { "payment-response": enc({ success: true, transaction: `tx-job-${j.slug}` }) }, body: { report: "done" } } }), { status: 200 });
        if (end === "failed") return new Response(JSON.stringify({ jobId: m[1], status: "failed", state: "failed", slug: j.slug, message: "The call ended with HTTP 500 and nothing was charged.", error: { httpStatus: 500, body: { error: "upstream_failed" } } }), { status: 200 });
        if (end === "failed-echo") return new Response(JSON.stringify({ jobId: m[1], status: "failed", state: "failed", slug: j.slug, message: `The call did not finish; see /api/jobs/${m[1]}.`, error: { httpStatus: 500, body: { error: "upstream_failed", statusUrl: `/api/jobs/${m[1]}`, jobId: m[1] } } }), { status: 200 });
        return new Response(JSON.stringify({ jobId: m[1], status: "failed", state: "failed", slug: j.slug, message: "The call did not finish.", error: { httpStatus: 504, message: "The run did not finish in time." } }), { status: 200 });
      };
      const answer = (path, n, init) => {
        if (!slowPaths.has(path)) return okAnswer();
        const prefer = String(init?.headers?.Prefer || "");
        if (refuseEvenWithHeader || !/respond-async/.test(prefer)) return refusal(path);
        const id = jobIdOf(n);
        jobs.set(id, { slug: path.split("/").pop(), polls: 0 });
        return new Response(JSON.stringify({ jobId: id, status: "working", state: "queued", statusUrl: `/api/jobs/${id}`, pollIntervalSeconds: 1 }), { status: 202, headers: { location: `/api/jobs/${id}`, "retry-after": "1", "preference-applied": "respond-async" } });
      };
      return { host: { f, reads: host.reads }, answer, polls, jobs };
    };
    const runSlow = async (only, server, extra = []) => {
      const dir = mkdtempSync(join(tmpdir(), "listing-slow-"));
      const outFile = join(dir, "pass.json");
      const r = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", only, "--out", outFile, ...extra], { env: ENV, cov: slowCov, host: server.host, answer: server.answer });
      return { ...r, records: JSON.parse(readFileSync(outFile, "utf8")).records };
    };

    const s1 = slowServer();
    const a = await runSlow("hash,research", s1);
    const research = a.buys.filter((b) => b.path === "/v1/research");
    const hashBuys = a.buys.filter((b) => b.path === "/api/hash");
    ok(a.code === 0, `a slow route marked async is bought through its job and the leg exits 0 (${a.code})${a.code ? `: ${a.out.slice(-300)}` : ""}`);
    ok(research.length === 1 && research[0].headers.Prefer === "respond-async", `the slow route's paid call carries Prefer: respond-async up front, one attempt (${research.map((b) => b.headers.Prefer).join()})`);
    ok(hashBuys.length === 1 && !Object.keys(hashBuys[0].headers).some((k) => k.toLowerCase() === "prefer"), "a route that is not slow sends no Prefer header");
    const rRec = a.records.find((x) => x.path === "/v1/research");
    ok(rRec.charged === true && rRec.tx === "tx-job-research" && rRec.status === 200 && JSON.stringify(rRec.job) === JSON.stringify({ state: "succeeded" }) && rRec.prefer === "respond-async" && rRec.chargeUnknown === false, `the record keeps the job's settlement tx, the charge, the job's state (never its id) and the header sent (${JSON.stringify({ tx: rRec.tx, job: rRec.job })})`);
    ok(s1.polls.length === 2 && s1.polls.every((p) => p.url === `${T}/api/jobs/${jobIdOf(2)}`), `the job link is polled on the target with the plain fetch, to its terminal state (${s1.polls.length} polls)`);
    ok(/OK\s+POST \/v1\/research\s.*tx tx-job-research\s+job succeeded/.test(a.out), "the OK line names the job's state");

    // Fallback: a slow route the catalog does not mark answers 400
    // respond_async_required before payment, and is sent once more with the
    // header its body names.
    const s2 = slowServer();
    const b = await runSlow("unmarked", s2);
    const un = b.buys.filter((x) => x.path === "/v1/unmarked");
    ok(b.code === 0 && un.length === 2 && !un[0].headers.Prefer && un[1].headers.Prefer === "respond-async", `a 400 respond_async_required is retried once with Prefer: respond-async (${un.map((x) => x.headers.Prefer || "none").join()})`);
    const uRec = b.records.find((x) => x.path === "/v1/unmarked");
    ok(uRec.charged === true && uRec.tx === "tx-job-unmarked" && uRec.attempts === 2, "...and the retried buy is recorded charged, with its tx");
    // Once only: a refusal that repeats with the header is not retried again.
    const s3 = slowServer({ refuseEvenWithHeader: true });
    const c = await runSlow("unmarked", s3);
    ok(c.code === 1 && c.buys.length === 2 && c.records[0].charged === false && /HTTP 400/.test(c.records[0].error), `the fallback happens once (${c.buys.length} attempts) and the buy is a failure`);
    const s3b = slowServer({ refuseEvenWithHeader: true });
    const c2 = await runSlow("research", s3b);
    ok(c2.code === 1 && c2.buys.length === 1, `a route that already sent the header gets no fallback retry (${c2.buys.length} attempts)`);
    // No other 4xx is retried.
    const d = await runLeg(["--registry", "bazaar", "--chain", "base", "--live", "--include-upstream", "--only", "hash"], { env: ENV, answer: () => new Response(JSON.stringify({ error: "invalid_input", prefer: "respond-async" }), { status: 400 }) });
    ok(d.code === 1 && d.buys.length === 1 && !d.buys[0].headers.Prefer, `a 400 that is not respond_async_required is not retried (${d.buys.length} attempts)`);

    // A job that ends failed is a failed buy, not OK, and is never retried.
    const s4 = slowServer({ ending: () => "failed" });
    const e = await runSlow("research", s4);
    const eRec = e.records[0];
    ok(e.code === 1 && e.buys.length === 1 && eRec.charged === false && eRec.tx === null && eRec.status === 500 && /^job failed: HTTP 500/.test(eRec.error) && eRec.chargeUnknown === false && /FAIL\s+POST \/v1\/research/.test(e.out) && !/OK\s+POST \/v1\/research/.test(e.out), `a failed job is recorded failed with the route's status, charge known (${eRec.error})`);
    const s5 = slowServer({ ending: () => "lost" });
    const g = await runSlow("research", s5);
    const cheap = await runSlow("slow-cheap", slowServer({ ending: () => "lost" }));
    ok(mayRetry({ slug: "slow-cheap", priceUsd: 0.01 }, 504) && cheap.code === 1 && cheap.buys.length === 1 && cheap.records[0].status === 504, `a failed job is never retried, even with a status a synchronous buy would retry on (${cheap.buys.length} attempts)`);
    ok(g.code === 1 && g.buys.length === 1 && g.records[0].charged === false && g.records[0].chargeUnknown === true && /^job failed: HTTP 504/.test(g.records[0].error), "a job that ended without the route's answer is failed with its charge unknown (held back by the memory)");

    // No job id or job link reaches the records file or the log, for a job
    // that finished (succeeded or failed, its answer echoing the link) or one
    // still pending to the buyer (its error names where to collect it).
    const leaks = (r) => {
      const text = `${JSON.stringify(r.records)}\n${r.out}`;
      return [...new Set([...r.buys.keys()].map((i) => jobIdOf(i + 1)))].filter((id) => text.includes(id)).concat(/\/api\/jobs\/(?!<redacted>)[^\s"'<>{]/.test(text) ? ["a /api/jobs/ link"] : []);
    };
    for (const [name, r] of [["succeeded", a], ["failed", e], ["lost", g]]) ok(!leaks(r).length, `a ${name} job leaves no job id or link in the records or the log (${leaks(r).join() || "none"})`);
    const echo = await runSlow("research", slowServer({ ending: () => "failed-echo" }));
    ok(echo.code === 1 && echo.records[0].status === 500 && /\/api\/jobs\/<redacted>/.test(echo.records[0].error) && /<redacted>/.test(echo.records[0].body) && !leaks(echo).length, `a failed job whose message and body echo its link is kept redacted (${echo.records[0].error}; ${leaks(echo).join() || "no leak"})`);
    for (const ending of ["unreadable", "unknown"]) {
      const p = await runSlow("research", slowServer({ ending: () => ending }));
      const rec = p.records[0];
      ok(p.code === 1 && rec.charged === false && rec.chargeUnknown === true && rec.job?.state === "running" && !("id" in rec.job) && /<redacted>/.test(rec.error) && /FAIL\s+POST \/v1\/research/.test(p.out), `a job still pending (link ${ending}) is a failure with its charge unknown, its state kept (${rec.error})`);
      ok(!leaks(p).length, `a pending job (link ${ending}) leaves no job id or link in the records or the log (${leaks(p).join() || "none"})`);
    }
  }

  // --- records are written after every attempt, so a cut-short run keeps them
  {
    const dir = mkdtempSync(join(tmpdir(), "listing-out-"));
    const outFile = join(dir, "pass-payai-base.json");
    let seenMidRun = null;
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--out", outFile], { env: ENV, answer: (p, n) => {
      if (n === 2) {
        seenMidRun = JSON.parse(readFileSync(outFile, "utf8"));
        throw new Error("The operation was aborted due to timeout");
      }
      return okAnswer();
    } });
    ok(!!seenMidRun && seenMidRun.records[0].charged === true && seenMidRun.records[0].path === "/api/hash" && seenMidRun.records[1].chargeUnknown === true, "the record file already holds the first buy, and the second as outcome unknown, while the second is in flight");
    const final = JSON.parse(readFileSync(outFile, "utf8"));
    ok(r.code === 1 && final.registry === "payai" && final.chain === "base" && final.records.length === 4 && final.records[1].chargeUnknown === true && final.records[1].charged === false && final.records[0].boughtAt, "the final file keeps the thrown attempt as outcome unknown, with registry, chain and boughtAt");
    ok(!existsSync(`${outFile}.tmp`), "no temp file is left behind");
    const again = loadPurchaseMemory(dir, { now: NOW });
    ok(again.bought.size === 4, "every attempted route of that run (charged or unknown) is in the next run's memory");
  }

  // --- the memory download: this repository's runs of the three workflows
  {
    const nowMs = Date.parse("2026-10-28T03:53:00Z");
    const art = (id, name, created, run = {}) => ({ id, name, created_at: created, expired: false, workflow_run: { id: 900 + id, repository_id: 1, head_repository_id: 1, head_branch: "main", ...run } });
    const listing = [
      art(1, "payai-listing-pass", "2026-10-21T14:53:17Z"),
      art(2, "listing-pass", "2026-10-27T04:00:00Z"),
      art(3, "mint-bazaar-rows", "2026-10-22T00:00:00Z"),
      art(4, "listing-pass", "2026-10-10T00:00:00Z"),
      { ...art(5, "listing-pass", "2026-10-27T00:00:00Z"), expired: true },
      art(6, "listing-pass", "2026-10-27T00:00:00Z", { head_repository_id: 2 }),
      art(7, "other", "2026-10-27T00:00:00Z"),
      art(8, "listing-pass", "2026-10-26T00:00:00Z", { head_branch: "claude/x" }),
      art(9, "listing-pass", "2026-10-27T05:00:00Z"),
    ];
    ok(pickArtifacts(listing, { now: nowMs }).map((a) => a.id).join() === "1,2,3,8,9", "only unexpired memory artifacts from this repository's runs in the last 14 days, any branch");
    ok(MEMORY_ARTIFACTS["payai-listing-pass"].join() === ".github/workflows/payai-listing.yml" && MEMORY_ARTIFACTS["mint-bazaar-rows"].join() === ".github/workflows/spend.yml,.github/workflows/mint-bazaar-rows.yml" && MEMORY_ARTIFACTS["listing-pass"].join() === ".github/workflows/spend.yml,.github/workflows/listing-pass.yml", "the three artifact names map to the workflows that upload them: spend.yml now, and the retired file while its runs are in the window");
    ok(existsSync(new URL("../.github/workflows/spend.yml", import.meta.url)) && !existsSync(new URL("../.github/workflows/listing-pass.yml", import.meta.url)) && !existsSync(new URL("../.github/workflows/mint-bazaar-rows.yml", import.meta.url)), "spend.yml is the live uploader; the retired workflow files are gone");
    const calls = [];
    const runPaths = { 901: ".github/workflows/payai-listing.yml", 902: ".github/workflows/listing-pass.yml", 903: ".github/workflows/mint-bazaar-rows.yml", 908: ".github/workflows/other.yml", 909: ".github/workflows/spend.yml" };
    const f = async (url, init = {}) => {
      const u = new URL(url);
      calls.push({ url: String(url), auth: !!init.headers?.Authorization, redirect: init.redirect });
      if (u.hostname === "blob.test") return new Response("zipbytes", { status: 200 });
      const m = u.pathname.match(/\/actions\/artifacts$/);
      if (m) return new Response(JSON.stringify({ artifacts: listing.filter((a) => a.name === u.searchParams.get("name")) }), { status: 200 });
      const run = u.pathname.match(/\/actions\/runs\/(\d+)$/);
      if (run) return new Response(JSON.stringify({ path: runPaths[run[1]] }), { status: 200 });
      const z = u.pathname.match(/\/artifacts\/(\d+)\/zip$/);
      if (z) return new Response(null, { status: 302, headers: { location: `https://blob.test/${z[1]}` } });
      return new Response("", { status: 404 });
    };
    const out = mkdtempSync(join(tmpdir(), "listing-dl-"));
    const unzipped = [];
    const kept = await fetchMemory({ repo: "o/r", token: "tok", outDir: out, now: nowMs, fetchImpl: f, unzip: (zip, dir) => { unzipped.push(dir); writeFileSync(join(dir, "pass.json"), "{}"); }, log: () => {} });
    ok(kept === 4 && unzipped.length === 4, `four artifacts kept (spend.yml and the retired files alike); the one whose run is another workflow is ignored (${kept})`);
    ok(calls.filter((c) => /actions\/artifacts\?name=/.test(c.url)).length === 3, "the artifacts are listed by each of the three names");
    ok(calls.filter((c) => isHost(c.url, "blob.test")).every((c) => !c.auth) && calls.filter((c) => /\/zip$/.test(c.url)).every((c) => c.redirect === "manual" && c.auth), "the zip is fetched with the token, the redirect target without it");
    let failed = false;
    try { await fetchMemory({ repo: "o/r", token: "tok", outDir: out, now: nowMs, fetchImpl: async () => new Response("", { status: 403 }), unzip: () => {}, log: () => {} }); } catch { failed = true; }
    ok(failed, "an API refusal is an error, so the job stops before the spending step");
  }

  // --- the Bazaar mint keeps records the listing pass reads back -------------
  {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json", "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0xmint" })).toString("base64") });
      res.end(JSON.stringify({ nonce: "5", nonceHex: "0x5" }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const dir = mkdtempSync(join(tmpdir(), "mint-out-"));
    const outFile = join(dir, "pass-mint.json");
    // A throwaway key: the stub never answers 402, so nothing is signed.
    const key = `0x${"11".repeat(32)}`;
    const script = fileURLToPath(new URL("./mint-bazaar-rows.js", import.meta.url));
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script, "--live", "--only", "chain-nonce", "--out", outFile], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: `http://127.0.0.1:${port}`, BURNER_KEY: key }, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.resume(); child.stderr.resume();
      child.on("exit", resolve);
    });
    server.close();
    const doc = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : null;
    ok(code === 0 && doc?.registry === "bazaar" && doc?.chain === "base" && doc.records.length === 1 && doc.records[0].charged === true && doc.records[0].path === "/api/chain/nonce" && doc.records[0].tx === "0xmint", `mint-bazaar-rows --out records each buy in the listing pass's shape (exit ${code})`);
    const memDir = mkdtempSync(join(tmpdir(), "mint-mem-"));
    writeFileSync(join(memDir, "pass-mint.json"), readFileSync(outFile));
    ok(loadPurchaseMemory(memDir).bought.has("bazaar base GET /api/chain/nonce"), "the listing pass's memory reads the mint record");
  }

  // --- purposeful inputs, and what came back kept for grading ----------------
  {
    let bad = 0;
    for (const doc of [[], { "report": {} }, { "POST /api/report": "x" }, { "POST /api/report": [] }]) { try { parseInputs(doc); } catch { bad++; } }
    ok(bad === 4, "an inputs file that is not a map of \"METHOD /path\" to objects is refused");
    const m = parseInputs({ "POST /api/report": { topic: "agents" } });
    ok(purposefulInputFor({ method: "POST", path: "/api/report" }, m)?.topic === "agents" && purposefulInputFor({ method: "POST", path: "/api/hash" }, m) === null && purposefulInputFor({ method: "POST", path: "/api/report" }, null) === null, "a route with an entry takes it; any other route keeps its example");

    const dir = mkdtempSync(join(tmpdir(), "listing-inputs-"));
    const inFile = join(dir, "inputs.json");
    writeFileSync(inFile, JSON.stringify({ "POST /api/report": { topic: "how agents pay for tools" }, "POST /api/execute-max": { task: "hash the word bazaar" } }));
    const outFile = join(dir, "pass-payai-base.json");
    const big = JSON.stringify({ report: "é".repeat(BODY_KEEP_BYTES) });
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--inputs", inFile, "--out", outFile], { env: ENV, answer: (p) => new Response(p === "/api/report" ? big : '{"ok":true}', { status: 200, headers: {
      "content-type": "application/json", "x-request-id": `req-${p}`, "x-agent402-model": "m-1", "openrouter-generation-id": "gen-9", "set-cookie": "s=1", "x-operator-token": "leak",
      "payment-response": enc({ success: true, transaction: `tx${p}`, network: BASE, payer: "0xburner" }),
    } }) });
    ok(r.code === 0 && /purposeful inputs: 2 route/.test(r.out), `the leg reads the inputs file (${r.code})`);
    const bodyOf = (p) => r.buys.find((b) => b.path === p)?.body;
    ok(JSON.parse(bodyOf("/api/report")).topic === "how agents pay for tools" && JSON.parse(bodyOf("/api/execute-max")).task === "hash the word bazaar", "a route with an entry is bought with its purposeful body");
    ok(JSON.parse(bodyOf("/api/hash") || "null") && !("topic" in JSON.parse(bodyOf("/api/hash"))), "a route without one keeps its published example");
    const doc = JSON.parse(readFileSync(outFile, "utf8"));
    const rep = doc.records.find((x) => x.path === "/api/report");
    ok(rep.input === "purposeful" && doc.records.find((x) => x.path === "/api/hash").input === "example", "each record says which input it was bought with");
    ok(rep.status === 200 && Number.isFinite(rep.latencyMs) && rep.latencyMs >= 0, "the record keeps the status and the latency");
    ok(rep.responseHeaders["x-request-id"] === "req-/api/report" && rep.responseHeaders["x-agent402-model"] === "m-1" && rep.responseHeaders["openrouter-generation-id"] === "gen-9", "the record keeps the request id and the model and generation headers");
    ok(rep.responseHeaders["payment-response"]?.transaction === "tx/api/report" && rep.responseHeaders["payment-response"]?.network === BASE && rep.responseHeaders["payment-response"]?.success === true, "the record keeps the decoded receipt: transaction and network");
    ok(!("set-cookie" in rep.responseHeaders) && !("x-operator-token" in rep.responseHeaders), "no other response header is kept");
    ok(rep.bodyTruncated === true && Buffer.byteLength(rep.body) <= BODY_KEEP_BYTES && rep.bodyBytes === Buffer.byteLength(big) && !rep.body.endsWith("�"), `the body is kept up to 20 KB, cut on a whole character (${Buffer.byteLength(rep.body)} bytes of ${rep.bodyBytes})`);
    ok(doc.records.find((x) => x.path === "/api/hash").body === '{"ok":true}' && doc.records.find((x) => x.path === "/api/hash").bodyTruncated === false, "a small body is kept whole");
    const raw = readFileSync(outFile, "utf8");
    ok(!/op-token|0xevmkey|X-Operator-Token|X-Agent402-Settle-Via|X-Heartbeat-Token/i.test(raw) && !raw.includes("leak"), "no request header, key or token is in the records");
    const badInputs = join(dir, "bad.json");
    writeFileSync(badInputs, "{ nope");
    const b = await runLeg(["--registry", "payai", "--chain", "base", "--live", "--include-upstream", "--inputs", badInputs], { env: ENV });
    ok(b.code === 2 && b.buys.length === 0 && b.built.length === 0, "an unreadable inputs file stops the leg before anything is bought");
    ok(keptBody(new Uint8Array([1, 2, 3]), "audio/mpeg").body === "<audio/mpeg, 3 bytes, not kept>", "a binary body is noted, not kept");
    ok(JSON.stringify(identifyingHeaders(new Headers({ "x-request-id": "a", authorization: "b", "x-api-key-model": "c" }))) === JSON.stringify({ "x-request-id": "a" }), "a header that names a key or authorization is never kept");
  }
  // Dry run spends nothing; a chain the pass cannot pay on is refused.
  {
    const r = await runLeg(["--registry", "payai", "--chain", "base", "--include-upstream"], { env: ENV });
    ok(r.code === 0 && r.buys.length === 0 && r.built.length === 0 && /DRY RUN/.test(r.out), "without --live nothing is bought");
    const poly = await runLeg(["--registry", "payai", "--chain", "polygon", "--live"], { env: ENV });
    ok(poly.code === 2 && poly.buys.length === 0, "a chain the pass has no signer for is refused");
    const reg = await runLeg(["--registry", "elsewhere", "--live"], { env: ENV });
    ok(reg.code === 2 && reg.buys.length === 0, "an unknown registry is refused");
  }
}

console.log(`test-registry-listing-pass: ${n} passed`);
