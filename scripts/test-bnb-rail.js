#!/usr/bin/env node
// BNB Chain (eip155:56) as a gated x402 exact rail, off unless BNB_RAIL=on.
// Its dollar tokens have 18 DECIMALS, unlike every other one we settle, so the
// first half drives every reader that turns base units into dollars, or
// dollars into base units, and expects the same dollars at 18 as at 6. The
// second half boots the paid server against stub facilitators (offline):
//  1. Off: no 402 offers it and no public surface names it, listed in
//     PAYMENT_NETWORKS or not.
//  2. On, and PayAI lists it: the accept is in the token at the exact price,
//     PayAI alone verifies and settles it, the sale is booked at that price,
//     and it carries no upto or channel accept.
//  3. On, and only another facilitator lists it, or PayAI does not answer, or
//     the token setting names none we know: not offered, the paywall intact.
//   node scripts/test-bnb-rail.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";

const BNB = "eip155:56", BASE_NET = "eip155:8453";
const PAYER = "0x00000000000000000000000000000000000000e1", TREASURY = "0x000000000000000000000000000000000000dEaD";
const E18 = 10n ** 18n;
let failed = 0;
const check = (cond, msg) => { if (cond) console.log(`ok - ${msg}`); else { failed++; console.log(`FAIL - ${msg}`); } };
const json = (res, s, o) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
const stub = (h) => createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch {} h(req, res, body); }); });
const word = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
const topic = (a) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const bnb = await import("../src/bnb-rail.js");
const { usd1: USD1, u: U, usdt: USDT } = bnb.BNB_TOKENS;

// --- the switch, the tables ---------------------------------------------------
{
  const rails = await import("../src/rails.js");
  const { NETWORKS } = await import("../src/payments.js");
  const { EVM_TOKEN_DOMAINS } = await import("../src/evm-usdc-domain.js");
  const { KNOWN_ASSETS } = await import("../client/known-assets.js");
  check(NETWORKS.bnb === BNB && rails.GATED_RAILS.some((r) => r.caip2 === BNB && r.chainId === 56) && !rails.RAILS.some((r) => r.caip2 === BNB) && rails.liveRails() === rails.RAILS, "BNB Chain is a gated rail, in no static list, and not live");
  check(!bnb.bnbRailEnabled({}) && !bnb.bnbRailEnabled({ BNB_RAIL: "yes", BNB_PAYMENT_TOKENS: "usd1" }) && bnb.bnbRailEnabled({ BNB_RAIL: "on", BNB_PAYMENT_TOKENS: "usd1" }) && !bnb.bnbRailEnabled({ BNB_RAIL: "on" }), "the switch is exactly `on`, with a token named");
  const set = (v) => { const e = { BNB_RAIL: "on", BNB_PAYMENT_TOKENS: v }; return bnb.bnbRailEnabled(e) ? [bnb.bnbToken(e).symbol, bnb.bnbPermit2Token(e)?.symbol || null].join() : "off"; };
  check(set("") === "off" && set("u") === "U," && set("usd1") === "USD1," && set("U, USDT") === "U,USDT" && set("usd1,usdt") === "USD1,USDT", "no token is offered by default; USD1 and USDT only when named, USDT after a token that needs no BNB");
  check(["usdc", "usdt", "usdt,u", "u,usd1", "u,usdt,usd1"].every((v) => set(v) === "off"), "any other setting turns the rail off");
  for (const t of Object.values(bnb.BNB_TOKENS)) {
    const d = EVM_TOKEN_DOMAINS.find((r) => r.network === BNB && r.asset === t.asset.toLowerCase());
    const k = KNOWN_ASSETS[BNB].find((r) => r.asset === t.asset);
    if (t.permit2) { check(!d && t.decimals === 18 && k?.decimals === 18 && k.permit2 === true && t === USDT, `${t.symbol}: 18 decimals, paid through Permit2 only, and the buyer packages' row agrees`); continue; }
    check(d?.name === t.name && d?.version === t.version && t.decimals === 18 && k?.decimals === 18 && k.name === t.name && k.version === t.version, `${t.symbol}: the EIP-712 domain the chain answered, 18 decimals, and the buyer packages' row agrees`);
  }
}

