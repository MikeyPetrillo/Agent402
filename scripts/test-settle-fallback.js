#!/usr/bin/env node
// Offline test for the settle-fallback chain in src/payments.js:
// Solvador first on the networks it advertises, then PayAI on the networks it
// can settle, then Solvador as the ungated last resort elsewhere (order set
// 2026-09-18: the cheaper fallback runs first).
//
// The property that must never regress is the double-settle gate: a fallback
// facilitator is only tried when every earlier settler PROVABLY did not
// broadcast (an HTTP 402 from /settle, or a billing refusal on our facilitator
// account). A timeout or 5xx anywhere in the chain means a transfer may already
// be on-chain, and trying anyone else could charge the buyer twice. The unit
// half drives the real registerFacilitatorFailureHooks against stub facilitator
// clients; the last part boots a paid server against stub facilitators to
// prove the caller path.
// The booted servers settle fixed nonces and transaction hashes: a settle
// claim or replay record that an earlier run left in Redis refuses the same
// credential (409) or the same recovered transaction on the next run. Every
// server here runs on in-process state whatever the calling shell exports.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { strict as assert } from "node:assert";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { SettleError } from "@x402/core/types";
import { bootServer } from "./lib/boot-server.js";
import {
  registerFacilitatorFailureHooks,
  fallbackCandidatesFor,
  isPreBroadcastSettleRejection,
  isRevertedAuthorizationTransfer,
  isRetryableSettleRefusal,
  facilitatorUrlList,
} from "../src/payments.js";
import { waitUntil } from "./lib/wait-until.js";

let failures = 0;
const check = (name, fn) => {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ok   ${name}`))
    .catch((e) => { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); });
};

// A fake x402ResourceServer capturing the hooks the real one would run.
function fakeServer() {
  const hooks = {};
  return {
    hooks,
    onVerifyFailure(fn) { hooks.verifyFailure = fn; return this; },
    onAfterSettle(fn) { hooks.afterSettle = fn; return this; },
    onSettleFailure(fn) { hooks.settleFailure = fn; return this; },
  };
}
const client = (name, behavior, log) => ({
  settle: async () => {
    log.push(name);
    return behavior(); // return a result, or throw
  },
});
const rejection402 = () => Object.assign(new Error("settle failed (402)"), { status: 402 });
const timeout = () => Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
const ctx = (network, error) => ({
  requirements: { network, scheme: "exact" },
  paymentPayload: { p: 1 },
  error,
});
const SEI = "eip155:1329"; // PayAI settles it, Solvador does not advertise it
const NOBODY = "eip155:999999"; // neither advertises it

console.log("settle-fallback chain");

await check("gate: 402-class is pre-broadcast, timeout/5xx is not", () => {
  assert.equal(isPreBroadcastSettleRejection(rejection402()), true);
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("payment-method-required"), {})), true);
  assert.equal(isPreBroadcastSettleRejection(timeout()), false);
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("500 upstream"), { status: 500 })), false);
  assert.equal(isPreBroadcastSettleRejection(null), false);
});

await check("candidates: Solvador first where it advertises, PayAI where it can settle, each skipped elsewhere", () => {
  const pa = {}, sv = {};
  // Base, Polygon, Arbitrum, Avalanche, Solana: both advertise; the cheaper one runs first.
  for (const net of ["eip155:8453", "eip155:137", "eip155:42161", "eip155:43114", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]) {
    assert.deepEqual(fallbackCandidatesFor(net, pa, sv).map((c) => c.name), ["Solvador", "PayAI"], net);
  }
  // Celo, Monad, Robinhood: PayAI cannot settle them; Solvador advertises them and is the only candidate.
  for (const net of ["eip155:42220", "eip155:143", "eip155:4663"]) {
    assert.deepEqual(fallbackCandidatesFor(net, pa, sv).map((c) => c.name), ["Solvador"], net);
  }
  // Sei: PayAI settles it, Solvador does not advertise it, so Solvador keeps the ungated LAST slot.
  assert.deepEqual(fallbackCandidatesFor(SEI, pa, sv).map((c) => c.name), ["PayAI", "Solvador"]);
  // A network neither advertises: Solvador alone, as the last resort it always was.
  assert.deepEqual(fallbackCandidatesFor(NOBODY, pa, sv).map((c) => c.name), ["Solvador"]);
  assert.deepEqual(fallbackCandidatesFor("eip155:8453", pa, null).map((c) => c.name), ["PayAI"]);
  assert.deepEqual(fallbackCandidatesFor("eip155:8453", null, sv).map((c) => c.name), ["Solvador"]);
  assert.deepEqual(fallbackCandidatesFor("eip155:8453", null, null), []);
});

await check("candidates: a network whose primary is Solvador falls back to its own named client, never back to Solvador", () => {
  const pa = {}, sv = {}, celo = {};
  const ov = { "eip155:42220": [{ name: "Celo", client: celo }] };
  assert.deepEqual(fallbackCandidatesFor("eip155:42220", pa, sv, ov).map((c) => c.name), ["Celo"]);
  assert.equal(fallbackCandidatesFor("eip155:42220", pa, sv, ov)[0].client, celo);
  assert.deepEqual(fallbackCandidatesFor("eip155:42220", pa, sv, { "eip155:42220": [] }), [], "no Celo client: no fallback rather than a repeat");
  assert.deepEqual(fallbackCandidatesFor("eip155:8453", pa, sv, ov).map((c) => c.name), ["Solvador", "PayAI"], "other networks keep their chain");
});

await check("source: the order is derived from SOLVADOR_SETTLE_NETWORKS, Solvador pushed before PayAI, and the boot line says so", () => {
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  assert.match(src, /const SOLVADOR_SETTLE_NETWORKS = new Set\(\[/, "Solvador has an allowlist (it runs first, so a wasted attempt would mask PayAI)");
  const fn = src.slice(src.indexOf("export function fallbackCandidatesFor("), src.indexOf("\n}", src.indexOf("export function fallbackCandidatesFor(")));
  const solvadorFirst = fn.indexOf('name: "Solvador"');
  const payai = fn.indexOf('name: "PayAI"');
  assert.ok(solvadorFirst > -1 && payai > -1 && solvadorFirst < payai, "Solvador is pushed before PayAI in fallbackCandidatesFor");
  assert.match(fn, /SOLVADOR_SETTLE_NETWORKS\.has\(network\)/, "the Solvador-first slot is gated on its advertised networks");
  assert.match(fn, /PAYAI_SETTLE_NETWORKS\.has\(network\)/, "PayAI stays gated on the networks it can settle");
  assert.match(src, /Settle fallback: ON - chain \$\{solvadorClient \? "Solvador/, "the boot log names Solvador first");
});

// The shapes @x402/core 2.28 actually throws. HTTPFacilitatorClient builds a
// SettleError(response.status, body) for a non-2xx JSON /settle body (field
// `statusCode`, never `status`); a 200 {success:false} becomes a SettleError
// with a synthetic statusCode 500 (settleResponseToError). The Celo
// facilitator's out-of-funds answer carries no errorReason, so its message
// reads "unknown reason: Out of mainnet settlement funds ...".
const settleError = (statusCode, body) => new SettleError(statusCode, { success: false, transaction: "", network: "eip155:42220", ...body });
const celoOutOfFunds = (statusCode = 402) => settleError(statusCode, { errorMessage: "Out of mainnet settlement funds (this settlement costs 1 micro-USD). Top up at the dashboard." });

await check("gate: SettleError statusCode 402 is pre-broadcast (the field @x402/core sets)", () => {
  const e = settleError(402, { errorReason: "payment_required" });
  assert.equal(e.status, undefined, "the vendor error carries statusCode, not status");
  assert.equal(isPreBroadcastSettleRejection(e), true);
});

await check("gate: billing refusals on our account are pre-broadcast, whatever the status", () => {
  for (const st of [402, 403, 400, 500]) assert.equal(isPreBroadcastSettleRejection(celoOutOfFunds(st)), true, `Celo out-of-funds ${st}`);
  // The labelled form the diagnostics wrapper leaves (prefix only, fields kept).
  const labelled = celoOutOfFunds(403); labelled.message = `[Celo (https://facilitator.example)] ${labelled.message}`;
  assert.equal(isPreBroadcastSettleRejection(labelled), true);
  assert.equal(isPreBroadcastSettleRejection(settleError(403, { errorReason: "free_tier_exhausted" })), true, "PayAI free_tier_exhausted");
  assert.equal(isPreBroadcastSettleRejection(settleError(500, { errorReason: "insufficient_credits" })), true, "insufficient_credits");
  assert.equal(isPreBroadcastSettleRejection(settleError(403, { errorReason: "unexpected_error", errorMessage: "payment-method-required" })), true, "CDP payment-method-required");
});

await check("gate: 5xx, timeouts, aborts, network errors and other wording are NOT pre-broadcast", () => {
  assert.equal(isPreBroadcastSettleRejection(settleError(500, { errorReason: "unexpected_error", errorMessage: "upstream 502" })), false, "SettleError 500");
  assert.equal(isPreBroadcastSettleRejection(settleError(503, {})), false, "SettleError 503 with no words");
  assert.equal(isPreBroadcastSettleRejection(settleError(400, { errorReason: "invalid_payload" })), false, "SettleError 400");
  assert.equal(isPreBroadcastSettleRejection(new Error("Facilitator settle failed (500): <html>bad gateway</html>")), false, "plain 500");
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), false, "abort");
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("Facilitator settle timed out"), { name: "TimeoutError" })), false, "timeout");
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } })), false, "socket");
  // Billing words riding on a transport failure prove nothing.
  assert.equal(isPreBroadcastSettleRejection(Object.assign(new Error("insufficient_credits"), { code: "ETIMEDOUT" })), false, "timeout with billing words");
  // A payment verdict is never relabelled by words in its message.
  assert.equal(isPreBroadcastSettleRejection(settleError(500, { errorReason: "transaction_failed", errorMessage: "out of mainnet settlement funds" })), false, "verdict");
  assert.equal(isPreBroadcastSettleRejection(settleError(500, { errorReason: "insufficient_funds" })), false, "the buyer's insufficient_funds");
  // A refusal naming a transaction may be on-chain, whatever it says.
  assert.equal(isPreBroadcastSettleRejection(new SettleError(402, { success: false, errorReason: "insufficient_credits", transaction: "0x" + "ab".repeat(32), network: "eip155:42220" })), false, "names a tx");
});

