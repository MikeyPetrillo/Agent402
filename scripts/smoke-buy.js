// Generic one-shot paid tool smoke test (owner-approved). Buys ONE tool from
// production with real USDC on Base (or the chain SMOKE_NETWORK names) to confirm it works end-to-end (Chromium
// render, a live-data tool like FRED, etc.). Marks the buy as internal traffic
// (X-Heartbeat-Token) so it doesn't pollute the sales ledger.
//
// Configure via env:
//   SMOKE_ROUTE   e.g. /api/unemployment-rate   (required)
//   SMOKE_METHOD  GET | POST                     (default GET)
//   SMOKE_QUERY   querystring for GET, e.g. q=gdp&limit=3   (optional)
//   SMOKE_BODY    JSON string for POST                       (optional)
//   SMOKE_EXPECT  text the response must contain (optional for our own
//                 service; REQUIRED whenever SMOKE_TARGET names an outside seller)
//   SMOKE_RECEIPT_OUT  path of a NEW file for the seller-signed offer receipt
//                 (optional); when set and the seller returns none, the run fails
//   SMOKE_NETWORK the one chain to pay on: base (default), arc, celo, polygon,
//                 arbitrum or robinhood, or the CAIP-2 id of one. The key must
//                 hold that chain's token; the cap and the signed-value check
//                 are the same on every chain.
//   SMOKE_TARGET  full origin to buy from INSTEAD of production (an external
//                 x402 seller compatibility check, e.g. https://seller.example).
//                 The internal-traffic marker is suppressed for external
//                 targets - it is OUR ledger convention, not theirs.
//
//   BURNER_KEY=0x… POW_SECRET=… SMOKE_ROUTE=/api/unemployment-rate node scripts/smoke-buy.js
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { readFileSync, existsSync } from "node:fs";
import { createHmac, createHash } from "node:crypto";
import { decodeSettlementHeader, receiptOutputPath, signedOfferReceiptFromSettlement, writeSignedOfferReceipt } from "./lib/smoke-receipt.js";
import { assertOwnPaidTarget, guardCappedSigning } from "./lib/buyer-guard.js";
import { smokeNetwork, SMOKE_NETWORK_NAMES } from "./lib/smoke-network.js";
import { installPublicLog, outsideText, outsideValue } from "./lib/public-log.js";
// Under PUBLIC_LOG=1 (set by the workflow: its log is public) dollar figures print as words.
installPublicLog();

const EXTERNAL_TARGET = (process.env.SMOKE_TARGET || "").trim().replace(/\/+$/, "");
// SMOKE_TARGET is the explicit outside-seller mode (capped below); TARGET_URL
// pays only our own service.
// An outside seller's words are not printed to a public log (the answer's digest still names it).
const shown = (t) => (EXTERNAL_TARGET ? outsideText(t) : t);
const TARGET = EXTERNAL_TARGET || assertOwnPaidTarget(process.env.TARGET_URL || "https://agent402.tools", "smoke-buy");
const KEY_FILE = process.env.KEY_FILE || "/tmp/agent-key";
const ROUTE = (process.env.SMOKE_ROUTE || "").trim();
const METHOD = (process.env.SMOKE_METHOD || "GET").trim().toUpperCase();
const QUERY = (process.env.SMOKE_QUERY || "").trim();
const BODY = (process.env.SMOKE_BODY || "").trim();
const EXPECT = (process.env.SMOKE_EXPECT || "").trim();
// Checked before any key, client or request: a bad output path costs nothing.
let RECEIPT_OUT = "";
try { RECEIPT_OUT = receiptOutputPath(process.env.SMOKE_RECEIPT_OUT); } catch (err) { process.stderr.write(`${err.message}\n`); process.exit(2); }
// Diagnostic: drop named x402 extensions from the seller's challenge BEFORE the
// client sees it. The @x402 client echoes every extension it is offered back
// into the payment payload verbatim, schemas and all, so one seller's rich 402
// can inflate the payload past what a facilitator will accept - measured
// 2026-08-29 against an external seller: 10,259 payload bytes vs 2,678 for our
// own 402, and CDP answered `'paymentPayload' is invalid`. Stripping isolates
// which extension is responsible. Comma-separated, e.g. "offer-receipt".
const STRIP_EXT = (process.env.SMOKE_STRIP_EXTENSIONS || "").split(",").map((x) => x.trim()).filter(Boolean);
if (!ROUTE) { console.error("smoke-buy: SMOKE_ROUTE is required (e.g. /api/unemployment-rate)"); process.exit(2); }
// Checked before any key: a chain outside the buyer table is never paid on.
const SMOKE_NETWORK = smokeNetwork(process.env.SMOKE_NETWORK);
if (!SMOKE_NETWORK) { console.error(`smoke-buy: SMOKE_NETWORK ${JSON.stringify(String(process.env.SMOKE_NETWORK).trim())} is not an EVM chain this check pays on (${SMOKE_NETWORK_NAMES.join(", ")}, or a CAIP-2 id of one); not paying`); process.exit(2); }
// An outside seller is paid real USDC: the operator states what a good answer holds.
if (EXTERNAL_TARGET && !EXPECT) { console.error("smoke-buy: SMOKE_EXPECT is required when SMOKE_TARGET selects an external target"); process.exit(2); }

