#!/usr/bin/env node
// Refused payment credentials on every priced route, without limiting a buyer.
//
//   node scripts/test-refused-credential-throttle.js
//
// One REAL server in paid mode (TRUST_PROXY_HOPS=1, so X-Forwarded-For names
// the client) against a stub facilitator that verifies the funded wallets and
// refuses every other signer as unfunded, counting each /verify. Payments are
// real EIP-3009 signatures (viem) over the 402's own accept.
//   1. junk on one address (a signature by another key than `from`): each is
//      answered the route's 402 with its reason as the hint and no verify,
//      until the address's budget is spent, then 429; the verify count stays
//      flat throughout;
//   2. a valid buyer on THAT SAME address is served and settled while the
//      junk reads 429 (the address count refuses only what could not be a
//      real payment);
//   3. a wallet the facilitator refuses (signed correctly, unfunded): one
//      verify each, then 429 past its own budget, and the verify count stops;
//      the same wallet from another address is still 429 (keyed on the
//      wallet), and another wallet on the same address is served;
//   4. controls: X-PAYMENT junk counts on the address like PAYMENT-SIGNATURE
//      junk, an expired or misaddressed authorization is invalid locally, the
//      refused address's unpaid price check still reads its quote, and an MPP
//      credential (no local check here) keeps its behavior from before (never
//      counted on a catalog route).
// The figures are read from the source (METERED_UNPAID_QUOTES_*), never typed.
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { METERED_UNPAID_QUOTES_PER_MIN } from "../src/unpaid-quote-budget.js";
import { localSignatureCheckOn, EXPIRED_GRACE_SEC } from "../src/refused-credential-gate.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const N = METERED_UNPAID_QUOTES_PER_MIN;
ok(localSignatureCheckOn({}) === true && localSignatureCheckOn({ PAYMENT_LOCAL_SIGNATURE_CHECK: "on" }) === true && localSignatureCheckOn({ PAYMENT_LOCAL_SIGNATURE_CHECK: "off" }) === false, "the local signature check is on unless PAYMENT_LOCAL_SIGNATURE_CHECK is off");
console.log(`# cap: refused payment credentials per address = ${N}/min (src/unpaid-quote-budget.js METERED_UNPAID_QUOTES_PER_MIN)`);

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const wallet = () => privateKeyToAccount(generatePrivateKey());
const BUYER = wallet(), BUYER2 = wallet(), UNFUNDED = wallet(), OTHER = wallet();
const FUNDED = new Set([BUYER.address, BUYER2.address].map((a) => a.toLowerCase()));
let verifies = 0, settles = 0;
const fac = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* */ }
    const good = FUNDED.has(String(auth?.from || "").toLowerCase());
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; return reply(200, good ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: "insufficient_funds", payer: auth?.from }); }
    if (req.url === "/settle") {
      settles++;
      if (!good) return reply(200, { success: false, errorReason: "invalid", transaction: "", network: "eip155:8453", payer: auth?.from });
      return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth.nonce)).digest("hex"), network: "eip155:8453", payer: auth.from });
    }
    if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => fac.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${fac.address().port}`;

let srv = null;
const done = (code) => { try { srv?.child.kill("SIGKILL"); } catch { /* */ } fac.closeAllConnections?.(); fac.close(); process.exit(code); };
try {
  srv = await bootServer({
    stores: "refused-credential-throttle",
    args: ["--import", "./scripts/lib/loopback-only-preload.js"],
    timeoutMs: 120_000,
    env: {
      FREE_MODE: "", NODE_ENV: "test", TRUST_PROXY_HOPS: "1", PAYMENT_LOCAL_SIGNATURE_CHECK: "on",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: F, AGENT402_BASE_RPC: `${F}/rpc`, FACILITATOR_GAS_CHECK: "off",
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", CDP_SQL_API_KEY_ID: "", CDP_SQL_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "",
      MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", ROBINHOOD_RELAYER_KEY: "",
      REDIS_URL: "", TARGET_URL: "", FIRST_CALL_ALLOWANCE: "",
      STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
      MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", REVENUE_LEDGER: "off",
    },
  });
} catch (e) { console.error(`FAIL - the server did not boot: ${String(e?.message || e).slice(-1500)}`); done(1); }
const B = srv.url;
const TOOL = "/api/demand-radar?limit=1"; // wallet-only, answers from local state
const xff = (ip) => ({ "x-forwarded-for": ip });
const readBody = async (r) => { const t = await r.text().catch(() => ""); try { r.json_ = JSON.parse(t); } catch { r.json_ = null; } return r; };
const TYPES = { TransferWithAuthorization: [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
] };
const nowSec = () => Math.floor(Date.now() / 1000);

try {
  const quote = await fetch(`${B}${TOOL}`, { headers: xff("192.0.2.1") });
  ok(quote.status === 402, `unpaid GET ${TOOL} reads its 402 quote (${quote.status})`);
  const req402 = JSON.parse(Buffer.from(quote.headers.get("payment-required"), "base64").toString("utf-8"));
  const accept = (req402.accepts || []).find((a) => a.network === "eip155:8453" && a.extra?.name && !a.extra?.verifyingContract);
  ok(Boolean(accept), `the quote offers exact on Base under the token's own domain (${accept?.extra?.name} ${accept?.extra?.version})`);
  /** A payment for the accept, signed by `signer` on behalf of `as` (another key than `from` is junk). */
  const payment = async (signer, { as = signer.address, to = accept.payTo, validBefore = nowSec() + 300 } = {}) => {
    const authorization = { from: as, to, value: String(accept.amount), validAfter: "0", validBefore: String(validBefore), nonce: `0x${randomBytes(32).toString("hex")}` };
    const signature = await signer.signTypedData({
      domain: { name: accept.extra.name, version: accept.extra.version, chainId: 8453, verifyingContract: accept.asset },
      types: TYPES, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
    });
    return Buffer.from(JSON.stringify({ x402Version: 2, resource: accept.resource, accepted: accept, payload: { signature, authorization } })).toString("base64");
  };
  const send = async (ip, headers) => readBody(await fetch(`${B}${TOOL}`, { headers: { ...xff(ip), ...headers } }));
  const junk = () => payment(OTHER, { as: BUYER.address });
  /** Send `make()` from `ip` until a 429 or `max` tries. */
  const until429 = async (ip, make, max) => {
    const codes = [];
    for (let i = 1; i <= max; i++) {
      const r = await send(ip, await make());
      codes.push(r.status);
      if (r.status === 429) return { codes, at: i, res: r };
    }
    return { codes, at: null, res: null };
  };

  // 1. Junk on one address: no verify, then 429.
  const J = "203.0.113.71";
  const v0 = verifies;
  const first = await send(J, { "payment-signature": await junk() });
  ok(first.status === 402 && first.json_?.reason === "invalid_exact_evm_payload_signature" && /recover/.test(first.json_?.hint || "") && first.headers.get("payment-required"), `a signature by another key than from: the route's 402 with its reason and hint (${first.status} ${first.json_?.reason})`);
  const r1 = await until429(J, () => junk().then((h) => ({ "payment-signature": h })), N + 5);
  ok(r1.at === N && r1.codes.slice(0, -1).every((c) => c === 402), `junk PAYMENT-SIGNATURE: ${N} answered 402 in all, then 429 (at ${r1.at} after the first)`);
  ok(Number(r1.res?.headers.get("retry-after")) >= 1 && /refused payment credentials from this address/.test(r1.res?.json_?.error || ""), "the 429 names its wait and the address");
  ok(verifies === v0, `no locally invalid header reached the facilitator (verifies ${v0} -> ${verifies})`);

  // 2. A valid buyer on the same address is served and settled.
  const s0 = settles;
  const buyer = await send(J, { "payment-signature": await payment(BUYER) });
  ok(buyer.status === 200 && settles === s0 + 1 && verifies === v0 + 1, `a valid buyer on the refused address is served and settled (${buyer.status}; settles ${s0} -> ${settles})`);
  ok((await send(J, { "payment-signature": await junk() })).status === 429, "while the junk from that address still reads 429");
  const unpaid = await send(J, {});
  ok(unpaid.status === 402, `control: the refused address's unpaid price check still reads its quote (${unpaid.status})`);

  // 3. A wallet the facilitator refuses is slowed on its own.
  const K = "203.0.113.72";
  const v1 = verifies;
  const r3 = await until429(K, () => payment(UNFUNDED).then((h) => ({ "payment-signature": h })), N + 5);
  ok(r3.at === N + 1 && r3.codes.slice(0, -1).every((c) => c === 402), `an unfunded wallet: ${N} refused 402, then 429 at ${r3.at}`);
  ok(/from this wallet/.test(r3.res?.json_?.error || "") && r3.res?.json_?.reason === "payer_refused_payments", `the 429 names the wallet (${r3.res?.json_?.reason})`);
  ok(verifies - v1 === N, `each refused payment cost one verify and the 429 none (${verifies - v1} for ${N})`);
  const v2 = verifies;
  const elsewhere = await send("203.0.113.73", { "payment-signature": await payment(UNFUNDED) });
  ok(elsewhere.status === 429 && verifies === v2, `the same wallet from another address is still 429, with no verify (${elsewhere.status})`);
  const s1 = settles;
  const other = await send(K, { "payment-signature": await payment(BUYER2) });
  ok(other.status === 200 && settles === s1 + 1, `another wallet on the same address is served and settled (${other.status})`);

  // 4. Controls.
  const r4 = await until429("203.0.113.74", () => junk().then((h) => ({ "x-payment": h })), N + 5);
  ok(r4.at === N + 1, `junk X-PAYMENT: 429 at ${r4.at} (${N} refused first)`);
  const v3 = verifies;
  const expired = await send("203.0.113.75", { "payment-signature": await payment(BUYER, { validBefore: nowSec() - EXPIRED_GRACE_SEC - 10 }) });
  ok(expired.status === 402 && expired.json_?.reason === "invalid_exact_evm_payload_authorization_valid_before", `an authorization expired longer than the re-send grace is invalid locally (${expired.json_?.reason})`);
  const misaddressed = await send("203.0.113.75", { "payment-signature": await payment(BUYER, { to: OTHER.address }) });
  ok(misaddressed.status === 402 && misaddressed.json_?.reason === "invalid_exact_evm_payload_recipient_mismatch", `an authorization to another payee is invalid locally (${misaddressed.json_?.reason})`);
  ok(verifies === v3, `neither reached the facilitator (verifies ${v3} -> ${verifies})`);
  const v1Alias = (h) => { const d = JSON.parse(Buffer.from(h, "base64").toString("utf8")); d.accepted = { ...d.accepted, maxAmountRequired: d.accepted.amount }; delete d.accepted.amount; return Buffer.from(JSON.stringify(d), "utf8").toString("base64"); };
  const s2 = settles;
  const aliased = await send("203.0.113.77", { "payment-signature": v1Alias(await payment(BUYER)) });
  ok(aliased.status === 200 && settles === s2 + 1, `a valid payment naming its amount by the v1 maxAmountRequired is not refused locally: served and settled (${aliased.status}, ${aliased.json_?.reason || ""})`);
  const mpp = () => ({ authorization: `Payment ${Buffer.from(JSON.stringify({ challenge: { id: "x", method: "tempo", intent: "charge", request: "e30" }, payload: { type: "transaction", signature: "0x00" } })).toString("base64url")}` });
  const r5 = await until429("203.0.113.76", async () => mpp(), N + 5);
  ok(r5.at === null, `an MPP credential (no local check here) keeps its behavior from before on a catalog route: never counted (${[...new Set(r5.codes)].join(",")})`);

  // 5. The metered tier reads payments by the same rule.
  {
    const MP = "/v1/metered/chat/completions";
    const body = JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
    const post = async (ip, headers = {}) => readBody(await fetch(`${B}${MP}`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip), ...headers }, body }));
    const q = await post("192.0.2.2");
    const mreq = q.headers.get("payment-required") ? JSON.parse(Buffer.from(q.headers.get("payment-required"), "base64").toString("utf-8")) : null;
    const macc = (mreq?.accepts || []).find((a) => a.network === "eip155:8453" && a.extra?.name && !a.extra?.verifyingContract);
    ok(q.status === 402 && Boolean(macc), `the metered tier quotes its price (${q.status})`);
    if (macc) {
      const mpay = async (signer, as = signer.address) => {
        const authorization = { from: as, to: macc.payTo, value: String(macc.amount), validAfter: "0", validBefore: String(nowSec() + 300), nonce: `0x${randomBytes(32).toString("hex")}` };
        const signature = await signer.signTypedData({ domain: { name: macc.extra.name, version: macc.extra.version, chainId: 8453, verifyingContract: macc.asset }, types: TYPES, primaryType: "TransferWithAuthorization", message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) } });
        return Buffer.from(JSON.stringify({ x402Version: 2, resource: macc.resource, accepted: macc, payload: { signature, authorization } })).toString("base64");
      };
      const M = "203.0.113.81";
      const vm = verifies;
      const codes = [];
      for (let i = 0; i < N + 1; i++) codes.push((await post(M, { "payment-signature": await mpay(OTHER, BUYER.address) })).status);
      ok(codes[N] === 429 && codes.slice(0, N).every((c) => c !== 429) && verifies === vm, `metered junk: ${N} refused with no verify, then 429 (${[...new Set(codes)].join(",")}; verifies ${vm} -> ${verifies})`);
      const valid = await post(M, { "payment-signature": await mpay(BUYER2) });
      ok(valid.status !== 429 && verifies === vm + 1, `a valid payment from that address on the metered tier is not refused by the address count: it reaches the facilitator (${valid.status}; verifies ${vm} -> ${verifies})`);
    }
  }
} catch (e) {
  ok(false, `unexpected error: ${e?.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);