async function run({ flag, primaryError, payai, solvador, network = "eip155:8453" }) {
  const prev = process.env.PAYMENT_SETTLE_FALLBACK;
  process.env.PAYMENT_SETTLE_FALLBACK = flag ? "true" : "";
  const calls = [];
  const s = fakeServer();
  registerFacilitatorFailureHooks(
    s,
    payai ? client("PayAI", payai, calls) : null,
    solvador ? client("Solvador", solvador, calls) : null,
  );
  const out = await s.hooks.settleFailure(ctx(network, primaryError));
  if (prev === undefined) delete process.env.PAYMENT_SETTLE_FALLBACK;
  else process.env.PAYMENT_SETTLE_FALLBACK = prev;
  return { out, calls };
}

await check("flag off: nothing is ever tried", async () => {
  const { out, calls } = await run({ flag: false, primaryError: rejection402(), payai: () => ({ success: true }), solvador: () => ({ success: true }) });
  assert.equal(out, undefined);
  assert.deepEqual(calls, []);
});

await check("primary timeout: no fallback at all (may have broadcast)", async () => {
  const { out, calls } = await run({ flag: true, primaryError: timeout(), payai: () => ({ success: true }), solvador: () => ({ success: true }) });
  assert.equal(out, undefined);
  assert.deepEqual(calls, []);
});

await check("primary 402 on Base: Solvador recovers, PayAI never touched (never billed)", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: () => ({ success: true, tx: "0xabc" }), payai: () => { throw new Error("should not be called"); } });
  assert.equal(out?.recovered, true);
  assert.deepEqual(calls, ["Solvador"]);
});

await check("Solvador rejects 402-clean: chain continues, PayAI recovers", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: () => { throw rejection402(); }, payai: () => ({ success: true, tx: "0xdef" }) });
  assert.equal(out?.recovered, true);
  assert.deepEqual(calls, ["Solvador", "PayAI"]);
});

await check("THE gate: Solvador timeout STOPS the chain - PayAI must not run", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: () => { throw timeout(); }, payai: () => ({ success: true }) });
  assert.equal(out, undefined, "a recovery after an ambiguous failure would risk a double-charge");
  assert.deepEqual(calls, ["Solvador"], "PayAI ran after an ambiguous Solvador failure");
});

await check("Sei: PayAI first (Solvador does not advertise it), Solvador still the last resort on a clean PayAI 402", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), network: SEI, payai: () => { throw rejection402(); }, solvador: () => ({ success: true }) });
  assert.equal(out?.recovered, true);
  assert.deepEqual(calls, ["PayAI", "Solvador"]);
});

await check("Celo goes straight to Solvador (PayAI cannot settle it)", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), network: "eip155:42220", payai: () => { throw new Error("should not be called"); }, solvador: () => ({ success: true }) });
  assert.equal(out?.recovered, true);
  assert.deepEqual(calls, ["Solvador"]);
});

await check("thrown 400 (invalid-payload class) never falls back - 402 only", async () => {
  const err400 = Object.assign(new Error("settle failed (400) invalid payload"), { status: 400 });
  assert.equal(isPreBroadcastSettleRejection(err400), false);
  const { out, calls } = await run({ flag: true, primaryError: err400, payai: () => ({ success: true }), solvador: () => ({ success: true }) });
  assert.equal(out, undefined);
  assert.deepEqual(calls, []);
});

await check("graceful {success:false} rejections route to afterSettle, never the fallback", async () => {
  // Verified against @x402/core's settlePayment: a facilitator returning
  // { success:false } RETURNS normally - the onSettleFailure catch block is
  // never reached - so buyer-side failures (insufficient_funds, simulation
  // failed, failed on-chain) structurally cannot trigger a fallback settle.
  const prev = process.env.PAYMENT_SETTLE_FALLBACK;
  process.env.PAYMENT_SETTLE_FALLBACK = "true";
  const calls = [];
  const s = fakeServer();
  registerFacilitatorFailureHooks(
    s,
    client("PayAI", () => ({ success: true }), calls),
    client("Solvador", () => ({ success: true }), calls),
  );
  await s.hooks.afterSettle({ requirements: { network: "eip155:8453", scheme: "exact" }, result: { success: false, errorReason: "insufficient_funds" } });
  if (prev === undefined) delete process.env.PAYMENT_SETTLE_FALLBACK;
  else process.env.PAYMENT_SETTLE_FALLBACK = prev;
  assert.deepEqual(calls, [], "a graceful rejection must never reach a fallback client");
});

await check("no Solvador key: behavior is exactly the old PayAI-only chain", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), payai: () => { throw rejection402(); }, solvador: null });
  assert.equal(out, undefined);
  assert.deepEqual(calls, ["PayAI"]);
});

await check("Celo out-of-funds SettleError (statusCode, no errorReason): Solvador recovers", async () => {
  const { out, calls } = await run({ flag: true, primaryError: celoOutOfFunds(402), network: "eip155:42220", payai: () => { throw new Error("should not be called"); }, solvador: () => ({ success: true, transaction: "0x01", network: "eip155:42220" }) });
  assert.equal(out?.recovered, true);
  assert.equal(out?.result?.success, true);
  assert.deepEqual(calls, ["Solvador"]);
});