// --- every conversion at 18 decimals -------------------------------------------
{
  const { railDecimals, railUnitsToUsd, unitsToUsd } = await import("../src/rail-decimals.js");
  const { usdToBaseUnits } = await import("../src/base-units.js");
  check(railDecimals(BNB) === 18 && railDecimals(BASE_NET) === 6 && railDecimals("eip155:560") === 6 && railDecimals("stellar:pubnet") === 7 && railDecimals(null) === 6, "18 decimals on eip155:56 and no other EVM network");
  const prices = [0.001, 0.00391, 0.003, 0.1, 1, 3.301, 25, 99.99];
  check(prices.every((p) => railUnitsToUsd(String(usdToBaseUnits(p, 18)), BNB) === p && railUnitsToUsd(String(usdToBaseUnits(p, 6)), BASE_NET) === p), "price to base units and back is the same price at 18 and at 6");
  check([1, 1000, 3910, 25_000_000, 2 ** 40 + 1].every((n) => unitsToUsd(n, 6) === n / 1e6) && Number.isNaN(unitsToUsd("1.5", 6)), "a 6-decimal amount reads exactly as before");

  const header = (network, asset, value) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network, asset, amount: String(value), payTo: TREASURY }, payload: { signature: "0x11", authorization: { from: PAYER, to: TREASURY, value: String(value), validAfter: "0", validBefore: "9", nonce: word(1) } } })).toString("base64");
  const { paidPriceUsd, ticketPriceUsd } = await import("../src/paid-price.js");
  const h = header(BNB, USD1.asset, E18 / 1000n);
  check(paidPriceUsd({ basePriceUsd: 0.5, caip2: BNB, paymentHeader: h }) === 0.001, "the books and the refund ledger read the signed amount as $0.001");
  check(ticketPriceUsd({ basePriceUsd: 0.5, paymentHeader: h }) === 0.001, "a hang-up ticket holds $0.001");
  const { needsOf } = await import("../src/verify-hint.js");
  check(needsOf({ network: BNB, asset: USD1.asset, amount: String(E18 / 1000n) })?.usd === 0.001, "a refused buyer is told the call needs $0.001");

  const { logUsd, GATED_EVM, EVM } = await import("../src/revenue-live.js");
  check(logUsd({ data: word(E18 / 1000n) }, GATED_EVM.bnb) === 0.001 && logUsd({ data: word(1000) }, EVM.base) === 0.001 && logUsd({ data: "0x" }, EVM.base) === 0, "a transfer log is $0.001 in the live view and the revenue ledger, on either chain");
  check(!EVM.bnb, "no scan reads BNB Chain while it is not offered");
  const { chainScanConfig } = await import("../src/leaderboard.js");
  EVM.bnb = GATED_EVM.bnb;
  check(chainScanConfig("bnb") === null && chainScanConfig("polygon") !== null, "the seller board, which reads every transfer at 6 decimals, never scans it");
  delete EVM.bnb;

  const { acceptUsd } = await import("../client/known-assets.js");
  const a = { scheme: "exact", network: BNB, asset: USD1.asset, amount: String(E18 * 3n), extra: { name: USD1.name, version: USD1.version } };
  check(acceptUsd(a, 2) === 3 && acceptUsd({ ...a, amount: "3000000" }, 2) < 1e-9 && acceptUsd({ ...a, extra: { name: "USD Coin", version: "2" } }, 2) === null, "a buyer's cap prices $3 as $3, and refuses another token's signing domain");

  process.env.MPP_CHALLENGE_NETWORKS = "all";
  const { challengeHeaderFromPaymentRequired } = await import("../src/mpp-shim.js");
  const { Challenge } = await import("mppx");
  const pr = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "https://x.test/a" }, accepts: [{ ...a, payTo: TREASURY, maxTimeoutSeconds: 300 }, { scheme: "exact", network: BASE_NET, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo: TREASURY, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] })).toString("base64");
  const ch = Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": challengeHeaderFromPaymentRequired(pr, { secretKey: "k", realm: "x.test" }) || "" }));
  check(JSON.stringify(ch.map((c) => [c.request.methodDetails.chainId, c.request.methodDetails.decimals])) === "[[56,18],[8453,6]]", "an MPP evm challenge names 18 decimals for it and 6 for Base");
  check(challengeHeaderFromPaymentRequired(Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "https://x.test/a" }, accepts: [{ ...a, asset: USDT.asset, payTo: TREASURY, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } }] })).toString("base64"), { secretKey: "k", realm: "x.test" }) === null, "a Permit2 accept gets no MPP evm challenge");
  delete process.env.MPP_CHALLENGE_NETWORKS;

  const { cappedResendVerdict } = await import("../src/settle-deadlines.js");
  let booked = null;
  await cappedResendVerdict({ network: BNB, asset: USD1.asset, payTo: TREASURY, amount: String(E18 / 1000n), from: PAYER, nonce: word(5), seenAt: 1 }, {
    ledgerShared: true, prove: async () => ({ proven: true, transaction: word(9) }), claimTx: async () => ({ claimed: true }), book: async (b) => { booked = b; },
  });
  check(booked?.priceUsd === 0.001, `a cut settle served on its resend is booked at $0.001 (${booked?.priceUsd})`);

  // Refunds: the proof of the inbound transfer, then the amount repaid.
  const { verifyInboundPayment } = await import("../src/payment-verify.js");
  const TX = word(0xabc);
  const chain = (units) => async (_url, init) => {
    const q = JSON.parse(init.body);
    const result = q.method === "eth_call" ? word(18) : { status: "0x1", transactionHash: TX, logs: [{ address: USD1.asset, topics: [TRANSFER, topic(PAYER), topic(TREASURY)], data: word(units) }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const proof = (units) => verifyInboundPayment({ network: BNB, payer: PAYER, amountUsd: 0.001, tx: TX, createdAt: Date.now(), acceptsFor: () => ({ asset: USD1.asset, payTo: TREASURY }), rpcFor: () => "http://rpc.test", payToSetFor: () => [TREASURY], fetchImpl: chain(units) });
  const good = await proof(E18 / 1000n), short = await proof(1000n);
  check(good.verified === true && short.verified === false, `a refund is proven by a 0.001-token transfer and not by 1,000 base units (${good.reason || "ok"}; ${short.reason})`);
  process.env.AGENT402_OPERATOR_TOKEN ||= "test-operator-token";
  const rr = await import("./refund-run.js");
  const prep = await rr.prepareEvm({ id: 1, network: BNB, payer: PAYER, priceUsd: 0.00391, evidence: TX }, { asset: USD1.asset }, { clientFor: async () => ({ account: { address: TREASURY }, client: { readContract: async () => 18, estimateGas: async () => 60_000n, estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }), getBalance: async () => E18 } }) });
  check(prep.amount === 3_910_000_000_000_000n && rr.normalizeNetwork("bnb") === BNB, `a $0.00391 debt repays exactly 0.00391 of the token (${prep.amount})`);

  // Paid in a token that is no longer (or never) the first one offered.
  const inOther = async (asset) => ({ verified: asset === USDT.asset });
  const found = await rr.withBnbProof({ network: BNB }, { verified: false, reason: "x" }, { liveAsset: U.asset, verify: inOther });
  const none = await rr.withBnbProof({ network: BNB }, { verified: false, reason: "x" }, { liveAsset: U.asset, verify: async () => ({ verified: false }) });
  const other = await rr.withBnbProof({ network: BASE_NET }, { verified: false }, { verify: inOther });
  check(found.verified && found.bnbAsset === USDT.asset && none.reason === "x" && !other.verified, "a row paid in USDT is proven and repaid in USDT; unproven stays held; no other chain is read this way");

  const { erc20BalanceUsd } = await import("./paid-canary.js");
  const rpc = stub((q, r) => json(r, 200, { jsonrpc: "2.0", id: 1, result: word(2n * E18) }));
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  const rpcs = [`http://127.0.0.1:${rpc.address().port}`];
  check(await erc20BalanceUsd(PAYER, { token: USD1.asset, rpcs, decimals: 18 }) === 2, "the canary's funding read is $2 for two tokens");
  rpc.close();
}

