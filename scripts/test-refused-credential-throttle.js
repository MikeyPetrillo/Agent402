#!/usr/bin/env node
// Refused payment credentials on every priced route, without limiting a buyer.
//
//   node scripts/test-refused-credential-throttle.js
//
// One REAL server in paid mode (TRUST_PROXY_HOPS=1, so X-Forwarded-For names
// the client) against a stub facilitator that checks each signature (a
// contract wallet's against nothing, as EIP-1271 code would accept it),
// refuses an expired window, verifies the funded wallets and refuses every
// other signer as unfunded, counting each /verify; one wallet's verify and
// another's settle can be made to fail as an outage. Payments are real
// EIP-3009 signatures (viem) over the 402's own accept.
//   1. junk on one address (an authorization to another payee): each is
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
//      junk, a validAfter ahead of now is invalid locally, an expired
//      authorization is not (it reaches the facilitator, which refuses it),
//      the refused address's unpaid price check still reads its quote, and an
//      MPP credential (no local check here) keeps its behavior from before
//      (never counted on a catalog route);
//   5. the metered tier reads payments by the same rule;
//   6. a 65-byte signature that does not recover to `from` (a contract
//      wallet's) is never refused here: it reaches the facilitator and is
//      served and settled when the facilitator accepts it, past the address
//      budget, and its address is never counted; one by another key for a
//      plain wallet reaches the facilitator too, which refuses it, and that
//      refusal is counted against the sender's ADDRESS (never `from`): 429
//      past the address budget, with no further verify; a verify outage for
//      such a signature never counts the address;
//   7. a facilitator outage at verify, and a settle that fails, repeated past
//      the budget never read 429 for the wallet, which is served once the
//      facilitator answers again (control: section 3's unfunded wallet);
//   8. amounts compare as numbers ("010000" is 10000);
//   9. in process: a facilitator answer our client could not read
//      (invalid_verify_response, invalid_json, invalid_settle_response, ...)
//      past the budget never counts the payer or the address (control:
//      insufficient_funds does).
// The figures are read from the source (METERED_UNPAID_QUOTES_*), never typed.
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { METERED_UNPAID_QUOTES_PER_MIN } from "../src/unpaid-quote-budget.js";
import { localSignatureCheckOn, readX402Payment, buyerCausedRefusalCode, createRefusedCredentialGate, createSettledPayers, SETTLED_PAYER_TTL_MS } from "../src/refused-credential-gate.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const N = METERED_UNPAID_QUOTES_PER_MIN;
const RECEIPT = Buffer.from(JSON.stringify({ success: true, transaction: "0x1" })).toString("base64");
ok(localSignatureCheckOn({}) === true && localSignatureCheckOn({ PAYMENT_LOCAL_SIGNATURE_CHECK: "on" }) === true && localSignatureCheckOn({ PAYMENT_LOCAL_SIGNATURE_CHECK: "off" }) === false, "the local signature check is on unless PAYMENT_LOCAL_SIGNATURE_CHECK is off");
console.log(`# cap: refused payment credentials per address = ${N}/min (src/unpaid-quote-budget.js METERED_UNPAID_QUOTES_PER_MIN)`);

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const wallet = () => privateKeyToAccount(generatePrivateKey());
const { verifyTypedData } = await import("viem");
const BUYER = wallet(), BUYER2 = wallet(), UNFUNDED = wallet(), OTHER = wallet(), FLAKY = wallet(), SETTLE_DOWN = wallet(), VICTIM = wallet(), VICTIM2 = wallet();
// A contract wallet (EIP-1271): an address with no key, whose owner OTHER signs.
const CONTRACT = `0x${randomBytes(20).toString("hex")}`;
// A second funded contract wallet that never settles before section 10's control.
const CONTRACT2 = `0x${randomBytes(20).toString("hex")}`;
const FUNDED = new Set([BUYER.address, BUYER2.address, FLAKY.address, SETTLE_DOWN.address, VICTIM.address, VICTIM2.address, CONTRACT, CONTRACT2].map((a) => a.toLowerCase()));
const CONTRACTS = new Set([CONTRACT.toLowerCase(), CONTRACT2.toLowerCase()]);
const outage = { verify: false, settle: false };
const SIG_TYPES = { TransferWithAuthorization: [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
] };
/** The facilitator's own signature check: a contract wallet's code accepts its owner's signature. */
const signatureHolds = async (p) => {
  const auth = p?.payload?.authorization, acc = p?.accepted;
  // A contract wallet's code accepts its owner's (OTHER's) signature only.
  const signerOf = CONTRACTS.has(String(auth?.from || "").toLowerCase()) ? OTHER.address : auth.from;
  try {
    return await verifyTypedData({ address: signerOf, domain: { name: acc.extra.name, version: acc.extra.version, chainId: 8453, verifyingContract: acc.asset }, types: SIG_TYPES, primaryType: "TransferWithAuthorization", message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) }, signature: p.payload.signature });
  } catch { return false; }
};
let verifies = 0, settles = 0;
const spent = new Set();
const fac = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", async () => {
    const reply = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    let pp = null; try { pp = JSON.parse(body)?.paymentPayload || null; } catch { /* */ }
    const auth = pp?.payload?.authorization || null;
    const from = String(auth?.from || "").toLowerCase();
    const good = FUNDED.has(from);
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") {
      verifies++;
      if (outage.verify && from === FLAKY.address.toLowerCase()) { res.writeHead(503, { "content-type": "text/plain" }); return res.end("service unavailable"); }
      if (!(await signatureHolds(pp))) return reply(200, { isValid: false, invalidReason: "invalid_exact_evm_payload_signature", payer: auth?.from });
      if (Number(auth?.validBefore) <= Math.floor(Date.now() / 1000)) return reply(200, { isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_valid_before", payer: auth?.from });
      if (spent.has(String(auth?.nonce))) return reply(200, { isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used", payer: auth?.from });
      return reply(200, good ? { isValid: true, payer: auth.from } : { isValid: false, invalidReason: "insufficient_funds", payer: auth?.from });
    }
    if (req.url === "/settle") {
      settles++;
      if (outage.settle && from === SETTLE_DOWN.address.toLowerCase()) { res.writeHead(500, { "content-type": "text/plain" }); return res.end("internal error"); }
      if (!good) return reply(200, { success: false, errorReason: "invalid", transaction: "", network: "eip155:8453", payer: auth?.from });
      spent.add(String(auth.nonce));
      return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth.nonce)).digest("hex"), network: "eip155:8453", payer: auth.from });
    }
    if (req.url === "/rpc") {
      // The token's own word on an authorization (authorizationState): used once it settled here.
      let data = ""; try { data = String(JSON.parse(body)?.params?.[0]?.data || ""); } catch { /* another read */ }
      if (data.startsWith("0xe94a0102")) return reply(200, { jsonrpc: "2.0", id: 1, result: `0x${"0".repeat(63)}${spent.has(`0x${data.slice(-64)}`) ? 1 : 0}` });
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
  const payment = async (signer, { as = signer.address, to = accept.payTo, validBefore = nowSec() + 300, validAfter = 0, amount = accept.amount, asset = accept.asset } = {}) => {
    const authorization = { from: as, to, value: String(amount), validAfter: String(validAfter), validBefore: String(validBefore), nonce: `0x${randomBytes(32).toString("hex")}` };
    const signature = await signer.signTypedData({
      domain: { name: accept.extra.name, version: accept.extra.version, chainId: 8453, verifyingContract: asset },
      types: TYPES, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    });
    return Buffer.from(JSON.stringify({ x402Version: 2, resource: accept.resource, accepted: { ...accept, amount: String(amount), asset }, payload: { signature, authorization } })).toString("base64");
  };
  const send = async (ip, headers) => readBody(await fetch(`${B}${TOOL}`, { headers: { ...xff(ip), ...headers } }));
  // Junk no facilitator could settle: an authorization to another payee.
  const junk = () => payment(BUYER, { to: OTHER.address });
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
  ok(first.status === 402 && first.json_?.reason === "invalid_exact_evm_payload_recipient_mismatch" && /payTo/.test(first.json_?.hint || "") && first.headers.get("payment-required"), `an authorization to another payee: the route's 402 with its reason and hint (${first.status} ${first.json_?.reason})`);
  const r1 = await until429(J, () => junk().then((h) => ({ "payment-signature": h })), N + 5);
  ok(r1.at === N && r1.codes.slice(0, -1).every((c) => c === 402), `junk PAYMENT-SIGNATURE: ${N} answered 402 in all, then 429 (at ${r1.at} after the first)`);
  ok(Number(r1.res?.headers.get("retry-after")) >= 1 && /refused payment credentials from this address/.test(r1.res?.json_?.error || ""), "the 429 names its wait and the address");
  ok(verifies === v0, `no locally invalid header reached the facilitator (verifies ${v0} -> ${verifies})`);

  // Terms that are not the route's own (a smaller amount, another token) are
  // answered by the paywall: no facilitator is asked about them.
  const vTerms = verifies;
  const own = [(await send("203.0.113.72", { "payment-signature": await payment(UNFUNDED, { amount: 1 }) })).status, (await send("203.0.113.72", { "payment-signature": await payment(UNFUNDED, { asset: `0x${"fa".repeat(20)}` }) })).status];
  ok(own.every((c) => c === 402) && verifies === vTerms, `a payment naming terms of its own reaches no facilitator (${own.join(",")}, verifies +${verifies - vTerms})`);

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

  // 3b. A wallet's old payments, public once settled, sent here again and again
  // by a stranger: they count against the stranger's address, never the wallet.
  {
    const A = "198.51.100.201", seen = {};
    const old = await payment(VICTIM, { validBefore: nowSec() - 30 * 86400 });
    const used = await payment(VICTIM);
    ok((await send("198.51.100.202", { "payment-signature": used })).status === 200, "the wallet's own payment is served");
    // Re-encoded each time, so no kept answer is read back for it.
    const copy = (h, i) => { const p = JSON.parse(Buffer.from(h, "base64").toString("utf8")); p.n = i; return Buffer.from(JSON.stringify(p)).toString("base64"); };
    const av = verifies, codes = [];
    for (let i = 0; i < 2 * N + 4; i++) codes.push((await send(A, { "payment-signature": copy(old, i) })).status);
    for (const c of codes) seen[c] = (seen[c] || 0) + 1;
    ok(codes.at(-1) === 429 && verifies - av <= 2 * N + 1, `an expired payment copied ${codes.length} times is bounded for the address that sends it (${JSON.stringify(seen)}, verifies +${verifies - av})`);
    const v4 = verifies;
    const resent = await send(A, { "payment-signature": used });
    ok(resent.status === 200 && resent.headers.get("x-idempotent-replay") === "true" && verifies === v4, `a paid call sent again from an address past its count gets its kept answer, with no verify (${resent.status})`);
    ok((await send(A, { "payment-signature": copy(used, 1) })).status === 429 && verifies === v4, "control: a copy nothing is kept for reads 429, with no verify");
    const sv = settles;
    const fresh = await send("198.51.100.203", { "payment-signature": await payment(VICTIM) });
    ok(fresh.status === 200 && settles === sv + 1, `and the wallet's next payment is served and settled (${fresh.status} ${fresh.json_?.reason || ""})`);
    ok((await send("198.51.100.204", { "payment-signature": await payment(VICTIM2) })).status === 200, "control: another wallet is served");
  }

  // 4. Controls.
  const r4 = await until429("203.0.113.74", () => junk().then((h) => ({ "x-payment": h })), N + 5);
  ok(r4.at === N + 1, `junk X-PAYMENT: 429 at ${r4.at} (${N} refused first)`);
  const v3 = verifies;
  const early = await send("203.0.113.75", { "payment-signature": await payment(BUYER, { validAfter: nowSec() + 3600 }) });
  ok(early.status === 402 && early.json_?.reason === "invalid_exact_evm_payload_authorization_valid_after" && verifies === v3, `control: an authorization valid only from an hour ahead is invalid locally, with no verify (${early.json_?.reason}; verifies ${v3} -> ${verifies})`);
  const expired = await send("203.0.113.75", { "payment-signature": await payment(BUYER, { validBefore: nowSec() - 3600 }) });
  ok(expired.status === 402 && verifies === v3 + 1, `an authorization that expired an hour ago is not refused here: it reaches the facilitator, which refuses it (${expired.status}; verifies ${v3} -> ${verifies})`);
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
      const mpay = async (signer, as = signer.address, to = macc.payTo) => {
        const authorization = { from: as, to, value: String(macc.amount), validAfter: "0", validBefore: String(nowSec() + 300), nonce: `0x${randomBytes(32).toString("hex")}` };
        const signature = await signer.signTypedData({ domain: { name: macc.extra.name, version: macc.extra.version, chainId: 8453, verifyingContract: macc.asset }, types: TYPES, primaryType: "TransferWithAuthorization", message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) } });
        return Buffer.from(JSON.stringify({ x402Version: 2, resource: macc.resource, accepted: macc, payload: { signature, authorization } })).toString("base64");
      };
      const M = "203.0.113.81";
      const vm = verifies;
      const codes = [];
      for (let i = 0; i < N + 1; i++) codes.push((await post(M, { "payment-signature": await mpay(BUYER, BUYER.address, OTHER.address) })).status);
      ok(codes[N] === 429 && codes.slice(0, N).every((c) => c !== 429) && verifies === vm, `metered junk: ${N} refused with no verify, then 429 (${[...new Set(codes)].join(",")}; verifies ${vm} -> ${verifies})`);
      const valid = await post(M, { "payment-signature": await mpay(BUYER2) });
      ok(valid.status !== 429 && verifies === vm + 1, `a valid payment from that address on the metered tier is not refused by the address count: it reaches the facilitator (${valid.status}; verifies ${vm} -> ${verifies})`);
    }
  }

  // 6. A contract wallet's signature (65 bytes, not recovering to `from`).
  {
    const C = "203.0.113.91";
    const v = verifies, st = settles;
    const codes = [];
    for (let i = 0; i < N + 2; i++) codes.push((await send(C, { "payment-signature": await payment(OTHER, { as: CONTRACT }) })).status);
    ok(codes.every((c) => c === 200) && verifies === v + N + 2 && settles === st + N + 2, `a contract wallet's 65-byte signature that does not recover to from reaches the facilitator and is served and settled each time, past the address budget (${[...new Set(codes)].join(",")}; verifies +${verifies - v}, settles +${settles - st})`);
    const v2b = verifies;
    const forged = await send("203.0.113.92", { "payment-signature": await payment(OTHER, { as: BUYER2.address }) });
    ok(forged.status === 402 && verifies === v2b + 1, `control: another key's signature for a plain wallet is left to the facilitator, which refuses it (${forged.status} ${forged.json_?.reason || ""}; verifies +${verifies - v2b})`);
    const after = await send(C, { "payment-signature": await payment(OTHER, { as: BUYER2.address }) });
    ok(after.status === 402, `the contract wallet's ${N + 2} settled calls counted nothing against its address: a forged header from it is still verified and refused, not 429 (${after.status})`);
    // Signature junk by another key, from one address: counted on the address.
    const vj = verifies;
    const rj = await until429("203.0.113.95", () => payment(OTHER, { as: BUYER2.address }).then((h) => ({ "payment-signature": h })), N + 5);
    ok(rj.at === N + 1 && rj.codes.slice(0, -1).every((c) => c === 402) && verifies - vj === N, `signature junk by another key from one address: ${N} verified and refused, then 429 at ${rj.at} (verifies +${verifies - vj})`);
    ok(/refused payment credentials from this address/.test(rj.res?.json_?.error || ""), "that 429 names the address, never the wallet named in from");
    const named = await send("203.0.113.96", { "payment-signature": await payment(BUYER2) });
    ok(named.status === 200, `the wallet the junk named in from is served from its own address (${named.status})`);
    const cw = await send("203.0.113.91", { "payment-signature": await payment(OTHER, { as: CONTRACT }) });
    ok(cw.status === 200, `the contract wallet is still served on its own address (${cw.status})`);
    outage.verify = true;
    const ro = await until429("203.0.113.97", () => payment(OTHER, { as: FLAKY.address }).then((h) => ({ "payment-signature": h })), N + 5);
    outage.verify = false;
    ok(ro.at === null && ro.codes.every((c) => c !== 200), `a verify outage for such a signature, ${N + 5} times from one address, never counts the address (${[...new Set(ro.codes)].join(",")})`);
  }

  // 7. Refusals the buyer did not cause are never counted against the payer.
  {
    outage.verify = true;
    const r = await until429("203.0.113.93", () => payment(FLAKY).then((h) => ({ "payment-signature": h })), N + 5);
    outage.verify = false;
    ok(r.at === null && r.codes.every((c) => c !== 200), `a facilitator outage at verify, ${N + 5} times for one wallet, never reads 429 (${[...new Set(r.codes)].join(",")})`);
    const back = await send("203.0.113.93", { "payment-signature": await payment(FLAKY) });
    ok(back.status === 200, `the funded wallet is served once the facilitator answers again (${back.status})`);
    outage.settle = true;
    const s = await until429("203.0.113.94", () => payment(SETTLE_DOWN).then((h) => ({ "payment-signature": h })), N + 5);
    outage.settle = false;
    ok(s.at === null && s.codes.every((c) => c !== 200), `a settle that fails, ${N + 5} times for one wallet, never reads 429 (${[...new Set(s.codes)].join(",")})`);
    const back2 = await send("203.0.113.94", { "payment-signature": await payment(SETTLE_DOWN) });
    ok(back2.status === 200, `that wallet is served once settlement works again (${back2.status})`);
    ok(["insufficient_funds", "invalid_exact_evm_payload_signature", "invalid_exact_evm_payload_authorization_valid_before", "invalid_exact_evm_payload_recipient_mismatch"].every(buyerCausedRefusalCode)
      && !["settlement_unconfirmed", "settle_mark_failed", "resend_limit_reached", "timeout", "network_error", "unexpected_verify_error", "duplicate_authorization", "invalid_network", "invalid_verify_response", "invalid_settle_response", "invalid_balances_response", "invalid_json", "invalid_supported_shape", "invalid_supported_kind", ""].some(buyerCausedRefusalCode),
      "the payer count reads buyer verdicts only (funds, signature, window, payee) and never a settle, outage, hook, resend or in-flight code");
  }

  // 8. Amounts compare as numbers.
  {
    const p = (value, amount) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { ...accept, amount }, payload: { signature: `0x${"11".repeat(65)}`, authorization: { from: BUYER.address, to: accept.payTo, value, validAfter: "0", validBefore: String(nowSec() + 300), nonce: `0x${"22".repeat(32)}` } } })).toString("base64");
    const read = (value, amount) => readX402Payment(p(value, amount), { payToFor: () => accept.payTo, checkSignature: false }).kind;
    ok(read(String(accept.amount), `0${accept.amount}`) === "unchecked" && read(`00${accept.amount}`, String(accept.amount)) === "unchecked", `an amount with leading zeros is the same amount (${read(String(accept.amount), `0${accept.amount}`)})`);
    ok(read(String(BigInt(accept.amount) + 1n), String(accept.amount)) === "invalid", "control: a different amount is invalid locally");
  }

  // 9. In process: the paywall's 402 names a code, and the gate counts it or not.
  {
    const limiter = () => { const n = new Map(); return { n, peek: (k) => ({ limited: (n.get(k) || 0) >= N }), check: (k) => { n.set(k, (n.get(k) || 0) + 1); } }; };
    const addr = limiter(), payer = limiter();
    const gate = createRefusedCredentialGate({ addressLimiter: addr, payerLimiter: payer, clientIp: (req) => String(req.headers["x-test-ip"]), looksLikePayment: () => true, payToFor: () => accept.payTo, checkSignature: true });
    const mw = gate.middleware({ isPriced: () => true });
    const app = createServer((req, res) => {
      res.set = (k, v) => res.setHeader(k, v);
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (b) => res.end(JSON.stringify(b));
      mw(req, res, () => {
        const error = String(req.headers["x-test-error"]);
        res.setHeader("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, error, accepts: [] })).toString("base64"));
        res.statusCode = 402; res.end("{}");
      });
    });
    await new Promise((r) => app.listen(0, "127.0.0.1", r));
    const U = `http://127.0.0.1:${app.address().port}/`;
    const run = async (ip, make, error, max) => {
      const codes = [];
      for (let i = 0; i < max; i++) codes.push((await fetch(U, { headers: { "payment-signature": await make(), "x-test-ip": ip, "x-test-error": error } })).status);
      return codes;
    };
    const FAULTS = ["invalid_verify_response: Circle facilitator answered HTTP 200", "invalid_json: Circle facilitator answered HTTP 200", "invalid_settle_response", "invalid_balances_response", "invalid_supported_shape"];
    try {
      for (const [i, error] of FAULTS.entries()) {
        const signer = wallet();
        const codes = await run(`198.51.100.${i + 1}`, () => payment(signer), error, N + 5);
        ok(codes.every((c) => c === 402) && !payer.n.get(signer.address.toLowerCase()), `${error.split(":")[0]} ${N + 5} times for one payer never reads 429 or counts the payer`);
        const fcodes = await run(`198.51.100.${i + 11}`, () => payment(OTHER, { as: BUYER2.address }), error, N + 5);
        ok(fcodes.every((c) => c === 402) && !addr.n.get(`198.51.100.${i + 11}`), `${error.split(":")[0]} for a signature by another key never counts the address`);
      }
      const ctl = wallet();
      const ccodes = await run("198.51.100.50", () => payment(ctl), "insufficient_funds", N + 1);
      ok(ccodes[N] === 429 && ccodes.slice(0, N).every((c) => c === 402), `control: insufficient_funds counts the payer, 429 at ${ccodes.indexOf(429) + 1}`);
      const fctl = await run("198.51.100.51", () => payment(OTHER, { as: BUYER2.address }), "invalid_exact_evm_payload_signature: bad", N + 1);
      ok(fctl[N] === 429 && addr.n.get("198.51.100.51") === N && !payer.n.get(BUYER2.address.toLowerCase()), `control: a signature refusal for another key's header counts the address, never from (429 at ${fctl.indexOf(429) + 1})`);
    } finally { app.closeAllConnections?.(); app.close(); }
  }

  // The token's own word on whether an authorization is used (server.js
  // signedPaymentCovered reads it beside the balance).
  {
    const { readAuthorizationUsed } = await import("../src/inflight-cover.js");
    const calls = [], nonce = `0x${"Cd".repeat(32)}`;
    const ask = (answer, over = {}) => readAuthorizationUsed({ network: "eip155:8453", asset: accept.asset, payer: BUYER.address, nonce, ...over }, { rpcCallImpl: async (_u, _m, params) => { calls.push(params[0]); return answer; } });
    const word = (n) => `0x${n.toString(16).padStart(64, "0")}`;
    ok((await ask(word(1))) === true && (await ask(word(0))) === false && (await ask("0x")) === null && (await ask(word(1), { nonce: "0x1" })) === null && (await ask(word(1), { network: "eip155:1234567" })) === null, "an authorization reads used, unused, or not read");
    ok(calls[0].to === accept.asset && calls[0].data === `0xe94a0102${BUYER.address.slice(2).toLowerCase().padStart(64, "0")}${"cd".repeat(32)}`, "asked of the token as authorizationState(payer, nonce)");
  }

  // 9b. In process, the gate alone: an expired window, keys made for the call,
  // a burst and a payment that verified.
  {
    const limiter = (max) => { const n = new Map(); return { n, peek: (k) => { const c = n.get(k) || 0; return { limited: c >= max, remaining: Math.max(0, max - c) }; }, check: (k) => { n.set(k, (n.get(k) || 0) + 1); } }; };
    const { stashVerifiedPayment } = await import("../src/verified-payment.js");
    const addr = limiter(5), payer = limiter(5), signed = limiter(10), settled = createSettledPayers();
    const funded = new Set(), holds = new Map(), usedOnes = new Set(), credits = new Set(); let keeps = false; let reads = 0, unread = false;
    const coversPayment = async ({ payer: who, network, asset, amount }) => { reads++; await new Promise((r) => setTimeout(r, 5)); if (usedOnes.has(who)) return "used"; return unread || network !== "eip155:8453" || !(Number(amount) > 0) ? null : holds.has(who) ? BigInt(amount) <= holds.get(who)(String(asset).toLowerCase()) : funded.has(who); };
    const gate = createRefusedCredentialGate({ addressLimiter: addr, payerLimiter: payer, signedAddressLimiter: signed, settledPayers: settled, coversPayment, takenOf: async (req) => credits.has(String(req.headers["x-test-ip"])), placeWaitMs: 4000, clientIp: (req) => String(req.headers["x-test-ip"]), looksLikePayment: () => true, payToFor: () => accept.payTo, checkSignature: true });
    const mw = gate.middleware({ isPriced: () => true });
    let atVerify = 0, release = null, held = Promise.resolve();
    const app = createServer((req, res) => {
      res.set = (k, v) => res.setHeader(k, v);
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (b) => res.end(JSON.stringify(b));
      mw(req, res, async () => {
        // What is kept for a payment answers first, then the deferred refusal, then the paywall.
        if (keeps) { res.statusCode = 200; return res.end("{}"); }
        let passed = false;
        gate.refuseDeferred(req, res, () => { passed = true; });
        if (!passed) return undefined;
        atVerify++;
        const mode = String(req.headers["x-test-mode"] || "refuse");
        if (mode === "paid-then-failed") { res.setHeader("payment-response", RECEIPT); res.statusCode = 502; return res.end("{}"); }
        if (mode === "settle-failed") { res.setHeader("payment-response", Buffer.from(JSON.stringify({ success: false })).toString("base64")); res.statusCode = 402; return res.end("{}"); }
        if (mode === "run") { stashVerifiedPayment(req, { paymentPayload: {} }); }
        if (mode !== "refuse") await held;
        if (mode === "verify") { await new Promise((r) => setTimeout(r, 40)); stashVerifiedPayment(req, { paymentPayload: {} }); await new Promise((r) => setTimeout(r, 400)); res.setHeader("payment-response", RECEIPT); res.statusCode = 200; return res.end("{}"); }
        if (mode === "settle" || mode === "run" || mode === "slow-ok") { res.setHeader("payment-response", RECEIPT); res.statusCode = 200; return res.end("{}"); }
        res.setHeader("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, error: "insufficient_funds", accepts: [] })).toString("base64"));
        res.statusCode = 402; return res.end("{}");
      });
    });
    await new Promise((r) => app.listen(0, "127.0.0.1", r));
    const U = `http://127.0.0.1:${app.address().port}/`;
    const hit = async (ip, h, mode = "refuse") => { const r = await fetch(U, { headers: { "payment-signature": h, "x-test-ip": ip, "x-test-mode": mode } }); await r.text(); return r.status; };
    const hold = () => { held = new Promise((r) => { release = r; }); };
    const settleTurns = () => new Promise((r) => setTimeout(r, 300));
    try {
      const forged = (o = {}) => payment(OTHER, { as: BUYER2.address, ...o });
      const ex = []; for (let i = 0; i < 8; i++) ex.push(await hit("192.0.2.101", await forged({ validBefore: nowSec() - 5 })));
      ok(ex.slice(0, 5).every((c) => c === 402) && ex.slice(5).every((c) => c === 429), `an expired payment another key signed counts the address like a live one (${ex.join(",")})`);
      const keys = []; for (let i = 0; i < 13; i++) keys.push(await hit("192.0.2.102", await payment(wallet())));
      ok(keys.slice(0, 10).every((c) => c === 402) && keys.slice(10).every((c) => c === 429) && !addr.n.get("192.0.2.102"), `payments each signed by a key of its own and refused count the address under the signed budget, 429 past it (${keys.join(",")})`);
      const paying = wallet(); settled.add(paying.address);
      ok((await hit("192.0.2.102", await payment(paying), "settle")) === 200, "a payer that settled here is served from that address");
      const newcomer = wallet(); funded.add(newcomer.address.toLowerCase());
      ok((await hit("192.0.2.102", await payment(newcomer), "settle")) === 200, "a funded wallet that never paid here is served from that address on its first call");
      const r0 = reads;
      ok((await hit("192.0.2.102", await payment(wallet()), "settle")) === 429 && reads === r0 + 1, "control: a wallet that holds nothing is held by it, on one balance read");
      // What a balance was read to cover is that payment, not the wallet: terms
      // of the sender's own (one unit, or a token the wallet made up) open
      // nothing for a payment at the route's price.
      const price = BigInt(accept.amount), FAKE = `0x${"fa".repeat(20)}`;
      const dust = wallet(); holds.set(dust.address.toLowerCase(), () => 1n);
      const d1 = await hit("192.0.2.102", await payment(dust, { amount: 1 }));
      const d2 = await hit("192.0.2.102", await payment(dust));
      ok(d1 === 402 && d2 === 429, `a wallet read to hold one unit does not pass at the route's price (${d1},${d2})`);
      const minted = wallet(); holds.set(minted.address.toLowerCase(), (a) => (a === FAKE ? 10n ** 30n : 0n));
      const m1 = await hit("192.0.2.102", await payment(minted, { asset: FAKE }));
      const m2 = await hit("192.0.2.102", await payment(minted));
      ok(m1 === 402 && m2 === 429, `nor does one holding a token of its own (${m1},${m2})`);
      const rich = wallet(); holds.set(rich.address.toLowerCase(), () => price);
      const r1 = reads;
      const rc = [await hit("192.0.2.102", await payment(rich), "run"), await hit("192.0.2.102", await payment(rich), "refuse"), await hit("192.0.2.102", await payment(rich, { amount: 1 }), "refuse")];
      ok(rc[0] === 200 && rc[1] === 402 && rc[2] === 402 && reads === r1 + 1, `control: a wallet that covers the price passes on one read, at that price and under it (${rc.join(",")}, ${reads - r1} read)`);
      // Copies of a wallet's used, live payment count its address only; enough
      // refusals that do name the wallet ask for its balance, and a funded one is served.
      {
        const victim = wallet(), who = victim.address.toLowerCase();
        for (let i = 0; i < 12; i++) gate.noteRefused("192.0.2.150", { payer: who, nonce: `0x${randomBytes(32).toString("hex")}`, validBefore: String(nowSec() + 300), code: "invalid_exact_evm_nonce_already_used" });
        const same = `0x${randomBytes(32).toString("hex")}`;
        for (let i = 0; i < 12; i++) gate.noteRefused("192.0.2.150", { payer: who, nonce: same, validBefore: String(nowSec() + 300), code: "insufficient_funds" });
        ok(payer.n.get(who) === 1 && signed.n.get("192.0.2.150") === 24, `used authorizations never count against the wallet and one sent again counts once; each counts against the address (${payer.n.get(who)}, ${signed.n.get("192.0.2.150")})`);
        for (let i = 0; i < 12; i++) gate.noteRefused("192.0.2.151", { payer: who, nonce: `0x${randomBytes(32).toString("hex")}`, validBefore: String(nowSec() + 300), code: "insufficient_funds" });
        const broke = await hit("192.0.2.152", await payment(victim));
        funded.add(who);
        const realNow = Date.now; let paid = null;
        try { Date.now = () => realNow() + 6000; paid = await hit("192.0.2.152", await payment(victim), "run"); } finally { Date.now = realNow; }
        ok(payer.n.get(who) === 13 && broke === 429 && paid === 200, `past the wallet's own count an empty wallet reads 429 and, once its balance covers the payment, is served (${broke},${paid})`);
        const late = await hit("192.0.2.152", await payment(victim, { validBefore: nowSec() - 5 }));
        ok(late === 429, `an expired payment is not let on by the balance (${late})`);
      }
      // An empty wallet's retries past its count cost one read in a few seconds, and
      // once funded it is served on the next try after them; a used payment is read once.
      {
        const { NOT_COVERED_TTL_MS } = await import("../src/refused-credential-gate.js");
        const poor = wallet(), who = poor.address.toLowerCase(), realNow = Date.now;
        for (let i = 0; i < 5; i++) payer.check(who);
        const r2 = reads, codes = [];
        for (let i = 0; i < 20; i++) codes.push(await hit("192.0.2.160", await payment(poor)));
        ok(codes.every((c) => c === 429) && reads - r2 <= 2, `twenty retries of an empty wallet past its count cost at most two balance reads (${reads - r2})`);
        funded.add(who);
        try {
          Date.now = () => realNow() + NOT_COVERED_TTL_MS + 50;
          ok((await hit("192.0.2.160", await payment(poor), "run")) === 200, "funded since, it is served on its next try after that");
        } finally { Date.now = realNow; }
        const other = wallet(); for (let i = 0; i < 5; i++) payer.check(other.address.toLowerCase());
        funded.add(other.address.toLowerCase()); usedOnes.add(other.address.toLowerCase());
        const same = await payment(other), r3 = reads;
        const again = []; for (let i = 0; i < 5; i++) again.push(await hit("192.0.2.161", same));
        usedOnes.clear();
        const live = await hit("192.0.2.161", await payment(other), "run");
        ok(again.every((c) => c === 429) && reads - r3 === 2 && live === 200, `a used payment is read once, and never stands in the way of the wallet's next one (${again.join(",")},${live}; ${reads - r3} reads)`);
      }
      // One settled, funded wallet's burst, its places all taken: nothing waits behind them.
      {
        const busyBuyer = wallet(), who = busyBuyer.address.toLowerCase();
        settled.add(who); funded.add(who); hold(); atVerify = 0;
        const r4 = reads, all = await Promise.all(Array.from({ length: 40 }, () => payment(busyBuyer)));
        const burst = Promise.all(all.map((h) => hit("192.0.2.180", h, "slow-ok")));
        await waitUntil(() => atVerify >= 40, { deadlineMs: 3500 }); const at = atVerify; release();
        ok((await burst).every((c) => c === 200) && at === 40 && reads - r4 <= 2, `a burst of forty from a wallet that settled here, eight times its places, is at verify at once (${at}, ${reads - r4} reads)`);
        // Its own earlier refusals do not hold it either.
        for (let i = 0; i < 5; i++) payer.check(who);
        const t1 = Date.now();
        ok((await hit("192.0.2.181", await payment(busyBuyer), "run")) === 200 && Date.now() - t1 < 1000, `nor does it wait behind its own refusals (${Date.now() - t1} ms)`);
        held = Promise.resolve();
      }
      {
        const { PLACE_WAIT_MS } = await import("../src/refused-credential-gate.js");
        ok(PLACE_WAIT_MS <= 5000, `all the waits of one request come to a few seconds (${PLACE_WAIT_MS} ms)`);
        // Every budget full for good: one allowance for all of them, then an answer.
        const full = limiter(1), g3 = createRefusedCredentialGate({ addressLimiter: addr, payerLimiter: limiter(1), signedAddressLimiter: full, coversPayment: async () => false, placeWaitMs: 600, clientIp: () => "x", looksLikePayment: () => true, payToFor: () => accept.payTo, checkSignature: true });
        const { EventEmitter } = await import("node:events");
        const mk = () => Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200 });
        const holder = wallet().address.toLowerCase(), terms = { network: "eip155:8453", asset: accept.asset, amount: "10000", nonce: `0x${"1".repeat(64)}`, validBefore: String(nowSec() + 300) };
        await g3.admitSigned({ headers: {} }, mk(), "192.0.2.190", holder, terms);
        const t2 = Date.now();
        const r = await g3.admitSigned({ headers: {} }, mk(), "192.0.2.190", holder, { ...terms, nonce: `0x${"2".repeat(64)}` });
        ok(r === "busy" && Date.now() - t2 < 1100, `with every place held, a request is answered inside its one allowance (${r} in ${Date.now() - t2} ms)`);
      }
      // A payment whose money may be taken already is never refused here: it goes on to
      // what is kept for it, and is refused only when nothing was (refuseDeferred).
      {
        const w = wallet(), who = w.address.toLowerCase(); funded.add(who);
        for (let i = 0; i < 5; i++) payer.check(who);
        usedOnes.add(who);
        const paidBefore = await payment(w), expired = await payment(w, { validBefore: nowSec() - 5 });
        keeps = true;
        const kept = [await hit("192.0.2.170", paidBefore, "run"), await hit("192.0.2.170", expired, "run")];
        keeps = false;
        const none = [await hit("192.0.2.170", await payment(w), "run"), await hit("192.0.2.170", await payment(w, { validBefore: nowSec() - 5 }), "run")];
        usedOnes.delete(who); funded.delete(who);
        credits.add("192.0.2.171");
        keeps = true;
        const credit = await hit("192.0.2.171", await payment(w), "run");
        keeps = false;
        ok(kept.join(",") === "200,200" && credit === 200 && none.join(",") === "429,429", `a used, expired or credited payment is answered from what is kept for it; with nothing kept it reads 429 (${kept.join(",")},${credit};${none.join(",")})`);
        const failedAfter = wallet(); 
        const f1 = await hit("192.0.2.172", await payment(failedAfter), "paid-then-failed");
        ok(f1 === 502 && settled.has(failedAfter.address), `a settled payment whose run then failed names its payer as one that settled (${f1})`);
        const f2 = wallet();
        await hit("192.0.2.172", await payment(f2), "settle-failed");
        ok(!settled.has(f2.address), "control: a receipt of a settlement that failed names nobody");
      }
      // Copies held at verify from one address take none of the wallet's places at another.
      {
        const held5 = wallet(); hold(); atVerify = 0;
        const copies = Promise.all((await Promise.all(Array.from({ length: 5 }, () => payment(held5)))).map((h) => hit("192.0.2.153", h, "slow")));
        await settleTurns();
        const mine = await Promise.race([hit("192.0.2.154", await payment(held5), "refuse"), new Promise((r) => setTimeout(() => r("waited"), 1500))]);
        release(); await copies; held = Promise.resolve();
        ok(mine === 402, `a wallet's payment does not wait behind copies another address sent (${mine})`);
      }
      unread = true;
      ok((await hit("192.0.2.102", await payment(wallet()), "settle")) === 200, "a balance that cannot be read sends the payment on to verify");
      unread = false;
      hold(); atVerify = 0;
      const burst = Promise.all((await Promise.all(Array.from({ length: 20 }, () => forged()))).map((h) => hit("192.0.2.103", h, "slow")));
      await settleTurns(); const during = atVerify; release();
      const codes = await burst;
      ok(during === 5 && atVerify === 5 && codes.filter((c) => c === 402).length === 5 && codes.filter((c) => c === 429).length === 15, `twenty forged payments at once: as many reach verify as the budget has room for (${during}, ${atVerify} in all), the rest wait and then read 429`);
      held = Promise.resolve(); atVerify = 0;
      const first = wallet();
      const b1 = await Promise.all((await Promise.all(Array.from({ length: 60 }, () => payment(first)))).map((h) => hit("192.0.2.105", h, "verify")));
      ok(b1.every((c) => c === 200) && atVerify === 60, `a new wallet's sixty calls at once, six times the places, are all served (${b1.filter((c) => c === 200).length})`);
      const b2 = await Promise.all((await Promise.all(Array.from({ length: 40 }, () => payment(OTHER, { as: CONTRACT })))).map((h) => hit("192.0.2.106", h, "verify")));
      ok(b2.every((c) => c === 200), `a contract wallet's forty at once, eight times the places, are all served (${b2.filter((c) => c === 200).length})`);
      // an address with one place left to its signed budget: every waiter is let on once it frees, and one that left holds nothing
      for (let k = 0; k < 9; k++) signed.check("192.0.2.130");
      hold();
      const first1 = hit("192.0.2.130", await payment(wallet()), "slow-ok"), many = wallet();
      await settleTurns();
      held = Promise.resolve(); // only the first call is held back from here
      const ac = new AbortController();
      const leaver = fetch(U, { headers: { "payment-signature": await payment(many), "x-test-ip": "192.0.2.130", "x-test-mode": "verify" }, signal: ac.signal }).catch(() => null);
      await settleTurns(); ac.abort(); await leaver; await settleTurns();
      const t0 = Date.now();
      const own5 = await Promise.all((await Promise.all(Array.from({ length: 5 }, () => payment(many)))).map((h) => hit("192.0.2.131", h, "verify")));
      ok(own5.every((c) => c === 200) && Date.now() - t0 < 900, `a caller that gave up while waiting leaves its wallet's places free (five at once in ${Date.now() - t0} ms)`);
      release(); await first1;
      const roomy = limiter(3); const g2 = createRefusedCredentialGate({ addressLimiter: addr, payerLimiter: payer, signedAddressLimiter: roomy, clientIp: () => "x", looksLikePayment: () => true, payToFor: () => accept.payTo, checkSignature: true });
      { const { EventEmitter } = await import("node:events");
        const mk = () => Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200 });
        const rs = Array.from({ length: 3 }, () => ({ req: {}, res: mk() }));
        for (const r of rs) await g2.admitSigned(r.req, r.res, "192.0.2.140", wallet().address.toLowerCase(), {});
        let let1 = 0; const late = Array.from({ length: 3 }, () => ({ req: {}, res: mk() })).map((r) => g2.admitSigned(r.req, r.res, "192.0.2.140", wallet().address.toLowerCase(), {}).then((v) => { if (v === true) let1++; }));
        roomy.n.set("192.0.2.140", -3); // the window moved on: room for all
        stashVerifiedPayment(rs[0].req, { paymentPayload: {} });
        await Promise.all(late);
        ok(let1 === 3, `one place freed with room for three lets all three waiters on (${let1})`); }
      hold();
      const stuck = Promise.all((await Promise.all(Array.from({ length: 7 }, () => forged()))).map(async (h) => { const r = await fetch(U, { headers: { "payment-signature": h, "x-test-ip": "192.0.2.107", "x-test-mode": "slow" } }); return { status: r.status, retry: r.headers.get("retry-after"), body: await r.text() }; }));
      setTimeout(() => release(), 5000);
      const late = (await stuck).filter((r) => r.status === 503);
      ok(late.length === 2 && late.every((r) => r.retry === "5" && /Nothing was refused or charged/.test(r.body)), `a wait for a check that outlasts its bound answers 503 and says nothing was refused (${late.length})`);
      // a signature of another length, and an amount under its older name, are counted as another key's is
      const reshape = (h, f) => { const p = JSON.parse(Buffer.from(h, "base64").toString("utf8")); f(p); return Buffer.from(JSON.stringify(p)).toString("base64"); };
      const shapes = [(p) => { p.payload.signature += "00"; }, (p) => { p.payload.signature = "0x"; }, (p) => { delete p.payload.signature; }, (p) => { p.accepted.maxAmountRequired = p.accepted.amount; }];
      for (const [i, f] of shapes.entries()) {
        const cs = []; for (let k = 0; k < 7; k++) cs.push(await hit(`192.0.2.${110 + i}`, reshape(await forged(), f)));
        ok(cs.slice(0, 5).every((c) => c === 402) && cs.slice(5).every((c) => c === 429), `shape ${i + 1}: refused ones count the address (${cs.join(",")})`);
      }
      // a settled wallet's burst waits on its own budget
      hold(); atVerify = 0; settled.add(paying.address);
      const pb = Promise.all((await Promise.all(Array.from({ length: 15 }, () => payment(paying)))).map((h) => hit("192.0.2.120", h, "slow")));
      await settleTurns(); const own = atVerify; release();
      const pc = await pb;
      ok(own === 5 && atVerify === 5 && pc.filter((c) => c === 429).length === 10, `a wallet that settled here sends no more refused payments to verify at once than its budget (${own}, ${atVerify} in all)`);
      const runner = wallet();
      hold(); atVerify = 0;
      const runs = Promise.all((await Promise.all(Array.from({ length: 10 }, () => payment(runner)))).map((h) => hit("192.0.2.104", h, "run")));
      await settleTurns();
      const more = Promise.all((await Promise.all(Array.from({ length: 10 }, () => payment(runner)))).map((h) => hit("192.0.2.104", h, "run")));
      await settleTurns(); const running = atVerify; release();
      ok(running === 20 && [...await runs, ...await more].every((c) => c === 200), `a payment that verified holds no place while its run goes on: twenty long runs of one buyer at once (${running})`);
      ok((await hit("192.0.2.104", await payment(wallet()))) === 402, "control: places are given back when the answers end");
    } finally { app.closeAllConnections?.(); app.close(); }
  }

  // 10. A contract wallet that settled is not held up by others' junk on a
  // shared address; an unsettled one is; a forged header naming the settled
  // wallet spends only that wallet's own exemption budget.
  {
    const S = "203.0.113.99"; // a shared egress, filled with other people's signature junk
    const rj = await until429(S, () => payment(OTHER, { as: BUYER2.address }).then((h) => ({ "payment-signature": h })), N + 5);
    ok(rj.at === N + 1, `the shared address reads 429 for foreign junk (at ${rj.at})`);
    const st = settles;
    const proven = [];
    for (let i = 0; i < 3; i++) proven.push((await send(S, { "payment-signature": await payment(OTHER, { as: CONTRACT }) })).status);
    ok(proven.every((c) => c === 200) && settles === st + 3, `a contract wallet that settled here is served and settled past the address budget, behind the junk-heavy address (${proven.join(",")})`);
    const v = verifies;
    const unsettled = await send(S, { "payment-signature": await payment(OTHER, { as: CONTRACT2 }) });
    ok(unsettled.status === 429 && verifies === v && /from this address/.test(unsettled.json_?.error || ""), `control: a foreign signer that has not settled is still refused at the address budget, with no verify (${unsettled.status})`);
    // A forger names the settled wallet with a third key's signature.
    const vf = verifies;
    const rf = await until429(S, () => payment(UNFUNDED, { as: CONTRACT }).then((h) => ({ "payment-signature": h })), N + 5);
    ok(rf.at === N + 1 && rf.codes.slice(0, -1).every((c) => c === 402) && verifies - vf === N, `a forged header naming the settled wallet reaches verify at most ${N} times, then reads 429 (at ${rf.at}; verifies +${verifies - vf})`);
    const fresh = await send("203.0.113.100", { "payment-signature": await payment(OTHER, { as: CONTRACT }) });
    ok(fresh.status === 200, `the settled contract wallet is still served from an address with no junk (${fresh.status})`);
    // A second wallet settles elsewhere; on the address the forger already
    // spent, the exemption is bounded per address too, so a second settled
    // wallet named there buys no further verifies.
    const settled2 = await send("203.0.113.101", { "payment-signature": await payment(OTHER, { as: CONTRACT2 }) });
    ok(settled2.status === 200, `control: a second contract wallet settles from a clean address (${settled2.status})`);
    const v2 = verifies;
    const named2 = await send(S, { "payment-signature": await payment(UNFUNDED, { as: CONTRACT2 }) });
    ok(named2.status === 429 && verifies === v2, `a forged header naming a second settled wallet on the spent address is refused with no verify (${named2.status}; verifies +${verifies - v2})`);
  }

  // 11. The settled-wallet record: an hour, bounded, addresses only.
  {
    let t = 0;
    const sp = createSettledPayers({ max: 3, now: () => t });
    const a = (n) => `0x${String(n).padStart(40, "0")}`;
    sp.add(a(1).toUpperCase().replace("0X", "0x"));
    ok(sp.has(a(1)) && !sp.has(a(2)), "a wallet that settled is held (read in lower case); another is not");
    t = SETTLED_PAYER_TTL_MS - 1;
    ok(sp.has(a(1)), "it is held until its hour is up");
    t = SETTLED_PAYER_TTL_MS;
    ok(!sp.has(a(1)) && sp.size === 0, "and dropped at the hour");
    for (let i = 1; i <= 5; i++) sp.add(a(i));
    ok(sp.size === 3 && !sp.has(a(1)) && !sp.has(a(2)) && sp.has(a(5)), `at most ${3} are held, the oldest dropped first (${sp.size})`);
    sp.add("not an address");
    ok(sp.size === 3 && !sp.has("not an address"), "a value that is not an address is never held");
  }
} catch (e) {
  ok(false, `unexpected error: ${e?.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);