await check("primary SettleError 402 on Base: falls back", async () => {
  const { out, calls } = await run({ flag: true, primaryError: settleError(402, { errorReason: "payment_required" }), solvador: () => ({ success: true }), payai: () => ({ success: true }) });
  assert.equal(out?.recovered, true);
  assert.deepEqual(calls, ["Solvador"]);
});

await check("primary SettleError 5xx or timeout: NO fallback", async () => {
  for (const e of [settleError(502, { errorReason: "unexpected_error" }), Object.assign(new Error("Facilitator settle timed out"), { name: "TimeoutError" })]) {
    const { out, calls } = await run({ flag: true, primaryError: e, network: "eip155:42220", solvador: () => ({ success: true }) });
    assert.equal(out, undefined, e.message);
    assert.deepEqual(calls, [], e.message);
  }
});

await check("fallback refuses pre-broadcast (thrown SettleError 402 or billing): next candidate runs", async () => {
  for (const refuse of [() => { throw settleError(402, {}); }, () => { throw settleError(403, { errorReason: "insufficient_credits" }); }]) {
    const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: refuse, payai: () => ({ success: true }) });
    assert.equal(out?.recovered, true);
    assert.deepEqual(calls, ["Solvador", "PayAI"]);
  }
});

await check("fallback graceful 200 billing refusal: next candidate runs", async () => {
  const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: () => ({ success: false, errorReason: "insufficient_credits", transaction: "" }), payai: () => ({ success: true }) });
  assert.equal(out?.recovered, true);
  assert.equal(out?.result?.success, true);
  assert.deepEqual(calls, ["Solvador", "PayAI"]);
});

await check("fallback ambiguous failure (SettleError 5xx, graceful non-billing): chain STOPS, never 'recovered' with a failure", async () => {
  const ambiguous = [
    () => { throw settleError(500, { errorReason: "unexpected_error" }); },
    () => ({ success: false, errorReason: "transaction_failed", transaction: "0x" + "cd".repeat(32) }),
    () => ({ success: false, errorReason: "unexpected_error" }),
  ];
  for (const f of ambiguous) {
    const { out, calls } = await run({ flag: true, primaryError: rejection402(), solvador: f, payai: () => ({ success: true }) });
    assert.equal(out, undefined);
    assert.deepEqual(calls, ["Solvador"]);
  }
});

await check("source: the gate reuses payment-reject's billing classifier and reads statusCode", () => {
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  const start = src.indexOf("export function isPreBroadcastSettleRejection(");
  const fn = src.slice(start, src.indexOf("\n}", start));
  assert.match(fn, /err\.statusCode === 402/);
  assert.match(fn, /isBillingRefusalReceipt\(/);
});

// THE CALLER PATH. A paid server with Celo as the primary facilitator (a stub
// that verifies and then refuses /settle the way the real one does when the
// account is out of funds) and Solvador as the fallback (a stub that settles).
// A buyer paying on Celo must get a 200, exactly one settlement must land
// (Solvador's), the receipt names Celo, and the sale is booked on Celo with
// Solvador's tx. The control: a Celo 5xx never reaches Solvador and the buyer
// gets a 402 (not charged).
await (async () => {
  const CELO = "eip155:42220";
  const SV_TX = "0x" + "5e".repeat(32);
  const st = { celoSettles: 0, svSettles: 0, celoMode: "out-of-funds", svBody: null };
  const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const stub = (handler) => createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } handler(req, res, body); });
  });
  const payerOf = (body) => body?.paymentPayload?.payload?.authorization?.from;
  const baseFac = stub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return json(res, 404, {});
  });
  const celoFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") {
      st.celoSettles++;
      if (req.headers["x-api-key"] !== "celo-test-key") return json(res, 401, { error: "unauthorized" });
      if (st.celoMode === "out-of-funds" || st.celoMode === "out-of-funds-403") return json(res, st.celoMode === "out-of-funds" ? 402 : 403, { success: false, errorMessage: "Out of mainnet settlement funds (this settlement costs 1 micro-USD). Top up at the dashboard.", transaction: "", network: CELO });
      return json(res, 502, { success: false, errorReason: "unexpected_error", errorMessage: "upstream", transaction: "", network: CELO });
    }
    return json(res, 404, {});
  });
  const svFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/settle") {
      st.svSettles++; st.svBody = body;
      if (req.headers["x-api-key"] !== "solvador-test-key") return json(res, 401, { error: "unauthorized" });
      // A real settlement is one transaction each: a recovered tx another
      // request already holds is never served twice (settlement claims).
      const tx = st.svSettles === 1 ? SV_TX : "0x" + st.svSettles.toString(16).padStart(64, "0");
      return json(res, 200, { success: true, transaction: tx, network: CELO, payer: payerOf(body) });
    }
    return json(res, 404, {});
  });
  await Promise.all([baseFac, celoFac, svFac].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [BASE_FAC, CELO_FAC, SV_FAC] = [baseFac, celoFac, svFac].map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-settle-fallback-"));
  const salesDb = join(tmp, "sales.db");
  // Its nonces count from 1: on a Redis another suite shares, the replay
  // guard (keyed on the nonce) would keep them consumed for that suite too.
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "settle-fallback", readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", FREE_MODE: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      PAYMENT_NETWORKS: "base,celo",
      CELO_FACILITATOR_URL: `http://127.0.0.1:${CELO_FAC}`, CELO_FACILITATOR_KEY: "celo-test-key",
      SOLVADOR_KEY: "solvador-test-key", SOLVADOR_FACILITATOR_URL: `http://127.0.0.1:${SV_FAC}`,
      PAYMENT_SETTLE_FALLBACK: "true", SALES_LEDGER_DB: salesDb,
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  const log = [];
  const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) log.push(l.slice(0, 400)); if (log.length > 200) log.splice(0, log.length - 200); };
  keep(srv.log());
  proc.stdout.on("data", keep); proc.stderr.on("data", keep);
  let nonce = 0;
  const PAYER = "0x00000000000000000000000000000000000000c7";
  const credential = (accepted) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (++nonce).toString(16).padStart(64, "0") } },
  })).toString("base64");
  const PATH = "/api/demand-radar?limit=1"; // wallet-only, answers from local state
  const failuresBefore = failures;
  try {
    let up = false;
    await waitUntil(async () => { try { up = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
    await check("e2e: the paid server boots with the Solvador fallback on", async () => {
      assert.ok(up, "server never came up inside the 120 s deadline");
      assert.ok(log.some((l) => /Settle fallback: ON - chain Solvador/.test(l)), "boot line names the Solvador fallback");
    });
    let accepted;
    await check("e2e: an unpaid call offers exact on Celo USDC", async () => {
      const r = await fetch(`${B}${PATH}`);
      assert.equal(r.status, 402);
      const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
      accepted = (req402.accepts || []).find((a) => a.network === CELO);
      assert.ok(accepted, `no Celo accept in ${JSON.stringify((req402.accepts || []).map((a) => a.network))}`);
    });
    await check("e2e: Celo refuses out-of-funds -> Solvador settles once -> buyer gets 200, booked on Celo with Solvador's tx", async () => {
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 200, `status ${r.status}`);
      assert.equal(st.celoSettles, 1, "the primary was asked once");
      assert.equal(st.svSettles, 1, "exactly one fallback settle");
      // Solvador was handed the requirements the buyer signed: Celo USDC to our payTo.
      assert.equal(st.svBody?.paymentRequirements?.network, CELO);
      assert.equal(String(st.svBody?.paymentRequirements?.asset).toLowerCase(), String(accepted.asset).toLowerCase());
      assert.equal(String(st.svBody?.paymentRequirements?.payTo).toLowerCase(), String(accepted.payTo).toLowerCase());
      const receipt = JSON.parse(Buffer.from(r.headers.get("payment-response"), "base64").toString("utf8"));
      assert.equal(receipt.success, true);
      assert.equal(receipt.transaction, SV_TX);
      assert.equal(receipt.network, CELO);
      assert.ok(log.some((l) => /recovered eip155:42220 settlement via Solvador fallback/.test(l)), "the recovery is logged");
      const { default: Database } = await import("better-sqlite3");
      let row = null;
      await waitUntil(() => {
        try { const db = new Database(salesDb, { readonly: true }); row = db.prepare("SELECT rail, network, tx, payer FROM sales WHERE tx = ?").get(SV_TX) || null; db.close(); } catch { /* not written yet */ }
        return !!row;
      }, { stepMs: 250 });
      assert.ok(row, "the sale is in the ledger inside the 60 s deadline");
      assert.equal(row.rail, "usdc");
      // The ledger's chain name comes from the settle receipt (networkFromPaymentResponse), as for any Celo sale.
      assert.equal(row.network, "celo");
      assert.equal(String(row.payer).toLowerCase(), PAYER);
    });
    await check("e2e: the same out-of-funds wording on a non-402 status still falls back once (the wording is the proof)", async () => {
      st.celoMode = "out-of-funds-403";
      const sv = st.svSettles, celo = st.celoSettles;
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 200, `status ${r.status}`);
      assert.equal(st.celoSettles, celo + 1);
      assert.equal(st.svSettles, sv + 1, "exactly one fallback settle");
    });
    await check("e2e control: a Celo 5xx never reaches Solvador, the buyer gets 402 (not charged)", async () => {
      st.celoMode = "5xx";
      const sv = st.svSettles, celo = st.celoSettles;
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 402, `status ${r.status}`);
      assert.equal(st.celoSettles, celo + 1);
      assert.equal(st.svSettles, sv, "Solvador must not run after an ambiguous primary failure");
    });
  } finally {
    if (failures > failuresBefore) for (const l of log.slice(-40)) console.log("  server:", l);
    proc.kill("SIGKILL");
    for (const s of [baseFac, celoFac, svFac]) s.close();
    rmSync(tmp, { recursive: true, force: true });
  }
})();