// --- buyers: a Permit2 payment only on opt-in, an approval never -------------------
{
  const { x402Client } = await import("@x402/core/client");
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { guardSigning, KNOWN_ASSETS } = await import("../client/known-assets.js");
  const pay = { scheme: "exact", network: BNB, payTo: TREASURY, amount: String(E18 / 1000n), maxTimeoutSeconds: 300 };
  const usdt = { ...pay, asset: USDT.asset, extra: { assetTransferMethod: "permit2" } };
  const u = { ...pay, asset: U.asset, extra: { name: U.name, version: U.version } };
  const usdcP2 = { ...pay, network: BASE_NET, asset: KNOWN_ASSETS[BASE_NET][0].asset, amount: "1000", extra: { assetTransferMethod: "permit2" } };
  const sign = async (accepts, opts = {}, extensions) => {
    const account = privateKeyToAccount(word(7)); // a throwaway key: nothing is sent
    let signed = 0;
    const client = new x402Client();
    client.setSpendControls?.(false);
    guardSigning(client, { allowance: () => 1, ...opts });
    registerExactEvmScheme(client, { signer: { address: account.address, signTypedData: (m) => { signed++; return account.signTypedData(m); }, signTransaction: () => { signed += 100; return "0x"; } } });
    try { const p = await client.createPaymentPayload({ x402Version: 2, resource: { url: "https://x.test/a" }, accepts, ...(extensions ? { extensions } : {}) }); return { p: p.payload, signed }; } catch (e) { return { why: String(e.message), signed }; }
  };
  const off = await sign([usdt]), offBase = await sign([usdcP2]), both = await sign([usdt, u]), on = await sign([usdt], { permit2: true });
  check(off.signed === 0 && /one-time token approval/.test(off.why) && /BNB for USDT/.test(off.why), `by default a USDT payment is not signed, and the refusal names the approval and BNB (${off.why?.slice(0, 80)})`);
  check(offBase.signed === 0 && !offBase.p, "nor any other token's Permit2 payment");
  check(both.p?.authorization && !both.p.permit2Authorization && both.signed === 1, "beside U, U is signed whatever the order");
  check(on.p?.permit2Authorization?.permitted.amount === usdt.amount && on.signed === 1, "on opt-in the Permit2 payment is signed, and nothing else");
  for (const k of ["erc20ApprovalGasSponsoring", "eip2612GasSponsoring"]) { const r = await sign([usdt], { permit2: true }, { [k]: { info: {} } }); check(r.signed === 0 && !r.p, `opt-in or not, a seller asking for an approval signature (${k}) gets none`); }
  const { dropsBnbAccepts, LAST_VERSION_WITHOUT_BNB } = await import("../src/bnb-buyer-versions.js");
  const { readdirSync, existsSync } = await import("node:fs");
  const root = new URL("../", import.meta.url);
  const dirs = ["client", "mcp", "openclaw", ...readdirSync(new URL("adapters/", root)).map((d) => `adapters/${d}`)].filter((d) => existsSync(new URL(`${d}/known-assets.js`, root)));
  const names = dirs.map((d) => JSON.parse(readFileSync(new URL(`${d}/package.json`, root), "utf8")).name);
  check(dirs.length === 7 && names.every((n) => Object.hasOwn(LAST_VERSION_WITHOUT_BNB, n)), "every package that ships the table is on the list of releases that predate it");
  check(dropsBnbAccepts("my-app/1.0 agent402-client/0.13.1") && dropsBnbAccepts("agent402-client/0.9.12") && dropsBnbAccepts("agent402-an-earlier-name/0.2.0") && !dropsBnbAccepts("agent402-function-calling/0.1.0 agent402-client/0.13.2") && !dropsBnbAccepts("agent402-client/0.13.2") && !dropsBnbAccepts("agent402-client/1.0.0") && !dropsBnbAccepts("node") && !dropsBnbAccepts(undefined), "an older buyer package is known by its User-Agent; anyone else is not");
}

