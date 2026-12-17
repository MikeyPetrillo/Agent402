#!/usr/bin/env node
// The tailored 402 (src/network-hint.js): a request that names its wallet's
// network in X-Agent402-Network gets a 402 that leads with that network's
// accepts, and one the accepts cap would cut is offered to it. Live rails only.
//
//   1. Offline: the header read (bounded, garbage ignored), the hint resolved
//      against the networks a route announces (rail keys, CAIP-2 ids; retired
//      and switched-off rails never), the pure tailoring (lead, a cut accept
//      back, the byte budget, the output schema moved), and the per-request
//      seam (no hint = the route's own options array, the same object).
//   2. A paid-mode boot on seven EVM rails with the cap lowered to five by its
//      test seam (ACCEPTS_CAP_TEST_MAX), so Celo and Ink are cut from the
//      standard 402, against a stub facilitator that verifies and settles:
//      no hint, garbage and retired hints = the standard 402 byte for byte;
//      a hint for a cut rail offers it first; every 402 varies on the hint
//      header; the tailored 402 keeps the listing extensions, fits the
//      standard header's size and carries a signed offer that verifies; a
//      payment on the cut rail is verified and served with the hint and
//      without it (the paid retry reads its own network); a payment on a
//      retired rail reaches no facilitator, as before.
//
//   node scripts/test-tailored-402.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const hint = await import("../src/network-hint.js");
const { NETWORK_HINT_HEADER, NETWORK_HINT_MAX_CHARS, networkHintRaw, resolveNetworkHint, tailorAccepts, tagTailorSource, tailoredOptionsFor, installNetworkHintTailor, paymentNetworkOf } = hint;
const { RAILS, RETIRED_RAILS, GATED_RAILS } = await import("../src/rails.js");
const { MAX_ACCEPTS_PER_402 } = await import("../src/accepts-cap.js");
const { NETWORK_HINT_VARY, mergeVary, COMPACT_VARY } = await import("../src/payment-required-compact.js");
const { loadOfferKeys, verifyOffer } = await import("../src/offer-signing.js");

const BASE = "eip155:8453", POLY = "eip155:137", CELO = "eip155:42220", INK = "eip155:57073", ARB = "eip155:42161";
const SOL = RAILS.find((r) => r.caip2.startsWith("solana:")).caip2;
const req = (v, extra = {}) => ({ headers: { ...(v === undefined ? {} : { [NETWORK_HINT_HEADER.toLowerCase()]: v }), ...extra } });

