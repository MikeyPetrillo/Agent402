#!/usr/bin/env node
// Refused payment credentials are throttled on every priced route.
//
//   node scripts/test-refused-credential-throttle.js
//
// A header that only decodes as a payment is not a price check, so the unpaid
// price-check budget never counts it, and each one costs a facilitator
// verify. One REAL server in paid mode (TRUST_PROXY_HOPS=1, so
// X-Forwarded-For names the client) against a stub facilitator that verifies
// one payer and refuses every other, counting each /verify:
//   1. junk PAYMENT-SIGNATURE headers on a catalog route: each is answered
//      402 (one verify each) until the address's budget of refused
//      credentials is spent, then 429 with Retry-After, and the stub's verify
//      count stops rising;
//   2. junk X-PAYMENT and `Authorization: Payment` headers from their own
//      addresses read 429 past the same budget;
//   3. a payment that verifies never spends the budget: an address one short
//      of it pays, is served and settled, and its next junk header is still
//      answered 402 (then 429);
//   4. controls: a valid payment from another address is served and settles
//      while the junk address is refused, and the refused address's unpaid
//      price check still reads its 402 quote (only refused credentials are
//      counted here).
// The figure is read from the source (METERED_UNPAID_QUOTES_*), never typed.
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { METERED_UNPAID_QUOTES_PER_MIN } from "../src/unpaid-quote-budget.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const N = METERED_UNPAID_QUOTES_PER_MIN;
console.log(`# cap: refused payment credentials per address = ${N}/min (src/unpaid-quote-budget.js METERED_UNPAID_QUOTES_PER_MIN)`);

const PAYER = "0x00000000000000000000000000000000000000a1";
const JUNK = "0x00000000000000000000000000000000000000b2";
let verifies = 0, settles = 0;
const fac = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* */ }
    const good = auth?.from === PAYER;
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; return reply(200, good ? { isValid: true, payer: PAYER } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature", payer: auth?.from }); }
    if (req.url === "/settle") {
      settles++;
      if (!good) return reply(200, { success: false, errorReason: "invalid", transaction: "", network: "eip155:8453", payer: auth?.from });
      return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth.nonce)).digest("hex"), network: "eip155:8453", payer: PAYER });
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
      FREE_MODE: "", NODE_ENV: "test", TRUST_PROXY_HOPS: "1",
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
const drain = async (r) => { await r.arrayBuffer().catch(() => {}); return r; };
let nonceN = 0;
const freshNonce = () => "0x" + (++nonceN).toString(16).padStart(64, "0");

try {
  const quote = await fetch(`${B}${TOOL}`, { headers: xff("192.0.2.1") });
  ok(quote.status === 402, `unpaid GET ${TOOL} reads its 402 quote (${quote.status})`);
  const req402 = JSON.parse(Buffer.from(quote.headers.get("payment-required"), "base64").toString("utf-8"));
  const accept = (req402.accepts || []).find((a) => a.network === "eip155:8453");
  ok(Boolean(accept), "the quote offers exact on Base");
  const credential = (from) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accept.resource, accepted: accept,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from, to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce: freshNonce() } },
  })).toString("base64");
  const send = async (ip, headers) => drain(await fetch(`${B}${TOOL}`, { headers: { ...xff(ip), ...headers } }));
  /** Send junk from `ip` until a 429 or `max` tries; returns { codes, refusedAt }. */
  const junkUntil429 = async (ip, header, max) => {
    const codes = [];
    for (let i = 1; i <= max; i++) {
      const r = await send(ip, header());
      codes.push(r.status);
      if (r.status === 429) return { codes, refusedAt: i, res: r };
    }
    return { codes, refusedAt: null };
  };

  // 1. Junk PAYMENT-SIGNATURE headers.
  const J = "203.0.113.71";
  const v0 = verifies;
  const r1 = await junkUntil429(J, () => ({ "payment-signature": credential(JUNK) }), N + 5);
  const before429 = r1.codes.slice(0, -1);
  ok(r1.refusedAt === N + 1 && before429.every((c) => c === 402), `junk PAYMENT-SIGNATURE: ${N} answered 402, then 429 at ${r1.refusedAt}`);
  ok(Number(r1.res?.headers.get("retry-after")) >= 1, `the 429 names its wait (Retry-After ${r1.res?.headers.get("retry-after")})`);
  ok(verifies - v0 === N, `each refused credential cost one verify (${verifies - v0} for ${N})`);
  const v1 = verifies;
  const more = [];
  for (let i = 0; i < 5; i++) more.push((await send(J, { "payment-signature": credential(JUNK) })).status);
  ok(more.every((c) => c === 429) && verifies === v1, `past the budget five more junk headers read 429 and the verify count stops rising (${more.join(",")}; verifies ${v1} -> ${verifies})`);
  const post = await drain(await fetch(`${B}${TOOL}`, { method: "POST", headers: { ...xff(J), "content-type": "application/json", "payment-signature": credential(JUNK) }, body: "{}" }));
  ok(post.status === 429 && verifies === v1, `the same on the POST spelling of the route (${post.status})`);

  // 4a. Controls on the refused address and another one.
  const unpaid = await send(J, {});
  ok(unpaid.status === 402, `control: the refused address's unpaid price check still reads its 402 quote (${unpaid.status})`);
  const s0 = settles;
  const good = await send("198.51.100.71", { "payment-signature": credential(PAYER) });
  ok(good.status === 200 && settles === s0 + 1, `control: a valid payment from another address is served and settles (${good.status}, settles ${s0} -> ${settles})`);

  // 2. The other credential headers, each from its own address.
  const r2 = await junkUntil429("203.0.113.72", () => ({ "x-payment": credential(JUNK) }), N + 5);
  ok(r2.refusedAt === N + 1, `junk X-PAYMENT: 429 at ${r2.refusedAt} (${N} refused first)`);
  const mpp = () => ({ authorization: `Payment ${Buffer.from(JSON.stringify({ challenge: { id: "x", method: "tempo", intent: "charge", request: "e30" }, payload: { type: "transaction", signature: "0x00" } })).toString("base64url")}` });
  const r3 = await junkUntil429("203.0.113.73", mpp, N + 5);
  ok(r3.refusedAt === N + 1, `junk Authorization: Payment: 429 at ${r3.refusedAt} (${N} refused first)`);

  // 3. A payment that verifies never spends the budget.
  const K = "203.0.113.74";
  for (let i = 0; i < N - 1; i++) await send(K, { "payment-signature": credential(JUNK) });
  const s1 = settles;
  const paid = [];
  for (let i = 0; i < 3; i++) paid.push((await send(K, { "payment-signature": credential(PAYER) })).status);
  ok(paid.every((c) => c === 200) && settles === s1 + 3, `an address one short of the budget pays three times, served and settled each time (${paid.join(",")}; settles ${s1} -> ${settles})`);
  const last = await send(K, { "payment-signature": credential(JUNK) });
  const over = await send(K, { "payment-signature": credential(JUNK) });
  ok(last.status === 402 && over.status === 429, `control: its next junk header is still answered 402 and the one after it 429 (${last.status}, ${over.status})`);
} catch (e) {
  ok(false, `unexpected error: ${e?.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);