// --- the paid server ------------------------------------------------------------
const SURFACES = ["/llms.txt", "/llms-full.txt", "/.well-known/x402", "/api/pricing", "/openapi.json", "/pricing", "/how-to-pay", "/api/rails", "/status", "/revenue", "/privacy", "/terms", "/sitemap.xml", "/"];
const OPERATOR = "bnb-rail-operator-token-0000000000000000";
async function boot({ rail = "on", networks = "base,polygon", payai = true, payaiUp = true, extraEnv = {} } = {}) {
  const st = { cdp: { settles: 0, verifies: 0 }, payai: { settles: 0, verifies: 0, last: null } };
  // Each lists upto and batch-settlement on BNB Chain too: neither may be offered.
  const fac = (name, nets, up = true) => stub((q, r, b) => {
    if (q.url === "/supported") return up ? json(r, 200, { kinds: nets.flatMap((network) => ["exact", ...(network === BNB ? ["upto", "batch-settlement"] : [])].map((scheme) => ({ x402Version: 2, scheme, network }))), extensions: [], signers: {} }) : json(r, 503, {});
    const inner = b?.paymentPayload?.payload, payer = inner?.authorization?.from || inner?.permit2Authorization?.from;
    if (q.url === "/verify") { st[name].verifies++; return json(r, 200, { isValid: true, payer }); }
    if (q.url === "/settle") { st[name].settles++; st[name].last = b.paymentRequirements; return json(r, 200, { success: true, transaction: word(0x5600 + st[name].settles), network: b.paymentRequirements.network, payer }); }
    return json(r, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
  });
  const servers = [fac("cdp", [BASE_NET, "eip155:137", BNB]), fac("payai", [BASE_NET, "eip155:137", ...(payai ? [BNB] : [])], payaiUp)];
  await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [CDP, PAYAI] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
  const srv = await bootServer({ stores: "bnb-rail", args: ["--import", "./scripts/lib/loopback-only-preload.js"], timeoutMs: 80_000, env: {
    FREE_MODE: "", NODE_ENV: "test", WALLET_ADDRESS: TREASURY, NETWORK: "base", PAYMENT_NETWORKS: networks, BNB_RAIL: rail, BNB_PAYMENT_TOKENS: "u",
    CDP_FACILITATOR_URL: CDP, PAYAI_FACILITATOR_URL: PAYAI, FACILITATOR_URL: CDP, AGENT402_BASE_RPC: `${CDP}/rpc`, EVM_RPC_56: `${CDP}/rpc`,
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", SOLVADOR_KEY: "", STATE_DATABASE_URL: "", REDIS_URL: "", ALCHEMY_API_KEY: "",
    NETWORK_PRICE_FLOORS: "", NETWORK_PRICE_PREMIUMS: "", PAYMENT_SETTLE_FALLBACK: "true", FACILITATOR_GAS_CHECK: "off", STATS_ALLOW_EPHEMERAL: "true", AGENT402_OPERATOR_TOKEN: OPERATOR, INFLIGHT_COVER: "off",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", REVENUE_LEDGER: "off", ...extraEnv } });
  const get = async (path, headers = {}) => { const r = await fetch(`${srv.url}${path}`, { headers }); return { status: r.status, text: await r.text() }; };
  const body = JSON.stringify({ text: "bnb" });
  const r402 = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  const h = r402.headers.get("payment-required");
  const accepts = h ? JSON.parse(Buffer.from(h, "base64").toString()).accepts : [];
  const pay = async (accepted) => {
    const cred = Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: word(0x56) } } })).toString("base64");
    const r = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "payment-signature": cred }, body });
    return { status: r.status, text: await r.text() };
  };
  const payPermit2 = async (accepted) => {
    const p2 = { from: PAYER, permitted: { token: accepted.asset, amount: accepted.amount }, spender: "0x402085c248EeA27D92E8b30b2C58ed07f9E20001", nonce: "77", deadline: "9999999999", witness: { to: accepted.payTo, validAfter: "0" } };
    const cred = Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { signature: "0x" + "11".repeat(65), permit2Authorization: p2 } })).toString("base64");
    const r = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "payment-signature": cred }, body });
    await r.text(); await new Promise((x) => setTimeout(x, 1000));
    return { status: r.status };
  };
  // Every paid route's BNB Chain accepts and header bytes, read unpaid.
  const sweep = async () => {
    const queue = JSON.parse((await get("/api/pricing")).text).endpoints, rows = [];
    await Promise.all(Array.from({ length: 12 }, async () => {
      for (let e = queue.pop(); e; e = queue.pop()) {
        const r = await fetch(`${srv.url}${e.path}`, { method: e.method, headers: { "Content-Type": "application/json" }, ...(e.method === "POST" ? { body: "{}" } : {}) });
        const p = r.headers.get("payment-required"); let bytes = 20;
        r.headers.forEach((v, k) => { bytes += k.length + v.length + 4; });
        await r.text();
        if (p) rows.push({ slug: e.slug, bytes, tokens: JSON.parse(Buffer.from(p, "base64").toString()).accepts.filter((a) => a.network === BNB).map((a) => a.asset) });
      }
    }));
    return rows;
  };
  const offerTo = async (ua) => JSON.parse(Buffer.from((await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": ua }, body })).headers.get("payment-required"), "base64").toString()).accepts;
  return { st, srv, get, sweep, offerTo, status: r402.status, accepts, pay, payPermit2, stop: () => { srv.child.kill("SIGKILL"); for (const s of servers) s.close(); } };
}
const named = /BNB (Smart )?Chain|eip155:56(?!\d)|"bnb"|\/bnb\b|\bUSD1\b|USDT on BNB/;

for (const [label, opts] of [["off", { rail: "" }], ["off, listed in PAYMENT_NETWORKS", { rail: "off", networks: "base,polygon,bnb" }]]) {
  const b = await boot(opts);
  try {
    check(b.status === 402 && b.accepts.some((a) => a.network === BASE_NET) && !b.accepts.some((a) => a.network === BNB), `${label}: the 402 stands and does not offer it`);
    for (const p of SURFACES) { const r = await b.get(p); const m = named.exec(r.text); check(r.status < 500 && !m, `${label}: ${p} does not name it${m ? ` (${r.text.slice(Math.max(0, m.index - 60), m.index + 40)})` : ""}`); }
    check((await b.get("/bnb")).status === 404, `${label}: /bnb is no page`);
  } finally { b.stop(); }
}
{
  const b = await boot({ extraEnv: { X402_UPTO_NETWORKS: `all`, X402_BATCH_SETTLEMENT_NETWORKS: BNB, X402_BATCH_SETTLEMENT_STORE: "memory" } });
  const before = failed;
  try {
    const mine = b.accepts.filter((a) => a.network === BNB), a = mine[0];
    const base = b.accepts.find((x) => x.network === BASE_NET && x.scheme === "exact");
    check(mine.length === 1 && a.scheme === "exact" && a.asset === U.asset && a.extra?.name === U.name && a.extra?.version === U.version && a.payTo === TREASURY, `on: one exact accept in ${U.symbol}, its own signing domain, to the treasury, and no upto or channel accept (${mine.map((x) => x.scheme)})`);
    check(!!a && BigInt(a.amount) === BigInt(base.amount) * 10n ** 12n, `on: the amount is Base's price at 18 decimals (${a?.amount} vs ${base?.amount})`);
    check(!!a && JSON.stringify({ ...a, amount: "9".repeat(21) }).length + 1 <= bnb.bnbAcceptJsonBytes(U), "on: the accept fits the bytes a route's budget is charged for it");
    const paid = a ? await b.pay(a) : {};
    check(paid.status === 200 && b.st.payai.settles === 1 && b.st.payai.verifies === 1 && b.st.payai.last.amount === a.amount && b.st.cdp.settles + b.st.cdp.verifies === 0, `on: PayAI verifies and settles exactly that amount; the facilitator tried first on Base, which also lists it, is never asked (${paid.status})`);
    await new Promise((r) => setTimeout(r, 1000)); // the sale is written after the answer
    const tools = JSON.parse((await b.get("/__operator/sales-by-tool.json", { "x-operator-token": OPERATOR })).text);
    const sold = tools.rows?.find((t) => t.slug === "hash");
    check(sold?.sales === 1 && sold.revenueUsd === Number(base.amount) / 1e6, `on: the sale is booked at the price paid, $${Number(base.amount) / 1e6} (${JSON.stringify(sold)})`);
    for (const p of SURFACES) { const r = await b.get(p); check(r.status < 500, `on: ${p} renders (${r.status})`); }
    const page = await b.get("/bnb");
    check(page.status === 200 && page.text.includes(BNB) && page.text.includes("18 decimals: 1000000000000000 = $0.001") && !page.text.includes('"amount"</span>: "1000"'), `on: /bnb serves, with its sample amount at 18 decimals (${page.status}; ${page.text.match(/.{60}decimals: .{40}/)?.[0]})`);
    check(/"network":"bnb"/.test((await b.get("/api/rails")).text) && !/USDT/.test((await b.get("/api/rails")).text) && (await b.get("/status")).text.includes("BNB Chain"), "on: /api/rails and /status carry the rail");
  } finally { if (failed > before) console.log(b.srv.log().slice(-2500)); b.stop(); }
}
{
  // U and USDT together: U first, USDT only where both fit, never a wider 402.
  const widest = async (opts) => { const b = await boot(opts); try { return { b, rows: await b.sweep(), old: await b.offerTo("agent402-client/0.13.1"), accepts: b.accepts, pay: b.accepts.find((a) => a.asset === USDT.asset) ? await b.payPermit2(b.accepts.find((a) => a.asset === USDT.asset)) : null, rails: (await b.get("/api/rails")).text, sales: JSON.parse((await b.get("/__operator/sales-by-tool.json", { "x-operator-token": OPERATOR })).text) }; } finally { b.stop(); } };
  const off = await widest({ rail: "" }), one = await widest({}), two = await widest({ extraEnv: { BNB_PAYMENT_TOKENS: "u,usdt" } });
  const max = (r) => Math.max(...r.rows.map((x) => x.bytes));
  const has = (r, ...assets) => r.rows.filter((x) => x.tokens.join() === assets.join()).length;
  check(has(off) === off.rows.length && has(one, U.asset) > 0 && has(one) > 0 && has(one, U.asset) + has(one) === one.rows.length, `U alone: on ${has(one, U.asset)} of ${one.rows.length} routes, the ones it fits beside`);
  check(has(two, U.asset, USDT.asset) > 0 && has(two, U.asset) > 0 && has(two, U.asset, USDT.asset) + has(two, U.asset) === has(one, U.asset) && has(two) === has(one), `u,usdt: U first with USDT after it on ${has(two, U.asset, USDT.asset)} routes, U alone on ${has(two, U.asset)} where both do not fit, and no route loses U`);
  check(max(one) <= max(off) && max(two) <= max(off), `the widest 402 grows by nothing (${max(off)} header bytes off, ${max(one)} with U, ${max(two)} with both)`);
  check([one, two].every((r) => !r.old.some((a) => a.network === BNB) && r.old.some((a) => a.network === BASE_NET)), "an older buyer package is offered the other chains only");
  const t = two.accepts.find((a) => a.asset === USDT.asset), first = two.accepts.find((a) => a.asset === U.asset);
  check(!!t && t.amount === first.amount && JSON.stringify(t.extra) === '{"assetTransferMethod":"permit2"}' && two.accepts.indexOf(t) > two.accepts.indexOf(first), `the USDT accept is the same amount, marked Permit2, after U (${JSON.stringify(t?.extra)})`);
  check(two.pay?.status === 200 && two.b.st.payai.settles === 1 && two.b.st.payai.last.asset === USDT.asset && two.b.st.cdp.settles === 0, `a USDT payment is settled by PayAI, once (${two.pay?.status})`);
  check(two.sales.rows?.find((x) => x.slug === "hash")?.revenueUsd === 0.001, "and booked at $0.001");
  check(/"alsoAccepts":\["USDT"\]/.test(two.rails), "/api/rails names USDT only while it is offered");
}
for (const [label, opts, why] of [
  ["only another facilitator lists it", { payai: false }, /dropping eip155:56/],
  ["PayAI does not answer", { payaiUp: false }, /dropping eip155:56/],
  ["a single-network server", { networks: "base" }, null],
  ["an unknown token", { extraEnv: { BNB_PAYMENT_TOKENS: "usdc" } }, /BNB_PAYMENT_TOKENS must be/],
]) {
  const b = await boot(opts);
  try { check(b.status === 402 && b.accepts.some((a) => a.network === BASE_NET) && !b.accepts.some((a) => a.network === BNB) && (!why || why.test(b.srv.log())), `on, ${label}: not offered, Base still is${why ? ", and the boot says why" : ""}`); }
  finally { b.stop(); }
}

// --- the scheduled checks read the same switch ------------------------------------
{
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  check(read(".github/workflows/paid-canary.yml").includes("CANARY_BNB: ${{ vars.BNB_RAIL == 'on' }}") && read(".github/workflows/heartbeat.yml").split("BNB_RAIL_INTENDED: ${{ vars.BNB_RAIL == 'on' }}").length === 3, "the paid canary's leg and the heartbeat's rails check follow the BNB_RAIL repo variable");
  const { railRecovered } = await import("./lib/rail-recovered.js");
  const answer = (...nets) => ({ ok: true, status: 200, body: { kinds: nets.map((network) => ({ scheme: "exact", network })) } });
  check(railRecovered("bnb", answer(BASE_NET, BNB)) && !railRecovered("bnb", answer(BASE_NET)), "the rail self-heal restarts for it only when its facilitator lists it");
  check(/,eip155:56,/.test(read("scripts/heartbeat-probe.sh")), "the heartbeat matches eip155:56 whole");
}
console.log(`test-bnb-rail: ${failed ? `FAILED (${failed})` : "all passed"}`);
process.exit(failed ? 1 : 0);