// ---- 1. offline --------------------------------------------------------------
{
  ok(NETWORK_HINT_HEADER === "X-Agent402-Network" && NETWORK_HINT_VARY.includes(NETWORK_HINT_HEADER) && !COMPACT_VARY.includes(NETWORK_HINT_HEADER), "the header name, and it is its own Vary token beside the compact ones");
  ok(networkHintRaw(req("eip155:42220")) === "eip155:42220" && networkHintRaw(req("  celo ")) === "celo" && networkHintRaw(req(["base", "celo"])) === "base", "a hint is read trimmed, the first value of a repeated header");
  const garbage = [undefined, "", "   ", "x".repeat(NETWORK_HINT_MAX_CHARS + 1), "a".repeat(100_000), "base;q=1", "base,celo", "eip155:8453 extra", "<script>", "é", "\u0000base", 42, null, {}, "../etc"];
  ok(garbage.every((v) => networkHintRaw(req(v)) === null), "absent, empty, overlong, multi-entry, non-string and odd-character hints read as none");
  const t0 = oursMs(); // our own time, not the host's queue (scripts/test-wall-clock-timing.js)
  for (let i = 0; i < 200; i++) networkHintRaw(req(`${"a:".repeat(40_000)}!`));
  ok(oursMs() - t0 < 200, "a hostile header value is refused in bounded time (length checked before any character)");

  const offered = new Set([BASE, POLY, CELO, SOL]);
  ok(resolveNetworkHint("celo", offered) === CELO && resolveNetworkHint("CELO", offered) === CELO && resolveNetworkHint(CELO, offered) === CELO && resolveNetworkHint("EIP155:42220", offered) === CELO, "a rail key or a CAIP-2 id names a network the route offers (key and namespace without case)");
  ok(resolveNetworkHint(SOL, offered) === SOL && resolveNetworkHint(SOL.toUpperCase(), offered) === null && resolveNetworkHint("solana", offered) === SOL, "a CAIP-2 reference is exact (base58 keeps its case)");
  const retired = RETIRED_RAILS.flatMap((r) => [r.caip2, r.key || r.name.toLowerCase()]);
  ok(retired.length >= 6 && retired.every((h) => resolveNetworkHint(h, offered) === null), `retired rails resolve to nothing (${retired.join(", ")})`);
  const withRetiredIds = new Set([...offered, ...RETIRED_RAILS.map((r) => r.caip2)]);
  ok(RETIRED_RAILS.every((r) => resolveNetworkHint(r.key || r.name.toLowerCase(), withRetiredIds) === null), "a retired rail's key names nothing even beside its id (no key maps to a retired rail)");
  ok(resolveNetworkHint("arbitrum", offered) === null && resolveNetworkHint(ARB, offered) === null, "a live rail the route does not offer resolves to nothing");
  ok(GATED_RAILS.every((r) => resolveNetworkHint(r.caip2, offered) === null), "a gated rail that is off (not in the route's list) resolves to nothing");

  const a = (network, scheme = "exact", extra) => ({ scheme, network, payTo: "0xabc", price: "$0.01", ...(extra ? { extra } : {}) });
  const announced = [a(BASE), a(POLY), a(ARB), a(CELO), a(INK), a(BASE, "upto")];
  const standard = announced.slice(0, 3).map((x, i) => (i === 0 ? { ...x, outputSchema: { type: "object" } } : x));
  const t = tailorAccepts(standard, announced, CELO);
  ok(t[0].network === CELO && t.some((x) => x.network === BASE), `a cut network comes back first (${t.map((x) => x.network).join(" ")})`);
  ok(t[0].outputSchema && t.filter((x) => x.outputSchema).length === 1, "the output schema moves to the tailored first accept, one copy");
  ok(JSON.stringify(t).length <= JSON.stringify(standard).length && t.length <= standard.length, "the tailored list is no larger than the standard one (the tail gives way)");
  ok(tailorAccepts(standard, announced.slice(0, 5), BASE) === standard, "a network that already leads with every accept it announces: the standard list itself");
  const baseUpto = tailorAccepts(standard, announced, BASE);
  ok(baseUpto !== standard && baseUpto[0].network === BASE && baseUpto[1].network === BASE && baseUpto[1].scheme === "upto", "a leading network with an accept the cap cut gets that accept back beside it");
  ok(tailorAccepts(standard, announced, "eip155:10") === standard, "a network with no accept: the standard list itself");
  const lead = tailorAccepts(standard, announced, POLY);
  ok(lead[0].network === POLY && lead.length === standard.length && new Set(lead.map((x) => x.network)).size === new Set(standard.map((x) => x.network)).size, "a network the standard list carries leads, same set");

  const routeOpts = tagTailorSource([...standard], () => announced);
  ok(tailoredOptionsFor(routeOpts, req(undefined)) === routeOpts, "no hint: the route's own options array, the same object");
  ok(["", "garbage!", "optimism", "eip155:10", "avalanche", "sei", "x".repeat(500)].every((v) => tailoredOptionsFor(routeOpts, req(v)) === routeOpts), "garbage and retired hints: the same object");
  const r1 = req("celo");
  const got = tailoredOptionsFor(routeOpts, r1);
  ok(got !== routeOpts && got[0].network === CELO && r1.__a402NetworkHint === CELO && tailoredOptionsFor(routeOpts, req("celo")) === got, "a hint for a cut rail: the tailored list, memoized per route array");
  const untagged = [...standard];
  ok(tailoredOptionsFor(untagged, req("celo")) === untagged, "an untagged options array is never tailored");
  // The paid retry: the payment's own network is read only for a cut one.
  const pay = (network) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network }, payload: {} })).toString("base64");
  ok(paymentNetworkOf(req(undefined, { "payment-signature": pay(CELO) })) === CELO && paymentNetworkOf(req(undefined, { "payment-signature": "%%%" })) === null && paymentNetworkOf(req(undefined, { "payment-signature": "A".repeat(40_000) })) === null, "a payment's network is read bounded, garbage as none");
  const paidCut = req(undefined, { "payment-signature": pay(CELO) });
  ok(tailoredOptionsFor(routeOpts, paidCut)[0].network === CELO, "a paid retry with no hint, paying on a cut rail, is matched against the tailored list");
  ok(tailoredOptionsFor(routeOpts, req(undefined, { "payment-signature": pay(POLY) })) === routeOpts && tailoredOptionsFor(routeOpts, req(undefined, { "payment-signature": pay("eip155:10") })) === routeOpts, "a paid retry on a network the standard list carries, or on a retired one: the same object");

  class Fake { async buildPaymentRequirementsFromOptions(opts) { return opts; } }
  ok(installNetworkHintTailor(Fake) === true && installNetworkHintTailor(Fake) === false, "the seam installs once");
  const seen = await new Fake().buildPaymentRequirementsFromOptions(routeOpts, { adapter: { req: req("celo") } });
  ok(seen[0].network === CELO && (await new Fake().buildPaymentRequirementsFromOptions(routeOpts, { adapter: { req: req(undefined) } })) === routeOpts, "the installed seam tailors on a hint and passes the same array otherwise");
  ok(mergeVary(mergeVary("Origin"), NETWORK_HINT_VARY).split(", ").includes(NETWORK_HINT_HEADER), "the hint joins Vary");
}