// Booted, with the Celo settle demotion (src/settle-demotion.js) wrapping the
// primary: one settle asks each facilitator at most once, a refusal is
// recorded once (a graceful {success:false} included, which @x402/core hands
// the failure hook as a new SettleError), and nothing is settled after an
// ambiguous failure. SETTLE_DEMOTE_AFTER=1 demotes Celo on its first refusal.
await (async () => {
  const CELO = "eip155:42220";
  const OP = "settle-demotion-wiring-operator-token-0123456789";
  const SV_TX = "0x" + "5f".repeat(32);
  const st = { celo: 0, sv: 0, svMode: "out-of-funds", order: [] };
  const OUT_OF_FUNDS = { success: false, errorMessage: "Out of mainnet settlement funds (this settlement costs 1 micro-USD). Top up at the dashboard.", transaction: "", network: CELO };
  const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const stub = (handler) => createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } handler(req, res, body); });
  });
  const payerOf = (body) => body?.paymentPayload?.payload?.authorization?.from;
  const baseFac = stub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return json(res, 404, {});
  });
  const celoFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") { st.celo++; st.order.push("celo"); return json(res, 200, { ...OUT_OF_FUNDS, payer: payerOf(body) }); }
    return json(res, 404, {});
  });
  const svFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/settle") {
      st.sv++; st.order.push("solvador");
      if (st.svMode === "5xx") return json(res, 500, { success: false, errorReason: "unexpected_error", errorMessage: "upstream", transaction: "", network: CELO });
      if (st.svMode === "ok") return json(res, 200, { success: true, transaction: SV_TX, network: CELO, payer: payerOf(body) });
      return json(res, 200, { ...OUT_OF_FUNDS, payer: payerOf(body) });
    }
    return json(res, 404, {});
  });
  await Promise.all([baseFac, celoFac, svFac].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [BASE_FAC, CELO_FAC, SV_FAC] = [baseFac, celoFac, svFac].map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-settle-demotion-"));
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "settle-fallback", readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", FREE_MODE: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      PAYMENT_NETWORKS: "base,celo",
      CELO_FACILITATOR_URL: `http://127.0.0.1:${CELO_FAC}`, CELO_FACILITATOR_KEY: "celo-test-key",
      SOLVADOR_KEY: "solvador-test-key", SOLVADOR_FACILITATOR_URL: `http://127.0.0.1:${SV_FAC}`, SOLVADOR_CELO_PRIMARY: "",
      PAYMENT_SETTLE_FALLBACK: "true", SETTLE_DEMOTE_AFTER: "1", SETTLE_DEMOTE_COOLDOWN_MS: "600000",
      AGENT402_OPERATOR_TOKEN: OP, SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp,
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  const log = [];
  const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) log.push(l.slice(0, 400)); if (log.length > 200) log.splice(0, log.length - 200); };
  keep(srv.log());
  proc.stdout.on("data", keep); proc.stderr.on("data", keep);
  let nonce = 0;
  const credential = (accepted) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: `0x${(0xd00 + ++nonce).toString(16).padStart(40, "0")}`, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x7700 + nonce).toString(16).padStart(64, "0") } },
  })).toString("base64");
  const PATH = "/api/demand-radar?limit=1";
  const refusals = async () => {
    const j = await (await fetch(`${B}/__operator/tool-failures.json`, { headers: { Authorization: `Bearer ${OP}` } })).json();
    return (j.facilitatorRefusals || []).filter((r) => r.network === CELO);
  };
  const failuresBefore = failures;
  try {
    let up = false;
    await waitUntil(async () => { try { up = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
    let accepted;
    await check("demotion e2e: the paid server boots and offers Celo", async () => {
      assert.ok(up, "server never came up inside the 120 s deadline");
      const r = await fetch(`${B}${PATH}`);
      assert.equal(r.status, 402);
      const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
      accepted = (req402.accepts || []).find((a) => a.network === CELO);
      assert.ok(accepted, "a Celo accept");
    });
    const pay = async () => { const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } }); await r.text(); return r.status; };
    await check("demotion e2e: Celo's graceful refusal is recorded once, then the fallback asks Solvador once", async () => {
      st.order.length = 0;
      assert.equal(await pay(), 402);
      assert.deepEqual(st.order, ["celo", "solvador"], "primary, then the fallback, once each");
      const r = await refusals();
      assert.equal(r.length, 2, `one refusal each for Celo and Solvador (${JSON.stringify(r.map((x) => x.facilitator))})`);
      assert.ok(log.some((l) => /\[settle-demotion\] Celo demoted on eip155:42220/.test(l)), "Celo is demoted");
    });
    await check("demotion e2e: while demoted, Solvador first, then Celo, each asked once; each refusal recorded once", async () => {
      st.order.length = 0;
      assert.equal(await pay(), 402);
      assert.deepEqual(st.order, ["solvador", "celo"], `each facilitator asked once (${st.order.join(",")})`);
      const r = await refusals();
      assert.equal(r.length, 4, `two more refusals, not four (${r.length})`);
    });
    await check("demotion e2e: an ambiguous failure at the alternate stops the settle there", async () => {
      st.svMode = "5xx";
      st.order.length = 0;
      assert.equal(await pay(), 402);
      assert.deepEqual(st.order, ["solvador"], `nobody is asked after a 5xx that may have broadcast (${st.order.join(",")})`);
    });
    await check("demotion e2e control: the alternate settling while Celo is demoted answers 200", async () => {
      st.svMode = "ok";
      st.order.length = 0;
      assert.equal(await pay(), 200);
      assert.deepEqual(st.order, ["solvador"]);
    });
  } finally {
    if (failures > failuresBefore) for (const l of log.slice(-40)) console.log("  server:", l);
    proc.kill("SIGKILL");
    for (const s of [baseFac, celoFac, svFac]) s.close();
    rmSync(tmp, { recursive: true, force: true });
  }
})();