const pk = (process.env.BURNER_KEY || "").trim() || (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8").trim() : "");
if (!pk) { console.error("smoke-buy: no BURNER_KEY / KEY_FILE — cannot run the paid check"); process.exit(2); }

const SMOKE_MAX_USD = Number(process.env.SMOKE_MAX_USD || 0.05);
if (!(Number.isFinite(SMOKE_MAX_USD) && SMOKE_MAX_USD > 0)) { console.error(`SMOKE_MAX_USD must be a positive number, got ${JSON.stringify(process.env.SMOKE_MAX_USD)}; not paying`); process.exit(2); }

const [{ privateKeyToAccount }, { x402Client }, { ExactEvmScheme }, { wrapFetchWithPayment }] = await Promise.all([
  import("viem/accounts"), import("@x402/core/client"), import("@x402/evm/exact/client"), import("@x402/fetch"),
]);
const account = privateKeyToAccount(pk);
console.log(`buyer: ${account.address} on ${SMOKE_NETWORK}`);
const client = disableVendorSpendControls(new x402Client());
// One chain (Base unless SMOKE_NETWORK names another), x402 v2 only: the exact
// scheme is registered for the one CAIP-2 network this check pays on, so no
// v1 network name and no other chain can be selected. Cap on the accept actually SIGNED: SMOKE_MAX_USD (default 0.05),
// priced from the known-assets table (never the seller's decimals hint), with
// the signed authorization's value checked before the payment is sent
// (scripts/lib/buyer-guard.js).
const SMOKE_NETWORKS = [SMOKE_NETWORK];
const evmScheme = new ExactEvmScheme(account);
for (const network of SMOKE_NETWORKS) client.register(network, evmScheme);
guardCappedSigning(client, { maxUsd: SMOKE_MAX_USD, networks: SMOKE_NETWORKS });

const secret = EXTERNAL_TARGET ? "" : (process.env.POW_SECRET || "").trim();
if (!secret && !EXTERNAL_TARGET) console.warn("WARN  POW_SECRET not set — this buy records as EXTERNAL demand in the ledger");
const synthFetch = !secret ? fetch : (input, init) => {
  const minute = Math.floor(Date.now() / 60_000);
  const token = createHmac("sha256", secret).update(`heartbeat:${minute}`).digest("base64url").slice(0, 32);
  const req = new Request(input, init);
  req.headers.set("X-Heartbeat-Token", token);
  return fetch(req);
};
// Wrap once more when stripping: rewrite the 402 (body AND the PAYMENT-REQUIRED
// header, since a client may read either) before the payment layer parses it.
// The challenge is read from the HEADER first and the body only when there is
// no header: a body may carry fields of the seller's own beside the offer, and
// those must never be written into the header a client echoes back.
const stripFetch = !STRIP_EXT.length ? synthFetch : async (input, init) => {
  const res = await synthFetch(input, init);
  if (res.status !== 402) return res;
  const hdr = res.headers.get("payment-required");
  let doc;
  try { doc = hdr ? JSON.parse(Buffer.from(hdr.trim(), "base64").toString("utf8")) : JSON.parse(await res.clone().text()); } catch { return res; }
  if (!doc?.extensions) return res;
  const before = Object.keys(doc.extensions);
  for (const k of STRIP_EXT) delete doc.extensions[k];
  console.log(`stripped extensions: ${STRIP_EXT.join(",")} (challenge had ${shown(before.join(","))})`);
  const headers = new Headers(res.headers);
  if (headers.get("payment-required")) headers.set("payment-required", Buffer.from(JSON.stringify(doc)).toString("base64"));
  return new Response(JSON.stringify(doc), { status: 402, headers });
};
const payFetch = wrapFetchWithPayment(stripFetch, client);

const url = `${TARGET}${ROUTE}${QUERY ? (ROUTE.includes("?") ? "&" : "?") + QUERY : ""}`;
const init = { method: METHOD, headers: { Accept: "application/json" } };
if (METHOD !== "GET" && METHOD !== "HEAD") { init.headers["Content-Type"] = "application/json"; init.body = BODY || "{}"; }
console.log(`buying ${METHOD} ${url} …`);

// A failed signing quotes the seller's own terms in its message.
const res = await payFetch(url, init).catch((e) => { if (!EXTERNAL_TARGET) throw e; console.error(`SMOKE FAIL: the payment was not made: ${shown(String(e?.message || e))}`); process.exit(1); });
const text = await res.text();
let body = null; try { body = JSON.parse(text); } catch {}
console.log(`status: ${res.status}`);
// Full response (bounded) — receipts carry fields a partner may need to
// verify a routed buy (callRef, settleTx, result payload for hashing); a
// 220-char preview silently dropped them.
const field = (kind, v) => (v == null || v === "" ? "?" : EXTERNAL_TARGET ? outsideValue(kind, v) : v);
console.log(`  response: ${shown(text.slice(0, 8000).replace(/\s+/g, " "))}`);
// Verification fields for compatibility checks against a counterparty:
// the settle receipt (X-PAYMENT-RESPONSE, base64 JSON with the on-chain tx),
// their request id if they send one, and a sha256 over the exact body bytes.
// v2 name first (PAYMENT-RESPONSE), then the v1 X- name, then the MPP
// mirror - a seller shipping only the v2 header must not read as "no
// receipt" (that blind spot would have re-confirmed a gap a partner fixed).
const settleHdr = res.headers.get("payment-response") || res.headers.get("x-payment-response") || res.headers.get("payment-receipt") || "";
const settlement = decodeSettlementHeader(settleHdr);
const signedReceipt = signedOfferReceiptFromSettlement(settlement);
if (settleHdr) {
  if (settlement) console.log(`  settle: network=${field("network", settlement.network)} tx=${field("tx", settlement.transaction)} payer=${field("address", settlement.payer)}`);
  else console.log(`  settle (raw header): ${shown(settleHdr.slice(0, 300))}`);
}
if (RECEIPT_OUT) {
  if (signedReceipt) {
    writeSignedOfferReceipt(RECEIPT_OUT, signedReceipt);
    console.log("  signed offer receipt: captured");
  } else {
    console.error("WARN  signed offer receipt: capture requested but the seller returned none");
  }
}
const reqId = res.headers.get("x-request-id");
if (reqId) console.log(`  x-request-id: ${shown(reqId)}`);
console.log(`  bodySha256: sha256:${createHash("sha256").update(text).digest("hex")}`);

const ok200 = res.status === 200 && body && typeof body === "object";
const expectOk = !EXPECT || text.includes(EXPECT);
const receiptOk = !RECEIPT_OUT || Boolean(signedReceipt);
if (!ok200 || !expectOk || !receiptOk) {
  const reason = !receiptOk ? " with the requested signed offer receipt" : (EXPECT && !expectOk ? ` containing "${EXPECT}"` : "");
  console.error(`SMOKE FAIL: ${ROUTE} did not return a healthy 200 JSON${reason}.`);
  process.exit(1);
}
console.log(`SMOKE OK: ${ROUTE} returned live data and payment settled.`);