// ---- 2. a paid-mode boot -----------------------------------------------------
const EVM7 = [BASE, POLY, ARB, "eip155:143", "eip155:4663", CELO, INK];
const CAP = 5;
const verifies = [];
let settles = 0;
const stub = createServer((r, res) => {
  let body = ""; r.on("data", (c) => (body += c)); r.on("end", () => {
    const reply = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const path = r.url.split("?")[0];
    let j = {}; try { j = JSON.parse(body || "{}"); } catch { /* none */ }
    const net = j?.paymentRequirements?.network;
    if (path.endsWith("/supported")) return reply(200, { x402Version: 2, kinds: EVM7.map((network) => ({ x402Version: 2, scheme: "exact", network })), extensions: [], signers: {} });
    if (path.endsWith("/verify")) { verifies.push(net); return reply(200, { isValid: true, payer: j?.paymentPayload?.payload?.authorization?.from }); }
    if (path.endsWith("/settle")) { settles++; return reply(200, { success: true, transaction: `0x${randomBytes(32).toString("hex")}`, network: net, payer: j?.paymentPayload?.payload?.authorization?.from }); }
    if (path === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${stub.address().port}`;
const offerKey = generateKeyPairSync("ed25519");
const OFFER_ENV = { OFFER_SIGNING_KEY: Buffer.from(offerKey.privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), OFFER_SIGNING_KEY_ID: "o-tailored" };

let srv = null;
try {
  srv = await bootServer({
    stores: "tailored-402", timeoutMs: 150_000,
    env: {
      FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", BASE_URL: "https://agent402.tools",
      ACCEPTS_CAP_TEST_MAX: String(CAP),
      PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,robinhood,celo,ink,optimism", // optimism is retired: dropped by code
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
      FACILITATOR_URL: F, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "",
      PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F,
      CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key",
      AGENT402_BASE_RPC: `${F}/rpc`, X402_UPTO_NETWORKS: "", NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "", MPP_SECRET_KEY: "",
      FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
      FIRST_CALL_ALLOWANCE: "", ...OFFER_ENV,
    },
  });
} catch (e) {
  ok(false, `the paid-mode server boots (${String(e?.message || e).slice(-1500)})`);
}

const PATH = "/api/hash";
const BODY = JSON.stringify({ text: "tailored" });
const call = (headers = {}) => fetch(`${srv.url}${PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: BODY });
const read = async (headers) => {
  const r = await call(headers);
  const body = await r.json().catch(() => null);
  const header = r.headers.get("payment-required") || "";
  let pr = null; try { pr = JSON.parse(Buffer.from(header, "base64").toString("utf8")); } catch { /* none */ }
  return { status: r.status, header, pr, body, vary: r.headers.get("vary") || "" };
};
const nets = (pr) => (pr?.accepts || []).map((a) => a.network);

if (srv) {
  try {
    const std = await read();
    const again = await read();
    ok(std.status === 402 && std.pr?.accepts?.length === CAP, `the standard 402 holds the lowered cap of ${CAP} (${nets(std.pr).join(" ")})`);
    ok(!nets(std.pr).includes(CELO) && !nets(std.pr).includes(INK), "the cap cuts Celo and Ink from the standard 402");
    ok(std.header === again.header, "two standard reads carry the same header, byte for byte");
    ok(!nets(std.pr).includes("eip155:10"), "the retired rail named in PAYMENT_NETWORKS is not offered");
    const headerKey = NETWORK_HINT_HEADER;
    const same = [];
    for (const v of ["", "garbage!", "x".repeat(4000), "optimism", "eip155:10", "avalanche", "eip155:43114", "sei", "eip155:1329", "bnb", "eip155:56", "solana", "base,celo", "celo;q=1"]) {
      const r = await read({ [headerKey]: v });
      if (r.header !== std.header || JSON.stringify(r.body?.accepts) !== JSON.stringify(std.body?.accepts)) same.push(v.slice(0, 20));
    }
    ok(same.length === 0, `garbage, retired, switched-off and unoffered hints get the standard 402 byte for byte${same.length ? ` (differs: ${same.join(", ")})` : ""}`);
    ok(std.vary.toLowerCase().split(/\s*,\s*/).includes(headerKey.toLowerCase()), `the standard 402 varies on ${headerKey} (${std.vary})`);

    const celo = await read({ [headerKey]: "celo" });
    ok(celo.status === 402 && celo.pr.accepts[0].network === CELO && celo.pr.accepts.length <= CAP, `a Celo wallet's 402 leads with Celo (${nets(celo.pr).join(" ")})`);
    ok(celo.vary.toLowerCase().split(/\s*,\s*/).includes(headerKey.toLowerCase()), "the tailored 402 varies on the hint header");
    ok(nets(celo.pr).every((n) => EVM7.includes(n)), "every tailored accept is on a live rail the route announces");
    ok(celo.header.length <= std.header.length, `the tailored header is no larger than the standard one (${celo.header.length} <= ${std.header.length})`);
    ok(JSON.stringify(celo.pr.extensions) === JSON.stringify(std.pr.extensions) && JSON.stringify(celo.pr.resource) === JSON.stringify(std.pr.resource), "the listing extensions and resource are the standard 402's");
    const stdByNet = Object.fromEntries(std.pr.accepts.map((x) => [x.network, x]));
    ok(celo.pr.accepts.filter((x) => stdByNet[x.network]).every((x) => JSON.stringify({ ...x, outputSchema: undefined }) === JSON.stringify({ ...stdByNet[x.network], outputSchema: undefined })), "an accept both lists carry is the same accept (price, payee, asset)");
    const ink = await read({ [headerKey]: INK });
    ok(ink.pr.accepts[0].network === INK, "a CAIP-2 hint for the other cut rail leads with it");
    const poly = await read({ [headerKey]: "polygon" });
    ok(poly.pr.accepts[0].network === POLY && [...nets(poly.pr)].sort().join() === [...nets(std.pr)].sort().join(), "a hint for a rail the standard 402 carries leads with it, same networks");
    const base = await read({ [headerKey]: "base" });
    ok(base.header === std.header, "a hint for the network that already leads: the standard 402 byte for byte");

    // Signed offers: one digest per accept of the tailored list.
    const keys = loadOfferKeys(OFFER_ENV).keys;
    const jws = celo.body?.signedOffer;
    const v = jws ? verifyOffer(jws, { keys, method: "POST", paymentRequired: celo.pr }) : null;
    ok(v?.valid === true, `the tailored 402's signed offer verifies against its own accepts (${jws ? (v.valid ? "valid" : v.reason) : "no signedOffer in the body"})`);
    const vs = std.body?.signedOffer ? verifyOffer(std.body.signedOffer, { keys, method: "POST", accept: celo.pr.accepts[0] }) : null;
    ok(vs && vs.valid === false, "control: the standard 402's offer does not cover the Celo accept");

    // Paying.
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const buyer = privateKeyToAccount(generatePrivateKey());
    const now = Math.floor(Date.now() / 1000);
    const sign = async (accepted, pr) => {
      const authorization = { from: buyer.address, to: accepted.payTo, value: String(accepted.amount), validAfter: String(now - 60), validBefore: String(now + 300), nonce: `0x${randomBytes(32).toString("hex")}` };
      const signature = await buyer.signTypedData({
        domain: { name: accepted.extra?.name, version: accepted.extra?.version, chainId: Number(accepted.network.split(":")[1]), verifyingContract: accepted.asset },
        types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
        primaryType: "TransferWithAuthorization", message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
      });
      return Buffer.from(JSON.stringify({ x402Version: 2, resource: pr.resource, accepted, payload: { signature, authorization } })).toString("base64");
    };
    const celoAccept = celo.pr.accepts.find((x) => x.network === CELO && x.scheme === "exact");
    const paid = async (pr, accepted, headers = {}) => {
      const before = verifies.length;
      const r = await call({ "PAYMENT-SIGNATURE": await sign(accepted, pr), ...headers });
      const body = await r.text();
      return { status: r.status, body, verified: verifies.slice(before) };
    };
    const ctl = await paid(std.pr, std.pr.accepts[0]);
    ok(ctl.status === 200 && ctl.verified.includes(BASE), `control: a standard payment on Base is verified and served (${ctl.status} ${ctl.body.slice(0, 160)})`);
    const withHint = await paid(celo.pr, celoAccept, { [headerKey]: "celo" });
    ok(withHint.status === 200 && withHint.verified.includes(CELO), `a payment on the cut rail, sent with the hint, is verified on Celo and served (${withHint.status} ${withHint.body.slice(0, 160)})`);
    const noHint = await paid(celo.pr, celoAccept);
    ok(noHint.status === 200 && noHint.verified.includes(CELO), `the same payment without the hint is matched by its own network and served (${noHint.status} ${noHint.body.slice(0, 160)})`);
    const retiredAccept = { ...std.pr.accepts[0], network: "eip155:10" };
    const ret = await paid(std.pr, retiredAccept, { [headerKey]: "optimism" });
    ok(ret.status !== 200 && ret.verified.length === 0, `a payment on a retired rail is refused and reaches no facilitator, as before (${ret.status})`);
    const polyAccept = poly.pr.accepts[0];
    const polyPaid = await paid(poly.pr, polyAccept, { [headerKey]: "polygon" });
    ok(polyPaid.status === 200 && polyPaid.verified.includes(POLY), `a payment on a reordered (not cut) rail is verified and served (${polyPaid.status})`);
  } finally {
    await srv.stop().catch(() => {});
  }
}
stub.close();
ok(MAX_ACCEPTS_PER_402 === 16, "the cap outside the test seam is still the validator's 16");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