// Booted: a fallback's success after the primary's pending answers is not the
// library's retry. Solvador is Celo's primary (wrapped, noted) and answers
// pending with a transaction, then refuses before broadcasting on the
// library's retry; the Celo facilitator, the fallback, settles. The primary's
// pending answer is never proven, so it is counted fallbackSettled and is not
// forgiven (no retrySettled, no forgivenPending).
await (async () => {
  const CELO = "eip155:42220";
  const OP = "pending-fallback-operator-token-0123456789abcdef";
  const PEND_TX = "0x" + "7a".repeat(32);
  const CELO_TX = "0x" + "7b".repeat(32);
  const st = { sv: 0, celo: 0 };
  const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const stub = (handler) => createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } handler(req, res, body); });
  });
  const payerOf = (body) => body?.paymentPayload?.payload?.authorization?.from;
  const baseFac = stub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    // The Celo receipt read: never mined.
    if (req.url === "/celo-rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: null });
    if (req.url === "/rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return json(res, 404, {});
  });
  const svFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") {
      st.sv++;
      if (st.sv % 2 === 1) return json(res, 500, { success: false, errorReason: "settlement_pending", errorMessage: "transaction did not confirm in time: context deadline exceeded", transaction: PEND_TX, network: CELO, payer: payerOf(body) });
      return json(res, 402, { success: false, errorMessage: "Out of mainnet settlement funds (this settlement costs 1 micro-USD). Top up at the dashboard.", transaction: "", network: CELO });
    }
    return json(res, 404, {});
  });
  const celoFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CELO }], extensions: [], signers: {} });
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") { st.celo++; return json(res, 200, { success: true, transaction: CELO_TX, network: CELO, payer: payerOf(body) }); }
    return json(res, 404, {});
  });
  await Promise.all([baseFac, celoFac, svFac].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [BASE_FAC, CELO_FAC, SV_FAC] = [baseFac, celoFac, svFac].map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-pending-fallback-"));
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "settle-fallback", readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", FREE_MODE: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      PAYMENT_NETWORKS: "base,celo",
      CELO_FACILITATOR_URL: `http://127.0.0.1:${CELO_FAC}`, CELO_FACILITATOR_KEY: "celo-test-key",
      SOLVADOR_KEY: "solvador-test-key", SOLVADOR_FACILITATOR_URL: `http://127.0.0.1:${SV_FAC}`, SOLVADOR_CELO_PRIMARY: "on",
      EVM_RPC_42220: `http://127.0.0.1:${BASE_FAC}/celo-rpc`, PENDING_SETTLE_RECEIPT_WAIT_MS: "600", PENDING_SETTLE_POLL_MS: "250",
      PAYMENT_SETTLE_FALLBACK: "true",
      AGENT402_OPERATOR_TOKEN: OP, SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp, LATE_SETTLE_FILE: join(tmp, "late.json"),
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  const log = [];
  const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) log.push(l.slice(0, 400)); if (log.length > 200) log.splice(0, log.length - 200); };
  keep(srv.log());
  proc.stdout.on("data", keep); proc.stderr.on("data", keep);
  const credential = (accepted) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x" + "e1".repeat(20), to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + "8801".padStart(64, "0") } },
  })).toString("base64");
  const PATH = "/api/demand-radar?limit=1";
  const failuresBefore = failures;
  try {
    let up = false;
    await waitUntil(async () => { try { up = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
    await check("pending fallback e2e: Solvador pending then refused, Celo settles -> 200; counted fallbackSettled, never retrySettled", async () => {
      assert.ok(up, "server never came up inside the 120 s deadline");
      const r0 = await fetch(`${B}${PATH}`);
      assert.equal(r0.status, 402);
      const req402 = JSON.parse(Buffer.from(r0.headers.get("payment-required"), "base64").toString("utf8"));
      const accepted = (req402.accepts || []).find((a) => a.network === CELO);
      assert.ok(accepted, "a Celo accept");
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 200, `status ${r.status}`);
      assert.equal(st.sv, 2, "the primary answered pending, then refused on the library's retry");
      assert.equal(st.celo, 1, "the fallback settled once");
      const j = await (await fetch(`${B}/__operator/tool-failures.json`, { headers: { Authorization: `Bearer ${OP}` } })).json();
      const day = j.pendingSettles?.totals?.day || {};
      assert.equal(day.fallbackSettled, 1, `fallbackSettled counted (${JSON.stringify(day)})`);
      assert.equal(day.retrySettled, 0, `not counted as the library's retry (${JSON.stringify(day)})`);
      assert.equal(day.forgivenPending, 0, `the primary's pending 5xx is not forgiven (${JSON.stringify(day)})`);
    });
  } finally {
    if (failures > failuresBefore) for (const l of log.slice(-40)) console.log("  server:", l);
    proc.kill("SIGKILL");
    for (const s of [baseFac, celoFac, svFac]) s.close();
    rmSync(tmp, { recursive: true, force: true });
  }
})();

// A FALLBACK's pending answer is read on chain like the primary's. Base: the
// primary refuses before broadcast (an HTTP 402, plain or a billing quota),
// Solvador (the fallback) broadcasts and answers settlement_pending with its
// transaction. A receipt that proves the transfer within the wait serves the
// call (200 naming the tx, counted recovered under Solvador). One that never
// lands is a 402 whose body says the transfer may still land and is then
// owed, names the transaction, and never says nothing was charged; the tx is
// booked in the late-settlement book under Solvador. A pending primary's
// unrecovered 402 carries the same explanation.
await (async () => {
  const { createHash } = await import("node:crypto");
  const BASE = "eip155:8453";
  const OP = "fallback-pending-read-operator-token-0123456789";
  const PENDING_MSG = "transaction did not confirm in time: context deadline exceeded";
  const AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
  const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const topic = (a) => "0x" + "0".repeat(24) + String(a).slice(2).toLowerCase();
  const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
  const txFor = (nonce, who) => "0x" + createHash("sha256").update(`${who}:${String(nonce).toLowerCase()}`).digest("hex");
  // primary: refuse402 | billing402 | pending.  fallback: pending-mined | pending-never (graceful 200)
  const st = { primary: "refuse402", fallback: "pending-mined", prim: 0, sv: 0, mineAfterMs: 600 };
  const pays = new Map(); // tx -> { payer, nonce, asset, amount, payTo, minedAt }
  const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const stub = (handler) => createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } handler(req, res, body); });
  });
  const remember = (tx, body) => {
    const a = body?.paymentPayload?.payload?.authorization || {};
    const rq = body?.paymentRequirements || {};
    if (!pays.has(tx)) pays.set(tx, { payer: a.from, nonce: a.nonce, asset: rq.asset, amount: rq.amount, payTo: rq.payTo, minedAt: st.fallback === "pending-mined" ? Date.now() + st.mineAfterMs : Infinity });
  };
  const baseFac = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} });
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: body?.paymentPayload?.payload?.authorization?.from });
    if (req.url === "/settle") {
      st.prim++;
      const from = body?.paymentPayload?.payload?.authorization?.from;
      if (st.primary === "billing402") return json(res, 402, { success: false, errorReason: "free_tier_exhausted", errorMessage: "free_tier_exhausted", transaction: "", network: BASE, payer: from });
      if (st.primary === "pending") {
        const tx = txFor(body?.paymentPayload?.payload?.authorization?.nonce, "primary");
        const keep = st.fallback; st.fallback = "pending-never"; remember(tx, body); st.fallback = keep;
        return json(res, 500, { success: false, errorReason: "settlement_pending", errorMessage: PENDING_MSG, transaction: tx, network: BASE, payer: from });
      }
      return json(res, 402, { success: false, errorReason: "unexpected_settle_error", errorMessage: "settle refused", transaction: "", network: BASE, payer: from });
    }
    if (req.url === "/evm-rpc") {
      const rpcReply = (result) => json(res, 200, { jsonrpc: "2.0", id: body.id ?? 1, result });
      if (body.method !== "eth_getTransactionReceipt") return rpcReply("0x0");
      const tx = String(body.params?.[0] || "").toLowerCase();
      const p = pays.get(tx);
      if (!p || !(p.minedAt <= Date.now())) return rpcReply(null);
      return rpcReply({
        status: "0x1", transactionHash: tx, blockNumber: "0x10",
        logs: [
          { address: p.asset, topics: [AUTH_USED, topic(p.payer), p.nonce], data: "0x" },
          { address: p.asset, topics: [TRANSFER, topic(p.payer), topic(p.payTo)], data: word(p.amount) },
        ],
      });
    }
    return json(res, 404, {});
  });
  const svFac = stub((req, res, body) => {
    // Solvador lists nothing here: it is only Base's settle fallback.
    if (req.url === "/supported") return json(res, 200, { kinds: [], extensions: [], signers: {} });
    if (req.url === "/settle") {
      st.sv++;
      const tx = txFor(body?.paymentPayload?.payload?.authorization?.nonce, "solvador");
      remember(tx, body);
      const answer = { success: false, errorReason: "settlement_pending", errorMessage: PENDING_MSG, transaction: tx, network: BASE, payer: body?.paymentPayload?.payload?.authorization?.from };
      return json(res, st.fallback === "pending-never" ? 200 : 500, answer);
    }
    return json(res, 404, {});
  });
  await Promise.all([baseFac, svFac].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [BASE_FAC, SV_FAC] = [baseFac, svFac].map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-fallback-pending-read-"));
  const LATE = join(tmp, "late.json");
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "settle-fallback", readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", FREE_MODE: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/evm-rpc`, EVM_RPC_8453: `http://127.0.0.1:${BASE_FAC}/evm-rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      SOLVADOR_KEY: "solvador-test-key", SOLVADOR_FACILITATOR_URL: `http://127.0.0.1:${SV_FAC}`,
      PAYMENT_SETTLE_FALLBACK: "true", PENDING_SETTLE_RECEIPT_WAIT_MS: "2500", PENDING_SETTLE_POLL_MS: "250",
      LATE_SETTLE_RECONCILE: "off", LATE_SETTLE_FILE: LATE,
      AGENT402_OPERATOR_TOKEN: OP, SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp, STATS_ALLOW_EPHEMERAL: "true",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  const log = [];
  const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) log.push(l.slice(0, 400)); if (log.length > 200) log.splice(0, log.length - 200); };
  keep(srv.log());
  proc.stdout.on("data", keep); proc.stderr.on("data", keep);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let n = 0;
  const PATH = "/api/hash";
  const BODY = JSON.stringify({ text: "x" });
  let accepted = null;
  const pay = async () => {
    n++;
    const nonce = word(BigInt(Date.now()) * 1000n + BigInt(n));
    const payer = "0x" + (0xf100 + n).toString(16).padStart(40, "0");
    const cred = Buffer.from(JSON.stringify({
      x402Version: 2, resource: accepted.resource, accepted,
      payload: { signature: "0x" + "11".repeat(65), authorization: { from: payer, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce } },
    })).toString("base64");
    const r = await fetch(`${B}${PATH}`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": cred }, body: BODY });
    const text = await r.text();
    let body = null; try { body = JSON.parse(text); } catch { /* not json */ }
    const hdr = r.headers.get("payment-response");
    const receipt = hdr ? JSON.parse(Buffer.from(hdr, "base64").toString("utf8")) : null;
    return { status: r.status, text, body, receipt, nonce, payer };
  };
  const pendingRow = async () => {
    const j = await (await fetch(`${B}/__operator/tool-failures.json`, { headers: { "X-Operator-Token": OP } })).json();
    const row = (j.pendingSettles?.rows || []).find((x) => x.network === BASE && x.facilitator === "Solvador");
    return row?.day || {};
  };
  const lateEntry = (tx) => {
    try { return Object.values(JSON.parse(readFileSync(LATE, "utf8")).pending || {}).find((e) => String(e.tx || "").toLowerCase() === tx.toLowerCase()) || null; } catch { return null; }
  };
  const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return !!(await fn()); };
  const assertExplained = (r, txs, label) => {
    assert.equal(r.status, 402, `${label}: status ${r.status}`);
    assert.ok(r.body && typeof r.body === "object", `${label}: a JSON body (${r.text.slice(0, 120)})`);
    assert.equal(r.body.reason, "settlement-unconfirmed", `${label}: reason (${r.text.slice(0, 300)})`);
    assert.equal(r.body.network, BASE, `${label}: network`);
    assert.deepEqual(r.body.transactions, txs, `${label}: the noted transactions`);
    assert.equal(typeof r.body.retry, "string", `${label}: a retry verb`);
    assert.match(r.body.hint, /may still land/, `${label}: the hint says the transfer may still land`);
    assert.match(r.body.hint, /owed/, `${label}: the hint says it is then owed`);
    assert.match(r.body.hint, /on-chain proof/, `${label}: repaid after on-chain proof`);
    assert.doesNotMatch(r.text, /not charged|nothing (?:was|is) charged|never charged/i, `${label}: never says nothing was charged`);
    assert.equal(r.body.error, undefined, `${label}: no error sentence ahead of the hint`);
    assert.ok(Buffer.byteLength(r.text) <= 2048, `${label}: the body stays small (${Buffer.byteLength(r.text)} bytes)`);
    assert.ok(r.receipt && r.receipt.success === false, `${label}: PAYMENT-RESPONSE still carries the failed receipt`);
  };
  const failuresBefore = failures;
  try {
    let up = false;
    await waitUntil(async () => { try { up = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
    await check("fallback pending e2e: boots, offers exact on Base", async () => {
      assert.ok(up, "server never came up inside the 120 s deadline");
      const r = await fetch(`${B}${PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: BODY });
      assert.equal(r.status, 402);
      const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
      accepted = (req402.accepts || []).find((a) => a.network === BASE && a.scheme === "exact");
      assert.ok(accepted, "a Base exact accept");
    });
    await check("fallback pending e2e: primary refuses pre-broadcast, the fallback's pending tx lands within the wait -> 200 naming it, counted under the fallback", async () => {
      st.primary = "refuse402"; st.fallback = "pending-mined";
      const before = await pendingRow();
      const p0 = st.prim, s0 = st.sv;
      const r = await pay();
      const tx = txFor(r.nonce, "solvador");
      assert.equal(r.status, 200, `status ${r.status} ${r.text.slice(0, 200)}`);
      assert.equal(r.receipt?.success, true);
      assert.equal(String(r.receipt?.transaction).toLowerCase(), tx);
      assert.equal(st.sv - s0, 1, "the fallback was asked once");
      assert.ok(st.prim - p0 >= 1, "the primary was asked");
      assert.ok(log.some((l) => l.includes(`tx ${tx}`) && /recovered eip155:8453 settlement after a pending answer/.test(l)), "the recovery is logged with the tx");
      const after = await pendingRow();
      assert.equal((after.recovered || 0) - (before.recovered || 0), 1, `counted recovered under Solvador (${JSON.stringify(after)})`);
      await sleep(300);
      assert.equal(lateEntry(tx), null, "nothing booked in the late-settlement book");
    });
    await check("fallback pending e2e: the fallback's pending tx never lands -> 402 explained, booked under the fallback", async () => {
      st.primary = "refuse402"; st.fallback = "pending-never";
      const before = await pendingRow();
      const r = await pay();
      const tx = txFor(r.nonce, "solvador");
      assertExplained(r, [tx], "never lands");
      const after = await pendingRow();
      assert.equal((after.notMined || 0) - (before.notMined || 0), 1, `counted notMined under Solvador (${JSON.stringify(after)})`);
      assert.ok(await waitFor(() => !!lateEntry(tx)), "the fallback's tx is booked in the late-settlement book");
      assert.equal(lateEntry(tx).via, "Solvador", `booked under the fallback (${lateEntry(tx)?.via})`);
    });
    await check("fallback pending e2e: a billing-quota primary refusal and an unlanded fallback tx never reads as 'nothing was charged'", async () => {
      st.primary = "billing402"; st.fallback = "pending-never";
      const r = await pay();
      const tx = txFor(r.nonce, "solvador");
      assertExplained(r, [tx], "billing primary");
      assert.notEqual(r.body.reason, "facilitator-quota");
    });
    await check("pending primary e2e: the primary's unrecovered pending tx -> 402 explained with that tx; the fallback is never asked", async () => {
      st.primary = "pending";
      const s0 = st.sv;
      const r = await pay();
      const tx = txFor(r.nonce, "primary");
      assertExplained(r, [tx], "pending primary");
      assert.equal(st.sv, s0, "no fallback after a pending answer");
    });
  } finally {
    if (failures > failuresBefore) for (const l of log.slice(-40)) console.log("  server:", l);
    proc.kill("SIGKILL");
    for (const s of [baseFac, svFac]) s.close();
    rmSync(tmp, { recursive: true, force: true });
  }
})();

// ROBINHOOD: an ordered facilitator list, and a reverted transfer passes on.
// A facilitator whose settlement signer has no gas answers every settle with
// invalid_exact_evm_transaction_failed / "transferWithAuthorization" reverted;
// that moves no tokens and leaves the authorization's nonce unused, so on
// eip155:4663 the same payment goes to the next listed facilitator. Anywhere
// else, and for any answer that names a transaction or is a transport error,
// nothing changes.
const RH = "eip155:4663";
const REVERTED = 'The contract function "transferWithAuthorization" reverted. Contract Call: function: transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)';
const revertErr = (extra = {}) => Object.assign(new SettleError(500, { success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: REVERTED, transaction: "", network: RH }), extra);
await check("robinhood: the URL list keeps order, drops blanks, duplicates and non-http entries; one URL is one URL", () => {
  assert.deepEqual(facilitatorUrlList("https://a.example"), ["https://a.example"]);
  assert.deepEqual(facilitatorUrlList(" https://a.example/ , https://b.example,,https://a.example, ftp://x.example "), ["https://a.example", "https://b.example"]);
  assert.deepEqual(facilitatorUrlList(""), []);
  assert.deepEqual(facilitatorUrlList(undefined), []);
});
await check("robinhood: a reverted transfer with no transaction is retryable on 4663 only", () => {
  assert.equal(isRevertedAuthorizationTransfer(revertErr()), true);
  assert.equal(isRetryableSettleRefusal(revertErr(), RH), true);
  assert.equal(isRetryableSettleRefusal(revertErr(), "eip155:8453"), false, "Base keeps the old gate");
  assert.equal(isPreBroadcastSettleRejection(revertErr()), false, "the general gate is unchanged");
});
await check("robinhood: a revert naming a transaction, a transport error or other wording is not retryable", () => {
  assert.equal(isRetryableSettleRefusal(revertErr({ transaction: "0x" + "ab".repeat(32) }), RH), false);
  assert.equal(isRetryableSettleRefusal(Object.assign(new Error(REVERTED), { errorReason: "invalid_exact_evm_transaction_failed", code: "ETIMEDOUT" }), RH), false);
  assert.equal(isRetryableSettleRefusal(new SettleError(500, { success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: "execution timed out", transaction: "", network: RH }), RH), false);
  assert.equal(isRetryableSettleRefusal(new SettleError(500, { success: false, errorReason: "unexpected_error", errorMessage: REVERTED, transaction: "", network: RH }), RH), false);
  assert.equal(isRetryableSettleRefusal(timeout(), RH), false);
});
await check("robinhood: a function override is read at each settle", () => {
  const list = [{ name: "A" }, { name: "B" }];
  const o = { [RH]: () => [...list, { name: "tail" }] };
  assert.deepEqual(fallbackCandidatesFor(RH, null, null, o).map((c) => c.name), ["A", "B", "tail"]);
  list.splice(0, 1);
  assert.deepEqual(fallbackCandidatesFor(RH, null, null, o).map((c) => c.name), ["B", "tail"]);
});
await check("robinhood: primary reverts -> the listed fallback settles once; a timeout there stops the chain", async () => {
  const prev = process.env.PAYMENT_SETTLE_FALLBACK;
  process.env.PAYMENT_SETTLE_FALLBACK = "true";
  try {
    const log = [];
    const s = fakeServer();
    const okResult = { success: true, transaction: "0x" + "77".repeat(32), network: RH };
    registerFacilitatorFailureHooks(s, null, null, { [RH]: () => [{ name: "RH2", revertRetry: true, client: client("RH2", () => okResult, log) }, { name: "RH3", revertRetry: true, client: client("RH3", () => okResult, log) }] });
    const r = await s.hooks.settleFailure(ctx(RH, revertErr()));
    assert.equal(r?.recovered, true);
    assert.deepEqual(log, ["RH2"], "the first fallback settled; the second was never asked");
    const log2 = [];
    const s2 = fakeServer();
    registerFacilitatorFailureHooks(s2, null, null, { [RH]: () => [{ name: "RH2", revertRetry: true, client: client("RH2", () => { throw timeout(); }, log2) }, { name: "RH3", revertRetry: true, client: client("RH3", () => okResult, log2) }] });
    assert.equal(await s2.hooks.settleFailure(ctx(RH, revertErr())), undefined);
    assert.deepEqual(log2, ["RH2"], "a timeout at a fallback may have broadcast: nobody after it");
    const log3 = [];
    const s3 = fakeServer();
    registerFacilitatorFailureHooks(s3, null, null, { [RH]: () => [{ name: "RH2", revertRetry: true, client: client("RH2", () => okResult, log3) }] });
    assert.equal(await s3.hooks.settleFailure(ctx(RH, timeout())), undefined);
    assert.deepEqual(log3, [], "a primary timeout never reaches a fallback");
  } finally {
    if (prev === undefined) delete process.env.PAYMENT_SETTLE_FALLBACK; else process.env.PAYMENT_SETTLE_FALLBACK = prev;
  }
});
await check("robinhood: one URL (no listed fallback) + a reverted transfer asks nobody, as before the list", async () => {
  const prev = process.env.PAYMENT_SETTLE_FALLBACK;
  process.env.PAYMENT_SETTLE_FALLBACK = "true";
  try {
    const log = [];
    const s = fakeServer();
    const okResult = { success: true, transaction: "0x" + "78".repeat(32), network: RH };
    registerFacilitatorFailureHooks(s, null, client("Solvador", () => okResult, log), {});
    assert.equal(await s.hooks.settleFailure(ctx(RH, revertErr())), undefined);
    assert.deepEqual(log, [], "the default chain is never reached by the revert rule");
  } finally {
    if (prev === undefined) delete process.env.PAYMENT_SETTLE_FALLBACK; else process.env.PAYMENT_SETTLE_FALLBACK = prev;
  }
});
await check("robinhood: a revert reaches only the listed fallbacks; a pre-broadcast refusal there opens the default chain", async () => {
  const prev = process.env.PAYMENT_SETTLE_FALLBACK;
  process.env.PAYMENT_SETTLE_FALLBACK = "true";
  try {
    const okResult = { success: true, transaction: "0x" + "79".repeat(32), network: RH };
    const reverted = { success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: REVERTED, transaction: "" };
    const log = [];
    const s = fakeServer();
    registerFacilitatorFailureHooks(s, null, null, { [RH]: () => [{ name: "RH2", revertRetry: true, client: client("RH2", () => reverted, log) }, { name: "Solvador", client: client("Solvador", () => okResult, log) }] });
    assert.equal(await s.hooks.settleFailure(ctx(RH, revertErr())), undefined);
    assert.deepEqual(log, ["RH2"], "after two reverts the default chain is not asked");
    const log2 = [];
    const s2 = fakeServer();
    registerFacilitatorFailureHooks(s2, null, null, { [RH]: () => [{ name: "RH2", revertRetry: true, client: client("RH2", () => { throw new SettleError(402, { success: false, errorReason: "payment_required", transaction: "", network: RH }); }, log2) }, { name: "Solvador", client: client("Solvador", () => okResult, log2) }] });
    const r2 = await s2.hooks.settleFailure(ctx(RH, revertErr()));
    assert.equal(r2?.recovered, true);
    assert.deepEqual(log2, ["RH2", "Solvador"], "a clean 402 at the listed fallback lets the chain continue as it always did");
  } finally {
    if (prev === undefined) delete process.env.PAYMENT_SETTLE_FALLBACK; else process.env.PAYMENT_SETTLE_FALLBACK = prev;
  }
});

// Booted: three Robinhood facilitators in ROBINHOOD_FACILITATOR_URL. The first
// verifies and answers the reverted transfer (its signer out of gas); the
// second settles; the third does not list eip155:4663 and is dropped at boot.
// The buyer pays exactly as before and gets a 200 settled by the second. The
// control: an ambiguous failure at the first never reaches the second.
await (async () => {
  const RH2_TX = "0x" + "4b".repeat(32);
  const st = { rh1: 0, rh2: 0, rh3: 0, rh1Mode: "revert", rh2Body: null };
  const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const stub = (handler) => createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } handler(req, res, body); });
  });
  const payerOf = (body) => body?.paymentPayload?.payload?.authorization?.from;
  const rhKinds = { kinds: [{ x402Version: 2, scheme: "exact", network: RH }], extensions: [], signers: {} };
  const baseFac = stub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return json(res, 404, {});
  });
  const rh1 = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, rhKinds);
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") {
      st.rh1++;
      if (st.rh1Mode === "revert") return json(res, 200, { success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: REVERTED, transaction: "", network: RH, payer: payerOf(body) });
      return json(res, 502, { success: false, errorReason: "unexpected_error", errorMessage: "upstream", transaction: "", network: RH });
    }
    return json(res, 404, {});
  });
  const rh2 = stub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, rhKinds);
    if (req.url === "/settle") { st.rh2++; st.rh2Body = body; return json(res, 200, { success: true, transaction: RH2_TX, network: RH, payer: payerOf(body) }); }
    return json(res, 404, {});
  });
  const rh3 = stub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:5042" }], extensions: [], signers: {} });
    if (req.url === "/settle") { st.rh3++; return json(res, 200, { success: true, transaction: "0x" + "3c".repeat(32), network: RH }); }
    return json(res, 404, {});
  });
  await Promise.all([baseFac, rh1, rh2, rh3].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [BASE_FAC, RH1, RH2, RH3] = [baseFac, rh1, rh2, rh3].map((s) => s.address().port);
  const tmp = mkdtempSync(join(tmpdir(), "a402-rh-fallback-"));
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Ready is the health poll below, so the helper waits for the listening line only.
  const srv = await bootServer({
    stores: "settle-fallback", readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", SOLVADOR_KEY: "", FREE_MODE: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${BASE_FAC}`, AGENT402_BASE_RPC: `http://127.0.0.1:${BASE_FAC}/rpc`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      PAYMENT_NETWORKS: "base,robinhood",
      ROBINHOOD_FACILITATOR_URL: `http://127.0.0.1:${RH1}, http://127.0.0.1:${RH2},http://127.0.0.1:${RH3}`,
      PAYMENT_SETTLE_FALLBACK: "true", SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp,
      FACILITATOR_GAS_CHECK: "off",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const proc = srv.child;
  const B = srv.url;
  const log = [];
  const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) log.push(l.slice(0, 400)); if (log.length > 200) log.splice(0, log.length - 200); };
  keep(srv.log());
  proc.stdout.on("data", keep); proc.stderr.on("data", keep);
  let nonce = 0;
  const credential = (accepted) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accepted.resource, accepted,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: `0x${(0xe00 + ++nonce).toString(16).padStart(40, "0")}`, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x8800 + nonce).toString(16).padStart(64, "0") } },
  })).toString("base64");
  const PATH = "/api/demand-radar?limit=1";
  const failuresBefore = failures;
  try {
    let up = false;
    await waitUntil(async () => { try { up = (await fetch(`${B}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
    let accepted;
    await check("robinhood e2e: the server boots, offers USDG on 4663 as before, and drops the facilitator that does not list it", async () => {
      assert.ok(up, "server never came up inside the 120 s deadline");
      const r = await fetch(`${B}${PATH}`);
      assert.equal(r.status, 402);
      const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
      accepted = (req402.accepts || []).find((a) => a.network === RH);
      assert.ok(accepted, `no Robinhood accept in ${JSON.stringify((req402.accepts || []).map((a) => a.network))}`);
      assert.equal(accepted.extra?.name, "Global Dollar", "the buyer signs the same USDG domain");
      assert.ok(await waitUntil(() => log.some((l) => /does not advertise exact on eip155:4663 - dropped/.test(l)), { stepMs: 100 }), "a facilitator is logged as dropped inside the 60 s deadline");
      assert.ok(log.some((l) => new RegExp(`127\\.0\\.0\\.1:${RH3}\\) does not advertise exact on eip155:4663 - dropped`).test(l)), "the third is dropped, by name");
    });
    await check("robinhood e2e: the first reverts -> the second settles once -> 200 with its tx; the dropped one is never asked", async () => {
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 200, `status ${r.status}`);
      assert.equal(st.rh1, 1, "the primary was asked once");
      assert.equal(st.rh2, 1, "exactly one fallback settle");
      assert.equal(st.rh3, 0);
      assert.equal(st.rh2Body?.paymentRequirements?.network, RH);
      assert.equal(String(st.rh2Body?.paymentRequirements?.asset).toLowerCase(), String(accepted.asset).toLowerCase());
      const receipt = JSON.parse(Buffer.from(r.headers.get("payment-response"), "base64").toString("utf8"));
      assert.equal(receipt.success, true);
      assert.equal(receipt.transaction, RH2_TX);
    });
    await check("robinhood e2e control: an ambiguous failure at the first never reaches the second; the buyer gets 402", async () => {
      st.rh1Mode = "5xx";
      const a = st.rh1, b2 = st.rh2;
      const r = await fetch(`${B}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 402, `status ${r.status}`);
      assert.equal(st.rh1, a + 1);
      assert.equal(st.rh2, b2, "no fallback after a failure that may have broadcast");
    });
  } finally {
    if (failures > failuresBefore) for (const l of log.slice(-40)) console.log("  server:", l);
    proc.kill("SIGKILL");
    for (const s of [baseFac, rh1, rh2, rh3]) s.close();
    rmSync(tmp, { recursive: true, force: true });
  }
})();

console.log(failures ? `\nFAILED (${failures})` : "\nall passed");
process.exit(failures ? 1 : 0);
