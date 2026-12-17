// Circle Gateway nanopayments: batched, gas-free USDC x402 payments as a second
// accept beside the plain one on the networks the switch names.
//
// Switch: GATEWAY_NANOPAYMENTS=on (default off). Networks:
// GATEWAY_NANOPAYMENT_NETWORKS (default "arc,base"; also nameable: polygon and
// arbitrum, the other chains of the plain offer that Gateway settles batched); a network is offered only when it is itself in
// the plain offer, Gateway's /v1/x402/supported lists its
// GatewayWalletBatched kind at boot, and the USDC that kind names is the USDC
// our plain accept names there (gatewayKindAssetMatches). An unreadable or malformed /supported
// drops the option everywhere and nothing else (fail closed, like Arc).
//
// Wire: the buyer signs an EIP-3009 TransferWithAuthorization under the
// GatewayWalletBatched EIP-712 domain (name, version, verifyingContract from
// /supported; chainId the network's own), to our treasury payTo, for exactly
// the amount the accept quoted, with maxTimeoutSeconds at least the kind's
// minValiditySeconds. Gateway verifies and settles it off chain
// (POST /v1/x402/verify, /v1/x402/settle, both keyless), locks the buyer's
// Gateway balance and credits ours; a batch lands on chain later. A seller
// withdraws by signing a transfer attestation (scripts/gateway-withdraw.js).
//
// Where it sits in the paywall: the accept is one more `exact` option built
// by src/payments.js acceptsForItem, so every hook the plain path runs (the
// client-gone abort, the wallet blocklist, the settlement claim, the late
// settlement book, the failure monitor) runs for it. @x402/core picks a
// facilitator by (scheme, network) only, which would hand a batched payment
// to the plain facilitator, so installGatewayRouting wraps the resource
// server's verifyPayment and settlePayment to run inside an async scope when
// the payment's `accepted` is the batched kind, and getFacilitatorClient to
// answer this client inside that scope. Every other payment reads the scope
// empty and goes exactly where it goes today.
//
// Like src/circle-facilitator.js: every upstream failure is reduced to an
// HTTP status and a short reason code from a closed alphabet (no body, no
// header is ever repeated); responses are untrusted (JSON only, byte cap,
// shape check, redirects refused); a local preflight refuses a payment that
// does not match the requirement or whose signature does not verify under
// the Gateway domain before Gateway sees it (EOA signatures only: Gateway
// takes no ERC-1271 signature on this path).
//
// `settlement_pending` from /settle is a distinct outcome: neither paid nor
// failed inside the call. So is every settle call whose outcome is unknown
// (a timeout, a lost connection, a 5xx, an unreadable or malformed 2xx, a
// success naming no usable transaction): Gateway may have taken the payment,
// so each takes exactly the path below. The client first reads Gateway's transfer record
// for the authorization (GET /v1/x402/transfers?nonce=, keyless) for a
// bounded time, inside the CDN answer window when the request came through
// it (src/cdn-sync-window.js): a transfer Gateway accepted is served and
// booked like any settle success, one Gateway reports failed is refused (not
// charged). Still unresolved, it answers the buyer a 402 with nothing served
// (transaction empty, so the vendor's own pending retry does not resend the
// same nonce), is booked by its authorization in the pending book, and the
// 402 body asks for the SAME payment again after a short wait, never a new
// signature (src/gateway-wire.js classifySettlementPending). That resend is
// resolved against Gateway's record BEFORE anything is verified or settled
// again (installGatewayRouting): accepted, it is served and booked exactly
// once (the book entry is taken by one request and dropped on its final
// 200); still pending, it is refused at verify with the same words; failed,
// the entry is dropped and the buyer told nothing was charged.
//
// A batched payment never reaches a chain facilitator, the settle fallback,
// the verify failover or our relayer (src/payments.js): Gateway alone can
// settle a GatewayWalletBatched authorization.
import { SettleError, VerifyError } from "@x402/core/types";
import { shortPayer } from "./verify-failure-log.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { verifyTypedData, parseCompactSignature, compactSignatureToSignature, serializeSignature } from "viem";
import { createJsonDocument } from "./json-document.js";
import { trackStoreReady, leased } from "./state-db.js";
import { ADDR, TX as TX_HASH, UUID, UINT, B32, REASON, SECP256K1_HALF_N, isObj, lc, txt, uintText } from "./circle-shapes.js";
import { randomUUID } from "node:crypto";
import { rmSync, mkdtempSync } from "node:fs";
import { privateReadFile, privateWriteAtomic } from "./private-file.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cdnSyncLeftMs } from "./cdn-sync-window.js";
import { x402McpEntryOf, MCP_X402_SALE_PATH } from "./mcp-x402-routes.js";
import { USDC_DOMAIN_BY_NETWORK } from "./evm-usdc-domain.js";
import { GATEWAY_KIND_NAME, GATEWAY_PENDING_BOOKED, GATEWAY_WIRE, SETTLEMENT_FAILED_REASON, SETTLEMENT_PENDING_REASON, isGatewayBatchedPayment } from "./gateway-wire.js";
import { responseOnce } from "./response-events.js";
import { facilitatorHostKeyHeaders } from "./facilitator-host-keys.js";

export { GATEWAY_KIND_NAME, GATEWAY_WIRE, SETTLEMENT_PENDING_REASON, isGatewayBatchedPayment, isGatewayBatchedHeader, isGatewayBatchedRequest, settlementKindOf } from "./gateway-wire.js";

export const GATEWAY_API_BASE = "https://gateway-api.circle.com";
export const GATEWAY_LABEL = "Circle Gateway (batched)";
/** The networks the switch may name, by the short name the env var takes:
 *  the chains of our plain offer (src/rails.js) whose batched kind Gateway's
 *  /v1/x402/supported listed on 2026-12-05. Only the default ones are offered
 *  unless the variable names more. */
export const GATEWAY_NETWORK_NAMES = Object.freeze({
  arc: "eip155:5042", base: "eip155:8453",
  polygon: "eip155:137", arbitrum: "eip155:42161",
});
/** The domains scripts/gateway-withdraw.js can move a balance from or to:
 *  every name above, and the retired rails' domains (src/rails.js
 *  RETIRED_RAILS), which take no new payment but may still hold a balance
 *  settled before they were retired. Never read by an offer. */
export const GATEWAY_WITHDRAW_NETWORK_NAMES = Object.freeze({
  ...GATEWAY_NETWORK_NAMES,
  optimism: "eip155:10", avalanche: "eip155:43114", sei: "eip155:1329",
});
/** Circle's Gateway domain ids for those networks (the balance and transfer
 *  APIs key on them), as Gateway's /v1/info listed them on 2026-12-05. The
 *  retired rails' domains (OP Mainnet 2, Avalanche 1, Sei 16) stay, so a
 *  balance read still sees anything held there. */
export const GATEWAY_DOMAINS = Object.freeze({
  "eip155:5042": 26, "eip155:8453": 6,
  "eip155:137": 7, "eip155:42161": 3, "eip155:10": 2, "eip155:43114": 1, "eip155:1329": 16,
});
export const DEFAULT_NETWORKS = "arc,base";
/** The default networks' CAIP-2 ids. Their batched accepts ride on every
 *  route as before; one on any other network is charged to the route's 402
 *  budget (src/payments.js) and offered only where it fits beside the
 *  listing, so naming more networks never grows a 402 past what a stock
 *  client reads. */
export const GATEWAY_BUDGET_FREE_CAIP2 = Object.freeze(new Set(DEFAULT_NETWORKS.split(",").map((n) => GATEWAY_NETWORK_NAMES[n])));
/** Room a route's budget keeps free past the batched accepts beyond the
 *  default networks: a 402 near the budget carries the MPP session challenge,
 *  which src/mpp-sessions.js leaves out first when the headers would pass
 *  SESSION_402_HEADER_BUDGET_BYTES, so an accept judged without this room
 *  would push that offer out (measured with every rail on,
 *  scripts/test-402-header-budget.js). */
export const GATEWAY_EXTRA_RESERVE_BYTES = 700;
/** The JSON one batched accept adds to a 402 (its comma and a 21-digit amount
 *  included), as gatewayAcceptFields builds it beside the plain accept. */
export function gatewayAcceptJsonBytes(kind) {
  const address = `0x${"0".repeat(40)}`;
  return 1 + JSON.stringify({ scheme: "exact", network: kind.network, amount: "9".repeat(21), asset: address, payTo: address, ...gatewayAcceptFields(kind) }).length;
}

/** True when the USDC a batched kind names is the USDC our plain accept names
 *  on that network (src/evm-usdc-domain.js, the chain-checked table). The
 *  preflight refuses a payment whose requirement names another asset, so a
 *  kind that differs would be an accept nobody can pay: it is not offered.
 *  A network the table does not know is not offered either. */
export function gatewayKindAssetMatches(network, kind) {
  const ours = USDC_DOMAIN_BY_NETWORK[network]?.asset;
  return Boolean(ours && kind && typeof kind.asset === "string" && kind.asset.toLowerCase() === ours.toLowerCase());
}
/** Dollars in our Gateway balance past which the status word reads "withdraw". */
export const DEFAULT_WITHDRAW_ALERT_USD = 25;
/** Seconds added above the kind's minValiditySeconds, as Circle's own scheme does.
 *  Kept well under the hour agent402-client's GATEWAY_MAX_TIMEOUT_SECONDS
 *  (client/index.js) allows past the published minimum, or the client signs no accept. */
export const VALIDITY_BUFFER_SECONDS = 100;

const MAX_BODY_BYTES = 64 * 1024;
const SUPPORTED_TIMEOUT_MS = 10_000;
const VERIFY_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 30_000;
const BALANCE_TIMEOUT_MS = 10_000;
const TRANSFER_TIMEOUT_MS = 8_000;
/** How long a settle Gateway answered settlement_pending waits for Gateway's
 *  transfer record before answering pending (GATEWAY_PENDING_WAIT_MS). */
export const DEFAULT_PENDING_WAIT_MS = 8_000;
export const PENDING_POLL_MS = 1_000;
/** Kept free at the end of a CDN request's answer window for the settle
 *  hooks and the write after the wait. */
export const CDN_PENDING_RESERVE_MS = 5_000;
/** A transfer in one of these states holds the buyer's Gateway balance for
 *  us: what a /settle success reports, so it is served the same way. Only
 *  confirmed and completed prove a debt for a refund (src/payment-verify.js),
 *  Gateway's own advice for accounting. */
export const ACCEPTED_TRANSFER_STATUSES = Object.freeze(["received", "batched", "confirmed", "completed"]);
const TRANSFER_STATUSES = new Set([...ACCEPTED_TRANSFER_STATUSES, "failed"]);

const VERSION = /^[0-9]{1,4}$/;

/** A Gateway transfer id in the one form it is stored and looked up in
 *  (lower case, trimmed): Gateway's ids are case-insensitive UUIDs. */
export function gatewayTransferId(id) { return String(id ?? "").trim().toLowerCase(); }

/**
 * A lookup by Gateway transfer id (a sale by tx, a debt by evidence) that
 * matches whatever case the id was stored in: the lower-case form first,
 * then the id as given and its upper-case form. `fn(id)` answers a row or
 * null; the wrapper answers the first row found, or null.
 */
export function byTransferIdAnyCase(fn) {
  return async (id) => {
    const raw = String(id ?? "").trim();
    if (!raw) return null;
    for (const v of [...new Set([gatewayTransferId(raw), raw, raw.toUpperCase()])]) {
      const hit = await fn(v);
      if (hit) return hit;
    }
    return null;
  };
}

/** A reason code we are willing to repeat; anything else becomes a placeholder. */
export function safeReason(value, fallback = "gateway_unrecognized_reason") {
  const s = typeof value === "string" ? value.trim() : "";
  return REASON.test(s) ? s : fallback;
}

/** Every Gateway failure: an HTTP status and a reason code, never a body. */
export class GatewayResponseError extends Error {
  constructor(op, status, reason) {
    super(`Circle Gateway ${op} failed (${Number(status) || 0}): ${reason}`);
    this.name = "GatewayResponseError";
    this.status = Number(status) || 0;
    this.reason = reason;
  }
}

/** GATEWAY_NANOPAYMENTS=on turns the option on; anything else is off. */
export function gatewayNanopaymentsEnabled(env = process.env) {
  return String(env.GATEWAY_NANOPAYMENTS || "").trim().toLowerCase() === "on";
}

/** The CAIP-2 networks the switch names (default arc,base); unknown names are
 *  dropped with a warning. Order follows the variable. */
export function gatewayNanopaymentNetworks(env = process.env, log = console.warn) {
  const raw = String(env.GATEWAY_NANOPAYMENT_NETWORKS ?? "").trim() || DEFAULT_NETWORKS;
  const out = [];
  for (const name of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const caip2 = GATEWAY_NETWORK_NAMES[name] || (Object.values(GATEWAY_NETWORK_NAMES).includes(name) ? name : null);
    if (!caip2) { log(`[gateway] GATEWAY_NANOPAYMENT_NETWORKS names "${name}", which is not a network this option can settle (known: ${Object.keys(GATEWAY_NETWORK_NAMES).join(", ")}); ignored`); continue; }
    if (!out.includes(caip2)) out.push(caip2);
  }
  return out;
}

/** The dollar figure past which the balance word reads "withdraw". */
export function gatewayPendingWaitMs(env = process.env) {
  const n = Number(env.GATEWAY_PENDING_WAIT_MS);
  return Number.isFinite(n) && n >= 0 && n <= 60_000 ? n : DEFAULT_PENDING_WAIT_MS;
}

/**
 * One Gateway transfer record (GET /v1/x402/transfers/{id}, or an element of
 * the search answer), reduced to the fields we check, or null when its shape
 * is not the documented one. Never trusted beyond what it is matched against.
 */
export function normalizeGatewayTransfer(t) {
  if (!isObj(t)) return null;
  const id = String(t.id || "");
  const status = String(t.status || "");
  if (!UUID.test(id) || !TRANSFER_STATUSES.has(status)) return null;
  if (!ADDR.test(String(t.fromAddress || "")) || !ADDR.test(String(t.toAddress || ""))) return null;
  if (!UINT.test(String(t.amount ?? "")) || !B32.test(String(t.nonce || ""))) return null;
  const net = (v) => (typeof v === "string" && /^eip155:[0-9]{1,12}$/.test(v) ? v : null);
  return {
    id: id.toLowerCase(), status, token: typeof t.token === "string" ? t.token : null,
    from: lc(t.fromAddress), to: lc(t.toAddress), amount: String(t.amount), nonce: lc(t.nonce),
    sendingNetwork: net(t.sendingNetwork), recipientNetwork: net(t.recipientNetwork),
  };
}

/** True when a normalized transfer is THIS authorization: same nonce, same
 *  payer, to our payTo, for exactly the amount, in USDC, on this network. */
export function gatewayTransferMatches(t, { payer, payTo, amount, nonce, network }) {
  if (!t) return false;
  if (t.nonce !== lc(nonce) || t.from !== lc(payer) || t.to !== lc(payTo)) return false;
  if (t.token !== null && t.token !== "USDC") return false;
  if (!UINT.test(String(amount ?? "")) || BigInt(t.amount) !== BigInt(amount)) return false;
  return t.recipientNetwork === network || t.sendingNetwork === network;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export function gatewayWithdrawAlertUsd(env = process.env) {
  const n = Number(env.GATEWAY_WITHDRAW_ALERT_USD);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WITHDRAW_ALERT_USD;
}

/**
 * Reduce Gateway's /v1/x402/supported to the kinds we can offer: one per
 * wanted network, scheme exact, extra.name GatewayWalletBatched, with the
 * USDC asset Gateway lists for it. Returns a Map caip2 -> kind. A malformed
 * answer throws (the boot check then drops the option everywhere); a wanted
 * network the answer does not list is simply absent from the map.
 */
export function gatewayKindsFromSupported(data, wanted = Object.values(GATEWAY_NETWORK_NAMES)) {
  if (!isObj(data) || !Array.isArray(data.kinds) || data.kinds.length > 500) {
    throw new GatewayResponseError("supported", 200, "invalid_supported_shape");
  }
  const want = new Set(wanted);
  const out = new Map();
  for (const k of data.kinds) {
    if (!isObj(k) || typeof k.scheme !== "string" || typeof k.network !== "string") {
      throw new GatewayResponseError("supported", 200, "invalid_supported_kind");
    }
    if (k.scheme !== "exact" || !want.has(k.network) || out.has(k.network)) continue;
    if (k.x402Version !== undefined && k.x402Version !== 2) continue;
    const extra = isObj(k.extra) ? k.extra : null;
    if (!extra || extra.name !== GATEWAY_KIND_NAME) continue;
    if (!ADDR.test(String(extra.verifyingContract || ""))) continue;
    const minValidity = Number(extra.minValiditySeconds);
    if (!Number.isInteger(minValidity) || minValidity <= 0 || minValidity > 100_000_000) continue;
    const assets = Array.isArray(extra.assets) ? extra.assets : [];
    const usdc = assets.find((a) => isObj(a) && a.symbol === "USDC" && ADDR.test(String(a.address || "")) && (a.decimals === undefined || a.decimals === 6));
    if (!usdc) continue;
    const versions = Array.isArray(usdc.authorizationVersions) ? usdc.authorizationVersions.filter((v) => typeof v === "string" && VERSION.test(v)) : [];
    // The domain version the buyer signs: the kind's own, which must be one
    // the asset accepts when it lists any; else the lowest the asset accepts.
    let version = typeof extra.version === "string" && VERSION.test(extra.version) ? extra.version : null;
    if (version && versions.length && !versions.includes(version)) version = null;
    if (!version && versions.length) version = versions.map(Number).sort((a, b) => a - b)[0].toString();
    if (!version) continue;
    out.set(k.network, Object.freeze({
      network: k.network,
      chainId: Number(k.network.split(":")[1]),
      name: GATEWAY_KIND_NAME,
      version,
      verifyingContract: String(extra.verifyingContract),
      minValiditySeconds: minValidity,
      maxTimeoutSeconds: minValidity + VALIDITY_BUFFER_SECONDS,
      asset: lc(usdc.address),
      decimals: 6,
    }));
  }
  return out;
}

/** The accept fields one network's batched option adds to the plain accept. */
export function gatewayAcceptFields(kind) {
  return {
    maxTimeoutSeconds: kind.maxTimeoutSeconds,
    extra: { name: kind.name, version: kind.version, verifyingContract: kind.verifyingContract },
  };
}

/** The EIP-712 typed data a buyer signs for a batched payment on `kind`'s network. */
export function gatewayTypedData(kind, auth) {
  return {
    domain: { name: kind.name, version: kind.version, chainId: kind.chainId, verifyingContract: kind.verifyingContract },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: auth.from, to: auth.to, value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce,
    },
  };
}

/** True when `sig` is a valid ECDSA signature by `auth.from` over the Gateway
 *  typed data for `kind`. Pure: no RPC call. */
export async function isGatewayEoaSignature(kind, auth, sig) {
  try {
    const full = sig.length === 130 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(sig))) : sig;
    return await verifyTypedData({ address: auth.from, ...gatewayTypedData(kind, auth), signature: full });
  } catch { return false; }
}

/**
 * Local preflight for a batched payment. Returns null when it may go to
 * Gateway, or { reason, payer } when it must be refused here. Reason words
 * are Gateway's own where one exists.
 */
export async function preflightGatewayPayment(paymentPayload, requirements, kinds, nowSec = Math.floor(Date.now() / 1000)) {
  const refuse = (reason, payer) => ({ reason, payer: ADDR.test(txt(payer)) ? payer : undefined });
  if (!isObj(requirements) || requirements.scheme !== "exact") return refuse("unsupported_scheme");
  const kind = kinds instanceof Map ? kinds.get(requirements.network) : null;
  if (!kind) return refuse("unsupported_network");
  if (!isObj(requirements.extra) || requirements.extra.name !== GATEWAY_KIND_NAME) return refuse("unsupported_domain");
  if (lc(requirements.asset) !== kind.asset) return refuse("unsupported_asset");
  if (!ADDR.test(txt(requirements.payTo)) || !UINT.test(uintText(requirements.amount))) return refuse("invalid_payload");
  if (!isObj(paymentPayload) || paymentPayload.x402Version !== 2) return refuse("invalid_payload");
  if (!isGatewayBatchedPayment(paymentPayload)) return refuse("unsupported_domain");
  const accepted = paymentPayload.accepted;
  if (accepted.network !== requirements.network || lc(accepted.asset) !== kind.asset) return refuse("unsupported_network");
  const inner = paymentPayload.payload;
  const auth = isObj(inner) ? inner.authorization : null;
  const sig = isObj(inner) ? inner.signature : null;
  if (!isObj(auth) || typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) return refuse("invalid_payload");
  const payer = auth.from;
  if (!ADDR.test(txt(auth.from)) || !ADDR.test(txt(auth.to))) return refuse("invalid_payload", payer);
  for (const f of ["value", "validAfter", "validBefore"]) if (!UINT.test(txt(auth[f]))) return refuse("invalid_payload", payer);
  if (!B32.test(txt(auth.nonce))) return refuse("invalid_payload", payer);
  if (lc(auth.to) !== lc(requirements.payTo)) return refuse("address_mismatch", payer);
  if (lc(auth.from) === lc(auth.to)) return refuse("self_transfer", payer);
  if (BigInt(auth.value) !== BigInt(requirements.amount)) return refuse("amount_mismatch", payer);
  if (BigInt(auth.validAfter) > BigInt(nowSec)) return refuse("authorization_not_yet_valid", payer);
  if (BigInt(auth.validBefore) <= BigInt(nowSec + 6)) return refuse("authorization_expired", payer);
  if (sig.length !== 132 && sig.length !== 130) return refuse("invalid_signature", payer);
  if (sig.length === 132 && BigInt(`0x${sig.slice(66, 130)}`) > SECP256K1_HALF_N) return refuse("invalid_signature", payer);
  if (!(await isGatewayEoaSignature(kind, auth, sig))) return refuse("invalid_signature", payer);
  return null;
}

/**
 * The check a resend of a booked pending payment passes before it is served
 * on Gateway's transfer record: the preflight without the clock (the
 * authorization was already spent at Gateway; its validity window no longer
 * decides anything). Returns null, or a refusal reason.
 */
async function resumeCheck(paymentPayload, requirements, kinds) {
  const kind = kinds instanceof Map ? kinds.get(requirements?.network) : null;
  if (!kind || !isObj(requirements) || requirements.scheme !== "exact" || !isGatewayBatchedPayment(paymentPayload)) return "unsupported_network";
  if (lc(requirements.asset) !== kind.asset || paymentPayload.accepted.network !== requirements.network) return "unsupported_network";
  const auth = paymentPayload?.payload?.authorization;
  const sig = paymentPayload?.payload?.signature;
  if (!isObj(auth) || typeof sig !== "string" || !ADDR.test(txt(auth.from)) || !UINT.test(txt(auth.value)) || !UINT.test(uintText(requirements.amount))) return "invalid_payload";
  if (lc(auth.to) !== lc(requirements.payTo)) return "address_mismatch";
  if (BigInt(auth.value) !== BigInt(requirements.amount)) return "amount_mismatch";
  if (!(await isGatewayEoaSignature(kind, auth, sig))) return "invalid_signature";
  return null;
}

/** The route a batched payment paid for, as the pending book keeps it:
 *  the request's method and path (no query), read from the request this
 *  server is answering, never from the buyer's payload. Null without one.
 *  A connector x402 twin (src/mcp-x402-routes.js) names the public route it
 *  runs, not its internal path; gatewayArrivalOf keeps it apart. */
export function gatewayResourceOf(req) {
  if (!req || typeof req !== "object" || typeof req.method !== "string") return null;
  const twin = x402McpEntryOf(req);
  if (twin) return `${twin.method.toUpperCase()} ${twin.path}`.slice(0, 300);
  const url = String(req.originalUrl || req.url || "");
  if (!url.startsWith("/")) return null;
  return `${req.method.toUpperCase()} ${url.split("?")[0].slice(0, 280)}`;
}

/** The arrival a pending booking must be resent on: "x402-mcp" for a
 *  connector x402 twin, null for the HTTP route. A twin's pending payment is
 *  never served on the HTTP route, nor the route's on a twin. */
export function gatewayArrivalOf(req) {
  return x402McpEntryOf(req) ? MCP_X402_SALE_PATH : null;
}
const arrivalOf = (v) => (v === MCP_X402_SALE_PATH ? { arrival: v } : {});

/** The first machine reason in an error body ({errors:[{reason}]} or {errorReason}), or a status code. */
function reasonFromErrorBody(data, status) {
  const first = isObj(data) && Array.isArray(data.errors) ? data.errors[0] : null;
  const r = isObj(first) ? first.reason : isObj(data) ? data.errorReason : null;
  return safeReason(r, `gateway_http_${Number(status) || 0}`);
}

/** Read a response body as JSON under a byte cap; throws GatewayResponseError with a reason, never the body. */
async function readJsonCapped(res, op) {
  const type = String(res.headers?.get?.("content-type") || "");
  if (!/\bjson\b/i.test(type)) {
    try { await res.body?.cancel?.(); } catch { /* nothing to release */ }
    throw new GatewayResponseError(op, res.status, "non_json_response");
  }
  const declared = Number(res.headers?.get?.("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    try { await res.body?.cancel?.(); } catch { /* nothing to release */ }
    throw new GatewayResponseError(op, res.status, "response_too_large");
  }
  let text = "";
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw new GatewayResponseError(op, res.status, "response_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } else {
    text = String(await res.text());
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new GatewayResponseError(op, res.status, "response_too_large");
  }
  try { return JSON.parse(text); } catch { throw new GatewayResponseError(op, res.status, "invalid_json"); }
}

/**
 * The Gateway client: /supported, verify, settle and the balance read. Keyless
 * on every call. Not a routing facilitator (never handed to x402ResourceServer's
 * constructor): installGatewayRouting hands it a batched payment by scope.
 */
export class GatewayNanopaymentsClient {
  constructor({ fetchImpl, now, networks = Object.values(GATEWAY_NETWORK_NAMES), onPending = null, pendingWaitMs = gatewayPendingWaitMs(), pendingPollMs = PENDING_POLL_MS } = {}) {
    this._fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this._now = now || (() => Date.now());
    this._wanted = [...networks];
    this._kinds = new Map();
    this._pendingWaitMs = pendingWaitMs;
    this._pendingPollMs = pendingPollMs;
    // Called with { payer, network, nonce, amount, payTo, resource } for a settle
    // Gateway answered settlement_pending (src/gateway-nanopayments.js book).
    this._onPending = typeof onPending === "function" ? onPending : null;
  }

  toJSON() { return { facilitator: GATEWAY_LABEL }; }

  /** The kinds the last /supported read kept (caip2 -> kind). */
  kinds() { return this._kinds; }

  async _request(op, path, { method = "GET", body, timeoutMs }) {
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    Object.assign(headers, facilitatorHostKeyHeaders(`${GATEWAY_API_BASE}${path}`, headers));
    let res;
    try {
      res = await this._fetch(`${GATEWAY_API_BASE}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = String(e?.name || "");
      const reason = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error";
      const err = new GatewayResponseError(op, 0, reason);
      if (reason === "timeout") err.name = "TimeoutError";
      else err.code = "GATEWAY_NETWORK_ERROR";
      throw err;
    }
    if (res.status >= 300 && res.status < 400) throw new GatewayResponseError(op, res.status, "redirect_refused");
    let data = null;
    let parseError = null;
    try { data = await readJsonCapped(res, op); } catch (e) { parseError = e; }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, data, parseError };
  }

  /** Read /v1/x402/supported and keep the kinds for the wanted networks. */
  async getSupported() {
    const r = await this._request("supported", "/v1/x402/supported", { timeoutMs: SUPPORTED_TIMEOUT_MS });
    if (!r.ok) throw new GatewayResponseError("supported", r.status, r.parseError ? r.parseError.reason : reasonFromErrorBody(r.data, r.status));
    if (r.parseError) throw r.parseError;
    this._kinds = gatewayKindsFromSupported(r.data, this._wanted);
    return { kinds: [...this._kinds.values()].map((k) => ({ x402Version: 2, scheme: "exact", network: k.network, extra: { name: k.name, version: k.version, verifyingContract: k.verifyingContract } })) };
  }

  async verify(paymentPayload, paymentRequirements) {
    // A resend of a payment the pending book holds: decided from Gateway's
    // transfer record (installGatewayRouting), never verified at Gateway again.
    const resume = scope.getStore()?.resume;
    if (resume) {
      const payer = paymentPayload?.payload?.authorization?.from;
      // served: a sale is booked for the transfer; owed: a refund row is (the
      // buyer is repaid, never also served). Either way it is never run again.
      if (resume.outcome !== "accepted") return { isValid: false, invalidReason: resume.outcome === "failed" ? SETTLEMENT_FAILED_REASON : resume.outcome === "served" || resume.outcome === "owed" ? "nonce_already_used" : resume.outcome === "mismatch" ? "resource_mismatch" : SETTLEMENT_PENDING_REASON, payer };
      const bad = await resumeCheck(paymentPayload, paymentRequirements, this._kinds);
      return bad ? { isValid: false, invalidReason: bad, payer } : { isValid: true, payer };
    }
    const refused = await preflightGatewayPayment(paymentPayload, paymentRequirements, this._kinds, Math.floor(this._now() / 1000));
    if (refused) return { isValid: false, invalidReason: refused.reason, payer: refused.payer };
    const r = await this._request("verify", "/v1/x402/verify", {
      method: "POST", timeoutMs: VERIFY_TIMEOUT_MS,
      body: { paymentPayload, paymentRequirements },
    });
    if (!r.ok || r.parseError || !isObj(r.data) || typeof r.data.isValid !== "boolean") {
      const reason = r.parseError ? r.parseError.reason : !r.ok ? reasonFromErrorBody(r.data, r.status) : "invalid_verify_response";
      throw new VerifyError(r.ok ? 502 : r.status, { isValid: false, invalidReason: reason, invalidMessage: `Circle Gateway answered HTTP ${r.status}` });
    }
    // The payer is the signer this server verified, never an address Gateway names.
    const payer = paymentPayload.payload.authorization.from;
    if (r.data.isValid === true) return { isValid: true, payer };
    return { isValid: false, invalidReason: safeReason(r.data.invalidReason), payer };
  }

  async settle(paymentPayload, paymentRequirements) {
    const network = paymentRequirements?.network;
    const signedFrom = paymentPayload?.payload?.authorization?.from;
    const store = scope.getStore();
    // A resend Gateway already accepted (installGatewayRouting): served on its
    // transfer record, with no second settle call.
    if (store?.resume) {
      const r = store.resume;
      const bad = r.outcome !== "accepted" ? SETTLEMENT_PENDING_REASON : await resumeCheck(paymentPayload, paymentRequirements, this._kinds);
      if (bad) return { success: false, errorReason: bad, transaction: "", network, payer: ADDR.test(String(signedFrom || "")) ? signedFrom : undefined };
      return { success: true, transaction: r.transfer.id, network, payer: signedFrom };
    }
    const refused = await preflightGatewayPayment(paymentPayload, paymentRequirements, this._kinds, Math.floor(this._now() / 1000));
    if (refused) return { success: false, errorReason: refused.reason, transaction: "", network, payer: refused.payer };
    let r;
    try {
      r = await this._request("settle", "/v1/x402/settle", {
        method: "POST", timeoutMs: SETTLE_TIMEOUT_MS,
        body: { paymentPayload, paymentRequirements },
      });
    } catch (e) {
      // A refused redirect is Gateway's answer (nothing was taken); a timeout
      // or a dropped connection is not: Gateway may have the payment.
      if (e instanceof GatewayResponseError && e.reason === "redirect_refused") {
        throw new SettleError(e.status || 502, { success: false, errorReason: e.reason, errorMessage: `Circle Gateway answered HTTP ${e.status}`, transaction: "", network, payer: ADDR.test(String(signedFrom || "")) ? signedFrom : undefined });
      }
      return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, safeReason(e?.reason, "network_error"));
    }
    const bad = (status, reason) => new SettleError(status, {
      success: false, errorReason: reason, errorMessage: `Circle Gateway answered HTTP ${r.status}`,
      transaction: "", network, payer: ADDR.test(String(signedFrom || "")) ? signedFrom : undefined,
    });
    // A 5xx, a 2xx whose body is unreadable or malformed, and a success that
    // names no usable transaction leave the outcome unknown: Gateway may have
    // accepted the payment. Each is handled exactly as settlement_pending
    // (_unresolved). A 4xx is Gateway's refusal and stands.
    if (!r.ok && r.status >= 500) return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, `gateway_http_${r.status}`);
    if (!r.ok) throw bad(r.status, r.parseError ? r.parseError.reason : reasonFromErrorBody(r.data, r.status));
    if (r.parseError) return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, r.parseError.reason);
    const d = r.data;
    if (!isObj(d) || typeof d.success !== "boolean") return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, "invalid_settle_response");
    const payer = signedFrom; // verified by the preflight above
    if (d.success === true) {
      // A success names Gateway's transaction id (a UUID; a chain hash is also
      // taken) on this network; anything else is not proof of a settlement.
      // Kept in lower case, the form every lookup of it uses.
      const tx = String(d.transaction || "");
      if (!(UUID.test(tx) || TX_HASH.test(tx)) || (d.network !== undefined && d.network !== network)) return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, "invalid_settle_response");
      return { success: true, transaction: gatewayTransferId(tx), network, payer };
    }
    const reason = safeReason(d.errorReason);
    if (reason === SETTLEMENT_PENDING_REASON) return this._unresolved(paymentPayload, paymentRequirements, store, signedFrom, SETTLEMENT_PENDING_REASON);
    return { success: false, errorReason: reason, transaction: "", network, payer };
  }

  /**
   * A settle whose outcome is not known inside the call: Gateway answered
   * settlement_pending, or the call timed out, lost its connection, answered
   * a 5xx, or answered a success it cannot be held to. Gateway's transfer
   * record for the authorization is read for a bounded time first: accepted
   * is served, failed is refused (not charged). Still unknown, the payment is
   * booked by its authorization in the pending book (one resend and resolver
   * path for every cause) and the buyer is answered settlement_pending with
   * the transaction left empty, so @x402/core's own pending retry never
   * resends this nonce. A booking neither the book nor its journal took is
   * kept in memory, logged as an error, and pages (notePendingLost).
   */
  async _unresolved(paymentPayload, paymentRequirements, store, payer, cause) {
    const network = paymentRequirements?.network;
    const auth = paymentPayload?.payload?.authorization;
    const want = { payer, payTo: paymentRequirements?.payTo, amount: paymentRequirements?.amount, nonce: auth?.nonce, network };
    const found = await this._awaitTransfer(want, store?.req || null);
    if (found.state === "accepted") return { success: true, transaction: found.transfer.id, network, payer };
    if (found.state === "failed") return { success: false, errorReason: SETTLEMENT_FAILED_REASON, transaction: "", network, payer };
    if (this._onPending) {
      const entry = {
        payer, network, nonce: auth?.nonce, amount: String(paymentRequirements?.amount ?? ""), payTo: paymentRequirements?.payTo,
        resource: gatewayResourceOf(store?.req), ...arrivalOf(gatewayArrivalOf(store?.req)), validBefore: auth?.validBefore,
        origin: cause === SETTLEMENT_PENDING_REASON ? "pending" : "ambiguous", cause,
      };
      let booked = false;
      try { booked = await this._onPending(entry); } catch { booked = false; }
      // In the book: from here the book, not the settlement claim, guards
      // the authorization. Journaled or lost: the claim stays held.
      if (booked === true) { if (store?.req && typeof store.req === "object") store.req[GATEWAY_PENDING_BOOKED] = true; }
      else if (booked !== "journaled") notePendingLost(entry);
    }
    console.warn(`[gateway] batched settlement on ${network} unresolved at Gateway after the wait (${cause}); not reported as settled`);
    return { success: false, errorReason: SETTLEMENT_PENDING_REASON, transaction: "", network, payer };
  }

  /** The wait for a pending settlement: Gateway's transfer record for the
   *  authorization, polled until it answers or the budget ends. The budget
   *  is GATEWAY_PENDING_WAIT_MS, cut to the CDN answer window (less a
   *  reserve) for a request that came through the CDN proxy. */
  async _awaitTransfer(want, req) {
    let budget = this._pendingWaitMs;
    const left = cdnSyncLeftMs(req, this._now());
    if (left !== null) budget = Math.min(budget, left - CDN_PENDING_RESERVE_MS);
    const deadline = this._now() + budget;
    let last = { state: "none" };
    // Each read follows a pause (Gateway needs a moment to write the record)
    // and the last one lands at the deadline; a read never outlasts the
    // budget by more than a second.
    while (this._now() < deadline) {
      await sleepMs(Math.min(this._pendingPollMs, deadline - this._now()));
      last = await this.transferByAuthorization(want, { timeoutMs: Math.max(1000, Math.min(TRANSFER_TIMEOUT_MS, deadline - this._now())) });
      if (last.state === "accepted" || last.state === "failed") return last;
    }
    return last;
  }

  /** Gateway's transfer for one authorization (GET /v1/x402/transfers?nonce=,
   *  keyless): { state: "accepted" | "failed" | "none" | "unreadable",
   *  transfer }. Only a record that matches the authorization counts. */
  async transferByAuthorization(want, { timeoutMs = TRANSFER_TIMEOUT_MS } = {}) {
    if (!B32.test(String(want?.nonce || "")) || !ADDR.test(String(want?.payer || ""))) return { state: "unreadable" };
    let r;
    try {
      const q = new URLSearchParams({ nonce: lc(want.nonce), network: String(want.network || "") });
      r = await this._request("transfers", `/v1/x402/transfers?${q}`, { timeoutMs });
    } catch { return { state: "unreadable" }; }
    if (!r.ok || r.parseError || !isObj(r.data) || !Array.isArray(r.data.transfers) || r.data.transfers.length > 100) return { state: "unreadable" };
    // A record for this nonce in a shape we do not recognize is unreadable,
    // never "none": reading it as none could drop a payment Gateway took.
    const sameNonce = (t) => isObj(t) && lc(String(t.nonce || "")) === lc(want.nonce);
    if (r.data.transfers.some((t) => sameNonce(t) && !normalizeGatewayTransfer(t))) return { state: "unreadable" };
    const matches = r.data.transfers.map(normalizeGatewayTransfer).filter((t) => gatewayTransferMatches(t, want));
    const live = matches.find((t) => t.status !== "failed");
    if (live) return { state: "accepted", transfer: live };
    if (matches.length) return { state: "failed", transfer: matches[0] };
    return { state: "none" };
  }

  /**
   * Our available USDC in Gateway for `depositor`, summed over `domains`
   * (POST /v1/balances, keyless: a balance is readable by address). Returns
   * { usd, byDomain } or throws a GatewayResponseError.
   */
  async balances({ depositor, domains = Object.values(GATEWAY_DOMAINS) } = {}) {
    if (!ADDR.test(String(depositor || ""))) throw new GatewayResponseError("balances", 0, "invalid_depositor");
    const r = await this._request("balances", "/v1/balances", {
      method: "POST", timeoutMs: BALANCE_TIMEOUT_MS,
      body: { token: "USDC", sources: domains.map((domain) => ({ domain, depositor })) },
    });
    if (!r.ok) throw new GatewayResponseError("balances", r.status, r.parseError ? r.parseError.reason : reasonFromErrorBody(r.data, r.status));
    if (r.parseError) throw r.parseError;
    const rows = isObj(r.data) && Array.isArray(r.data.balances) ? r.data.balances : null;
    if (!rows) throw new GatewayResponseError("balances", r.status, "invalid_balances_response");
    const byDomain = {};
    let usd = 0;
    for (const row of rows) {
      if (!isObj(row) || !/^\d+(\.\d+)?$/.test(String(row.balance ?? ""))) throw new GatewayResponseError("balances", r.status, "invalid_balances_response");
      const n = Number(row.balance);
      byDomain[String(row.domain)] = n;
      usd += n;
    }
    return { usd: Number(usd.toFixed(6)), byDomain };
  }
}

// ---------------------------------------------------------------------------
// Routing: a batched payment goes to this client; every other payment reads
// the scope empty and takes the vendor's own lookup.
// ---------------------------------------------------------------------------
const scope = new AsyncLocalStorage();
const INSTALLED = Symbol.for("agent402.gatewayRouting");


/**
 * Wrap verifyPayment, settlePayment and getFacilitatorClient on an
 * x402ResourceServer INSTANCE. Idempotent per instance. `networks` is the set
 * of CAIP-2 ids the batched option is offered on: a batched payload for any
 * other network is refused by the client's own preflight (unsupported_network)
 * rather than handed to the plain facilitator.
 *
 * With `pendingBook` (createGatewayPendingBook), a batched payment whose
 * authorization the book holds is resolved against Gateway's transfer record
 * BEFORE any verify or settle call reaches Gateway:
 *   accepted -> one request takes the entry (claimResume), is verified and
 *               settled on the record (no Gateway call), and drops the entry
 *               on its final 200; any other end hands the entry back.
 *               `wasServed({ tx, network })` (a sale already booked for that
 *               transfer) drops the entry and refuses the resend instead.
 *   failed   -> the entry is dropped (Gateway charged nothing) and the resend
 *               is refused with settlement_failed.
 *   a resend for another route than the entry's (method and path) -> refused
 *               with resource_mismatch before Gateway is read; the entry stays.
 *   pending, unreadable, or another request holds the entry -> refused at
 *               verify with settlement_pending; the entry stays.
 */
export function installGatewayRouting(server, client, networks, { pendingBook = null, wasServed = null, owedExists = null, log = console.warn } = {}) {
  if (!server || server[INSTALLED]) return server;
  const nets = networks instanceof Set ? networks : new Set(networks || []);
  const batched = (paymentPayload, requirements) => isGatewayBatchedPayment(paymentPayload) || (isObj(requirements) && isObj(requirements.extra) && requirements.extra.name === GATEWAY_KIND_NAME);
  const origVerify = server.verifyPayment.bind(server);
  const origSettle = server.settlePayment.bind(server);
  const origClient = server.getFacilitatorClient.bind(server);
  const reqOfTransport = (tc) => tc?.request?.adapter?.req || null;
  // Resumes taken by a verify in this process, for the settle of the same
  // request: by request when the transport names one, else by entry key.
  const byReq = new WeakMap();
  const byKey = new Map();

  async function resolvePending(paymentPayload, requirements, req) {
    if (!pendingBook) return null;
    const a = paymentPayload?.payload?.authorization;
    if (!isObj(a) || !ADDR.test(String(a.from || "")) || !B32.test(String(a.nonce || ""))) return null;
    const network = requirements?.network;
    const key = pendingKey(network, a.from, a.nonce);
    let entry = null;
    try { entry = await pendingBook.get(key); } catch { return { outcome: "pending", key }; }
    if (!entry) return null;
    // The resend must be for the route the entry was booked on (method and
    // path): a pending payment never buys a different route at the same
    // price. Refused before Gateway is read; the entry stays pending.
    if ((entry.resource ?? null) !== gatewayResourceOf(req) || (entry.arrival ?? null) !== gatewayArrivalOf(req)) return { outcome: "mismatch", key };
    const found = await client.transferByAuthorization({ payer: a.from, payTo: requirements?.payTo, amount: requirements?.amount, nonce: a.nonce, network });
    if (found.state === "failed") {
      try { await pendingBook.resolve(key, { outcome: "not_charged", note: "Gateway reports the transfer failed" }); } catch { /* the entry stays; nothing is served either way */ }
      return { outcome: "failed", key };
    }
    if (found.state !== "accepted") return { outcome: "pending", key };
    if (typeof wasServed === "function") {
      let served = false;
      try { served = !!(await wasServed({ tx: found.transfer.id, network })); } catch { return { outcome: "pending", key }; }
      if (served) {
        try { await pendingBook.resolve(key, { outcome: "served", note: "a sale is already booked for this transfer" }); } catch { /* refused either way */ }
        return { outcome: "served", key };
      }
    }
    const owner = randomUUID();
    let took = false;
    try { took = await pendingBook.claimResume(key, owner); } catch { took = false; }
    if (!took) return { outcome: "pending", key };
    // Held: the resolver books an owed debt only while it holds the entry,
    // so read the refund ledger now. A debt booked for this transfer (its
    // entry's drop may have failed) means the buyer is repaid: never served.
    if (typeof owedExists === "function") {
      // A ledger that cannot be read says nothing either way: the resend is
      // told to wait and the entry handed back, never closed as owed (no
      // debt may exist, and a closed entry is never read again).
      let owed;
      try { owed = !!(await owedExists(found.transfer.id)); } catch { owed = null; }
      if (owed === null) {
        try { await pendingBook.releaseResume(key, owner); } catch { /* the hold lapses on its own */ }
        return { outcome: "pending", key };
      }
      if (owed) {
        let dropped = false;
        try { dropped = (await pendingBook.resolve(key, { outcome: "owed", note: "an owed debt is booked for this transfer", owner }))?.ok === true; } catch { dropped = false; }
        if (!dropped) { try { await pendingBook.releaseResume(key, owner); } catch { /* the hold lapses on its own */ } }
        return { outcome: "owed", key };
      }
    }
    const resume = { outcome: "accepted", key, owner, transfer: found.transfer, done: false };
    // The hold is renewed while this request runs, so a handler that runs
    // past the resume lease is never read as a dead holder: the resolver
    // cannot take the entry and book it owed while this run may still serve
    // it. Renewal stops at the request's end, or after RESUME_RENEW_MAX_MS.
    const renewStarted = Date.now();
    const renew = setInterval(() => {
      if (resume.done || Date.now() - renewStarted > RESUME_RENEW_MAX_MS) { clearInterval(renew); return; }
      Promise.resolve().then(() => pendingBook.renewResume?.(key, owner)).catch(() => {});
    }, resumeRenewMs());
    if (typeof renew.unref === "function") renew.unref();
    // The entry is dropped on this request's final 200 (served, and booked
    // once by the sale ledger) and handed back on any other end.
    const finish = async (served) => {
      if (resume.done) return;
      resume.done = true;
      clearInterval(renew);
      byKey.delete(key);
      let ok = false;
      try {
        ok = served
          ? (await pendingBook.resolve(key, { outcome: "served", note: "resent and served on Gateway's transfer record", owner }))?.ok === true
          : (await pendingBook.releaseResume(key, owner)) === true;
      } catch { ok = false; }
      if (!ok) log(`[gateway] pending entry ${shortKey(key)} could not be ${served ? "dropped" : "handed back"}; its hold lapses after the resume lease`);
    };
    resume.finish = finish;
    const res = req?.res;
    if (res && typeof res.once === "function") {
      byReq.set(req, resume);
      responseOnce(res, "finish", () => { void finish(res.statusCode === 200); });
      responseOnce(res, "close", () => { if (!res.writableFinished) void finish(false); });
    } else {
      byKey.set(key, resume);
    }
    return resume;
  }

  server.verifyPayment = async (paymentPayload, requirements, ...rest) => {
    if (!batched(paymentPayload, requirements)) return origVerify(paymentPayload, requirements, ...rest);
    const req = reqOfTransport(rest[1]);
    const resume = await resolvePending(paymentPayload, requirements, req);
    return scope.run({ client, network: requirements?.network, req, resume }, () => origVerify(paymentPayload, requirements, ...rest));
  };
  server.settlePayment = async (paymentPayload, requirements, ...rest) => {
    if (!batched(paymentPayload, requirements)) return origSettle(paymentPayload, requirements, ...rest);
    const req = reqOfTransport(rest[1]);
    const a = paymentPayload?.payload?.authorization;
    const key = isObj(a) ? pendingKey(requirements?.network, a.from, a.nonce) : null;
    const resume = (req && byReq.get(req)) || (key && byKey.get(key)) || null;
    // Without a response to watch, the settle's own outcome ends the resume.
    const watched = !!(req?.res && typeof req.res.once === "function");
    let result;
    try {
      result = await scope.run({ client, network: requirements?.network, req, resume }, () => origSettle(paymentPayload, requirements, ...rest));
    } catch (e) {
      if (resume && !watched) await resume.finish(false);
      throw e;
    }
    if (resume && !watched) await resume.finish(result?.success === true);
    return result;
  };
  server.getFacilitatorClient = (x402Version, network, scheme) => {
    const ctx = scope.getStore();
    if (ctx && scheme === "exact" && nets.has(String(network))) return ctx.client;
    return origClient(x402Version, network, scheme);
  };
  server[INSTALLED] = true;
  return server;
}

// ---------------------------------------------------------------------------
// The pending book: batched settlements whose outcome Gateway left unknown
// (settlement_pending, or a settle call that timed out, lost its connection,
// answered a 5xx or a success it cannot be held to), keyed by the
// authorization (network, payer, nonce). A resend of the same payment
// resolves its entry against Gateway's transfer record (installGatewayRouting);
// an entry no buyer comes back for is resolved by the pending resolver below
// (Gateway's transfer record, every ten minutes under a lease): confirmed and
// never served becomes an owed debt in the refund ledger, failed is dropped.
// Listed on /__operator/gateway-pending.json. Bounded.
//
// Never lost: a booking the store does not take (a database error, a write
// that did not land, a full book) is kept in a journal (the money journals'
// dead-letter, src/ledger-mirror.js: Redis with LEDGER_JOURNAL_REDIS, else
// local disk), exactly as the late-settlement book keeps its own
// (src/late-settlements.js), and the resolver lands it in the book before
// each tick. One the journal refuses too is held in this process, written to
// a file beside the book's (or in the temp directory when that one is not
// writable) so a restart reads it back, offered to the book and the journal
// again every LOST_RETRY_MS until one takes it, logged as an error and listed
// on the operator view. With a state database it is also written, keyed by
// its authorization, to a document of its own (gateway-pending-lost), so a
// deploy (a new container with no volume) reads it back. The word reads
// "unresolved" (it pages) while any booking sits in the journal or is held
// this way, so a booking outside the book is never silent.
// ---------------------------------------------------------------------------
export const PENDING_MAX_ENTRIES = 2000;
/** How long one resend may hold a pending entry before another may take it. */
export const RESUME_LEASE_MS = 10 * 60_000;
/** A resend renews its hold this often while it runs (a third of the lease,
 *  GATEWAY_RESUME_RENEW_MS overrides for tests), and for at most this long. */
export const RESUME_RENEW_MAX_MS = 30 * 60_000;
export function resumeRenewMs(env = process.env) {
  const n = Number(env.GATEWAY_RESUME_RENEW_MS);
  return Number.isFinite(n) && n >= 10 && n < RESUME_LEASE_MS ? n : Math.floor(RESUME_LEASE_MS / 3);
}
/** An entry still waiting this long reads "unresolved" (it pages):
 *  GATEWAY_PENDING_UNRESOLVED_HOURS, default 24. */
export const DEFAULT_PENDING_UNRESOLVED_HOURS = 24;
export function gatewayPendingUnresolvedMs(env = process.env) {
  const h = Number(env.GATEWAY_PENDING_UNRESOLVED_HOURS);
  return (Number.isFinite(h) && h > 0 && h <= 24 * 30 ? h : DEFAULT_PENDING_UNRESOLVED_HOURS) * 3_600_000;
}
export const pendingKey = (network, payer, nonce) => `${String(network)}|${lc(payer)}|${lc(nonce)}`;
// A booking key as a log line prints it: network|<payer by its first characters>|nonce.
const shortKey = (key) => { const p = String(key).split("|"); return p.length === 3 ? `${p[0]}|${shortPayer(p[1])}|${p[2]}` : "?"; };
/** The book's file (also the journal's base name). */
export function gatewayPendingFile(env = process.env) { return env.GATEWAY_PENDING_FILE || "/data/gateway-pending.json"; }

// Bookings neither the book nor its journal took, held in this process
// (bounded) until the book or the journal takes one on a retry, or an
// operator resolves it by key. Each one pages. Written to a local file on
// every change (the book's file name plus ".lost.json", or, when the book's
// directory is not writable, a file in a directory private to this process,
// made with mkdtemp and written 0600) and read back when a book is created,
// so a restart keeps them; with a state database each is also kept in the
// durable store below, so a deploy keeps them too.
const LOST_MAX = 200;
/** The durable store's bound (it also keeps what memory had to let go). */
export const LOST_DURABLE_MAX = 2000;
/** The word reads unresolved this long after a held booking was let go from
 *  memory (each is logged as an error, naming it). */
export const LOST_EVICTED_WINDOW_MS = 24 * 3600_000;
export const LOST_RETRY_MS = 60_000;
let lostPending = [];
let lostPaths = [];
const knownLostPaths = new Set();
let lostLander = null;
let lostRetryTimer = null;
let lostEvictedAt = 0;
let lostEvictedCount = 0;
// { load(): entries, put(entry): bool, del(keys): bool }, or null.
let lostDurable = null;
let lostDurableWrites = Promise.resolve();
let privateLostDir = null;
// The fallback path: a directory only this process made (mkdtemp, mode 0700),
// so its name cannot be guessed or planted in advance.
function privateLostPath(file) {
  try {
    if (!privateLostDir) privateLostDir = mkdtempSync(join(tmpdir(), "agent402-gw-lost-"));
    return join(privateLostDir, `${String(file).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120)}.lost.json`);
  } catch { return null; }
}
const lostPathsFor = (file) => [`${file}.lost.json`, { privateFor: file }];
function persistLost(log = console.error) {
  if (!lostPending.length) {
    for (const p of knownLostPaths) { try { rmSync(p, { force: true }); } catch { /* best effort */ } }
    return true;
  }
  const body = JSON.stringify({ lost: lostPending });
  for (const p0 of lostPaths) {
    const p = typeof p0 === "string" ? p0 : privateLostPath(p0.privateFor);
    if (!p) continue;
    try {
      privateWriteAtomic(p, body, { mkdir: true }); // private to this user, never through a link (src/private-file.js)
      knownLostPaths.add(p);
      // Written: the other path, if it holds an older copy, is cleared.
      for (const q of knownLostPaths) if (q !== p) { try { rmSync(q, { force: true }); } catch { /* best effort */ } }
      return true;
    } catch { /* try the next path */ }
  }
  if (lostPending.length) { try { log("[gateway] bookings held outside the pending book could not be written to local disk either; they live in this process only"); } catch { /* logging never throws */ } }
  return false;
}
function readLost(paths) {
  const out = [];
  for (const p of paths) {
    if (typeof p !== "string") continue;
    try {
      const b = JSON.parse(privateReadFile(p));
      for (const e of Array.isArray(b?.lost) ? b.lost : []) if (isObj(e) && typeof e.key === "string" && !out.some((x) => x.key === e.key)) out.push(e);
    } catch { /* absent or unreadable */ }
  }
  return out;
}
// Durable writes run one at a time, in order; a failure is logged as an
// error (the booking is still held in memory and on disk).
function durableWrite(label, fn, log = console.error) {
  const d = lostDurable;
  if (!d) return Promise.resolve(true);
  const run = lostDurableWrites.then(() => fn(d)).then((ok) => {
    if (ok !== true) { try { log(`[gateway] the durable store of bookings held outside the pending book did not take a ${label}; it is still held in memory and on local disk`); } catch { /* logging never throws */ } }
    return ok === true;
  }, () => { try { log(`[gateway] the durable store of bookings held outside the pending book failed a ${label}`); } catch { /* logging never throws */ } return false; });
  lostDurableWrites = run.catch(() => {});
  return run;
}
const lostEntryValid = (e) => isObj(e) && typeof e.key === "string" && e.key.length < 300;
// Hold one booking in memory; past LOST_MAX the oldest is let go from memory
// (it stays in the durable store when there is one), logged as an error that
// names it, and the word pages for LOST_EVICTED_WINDOW_MS.
function holdLost(e, log = console.error) {
  if (lostPending.some((x) => x.key === e.key)) return false;
  lostPending = [...lostPending, e];
  while (lostPending.length > LOST_MAX) {
    const [gone] = lostPending;
    lostPending = lostPending.slice(1);
    lostEvictedAt = Date.now();
    lostEvictedCount++;
    try { log(`[gateway] EVICTED from memory (more than ${LOST_MAX} bookings held outside the pending book): ${lostDurable ? shortKey(gone.key) : gone.key} on ${gone.network}, buyer ${lostDurable ? shortPayer(gone.payer) : gone.payer}, amount ${gone.amount ?? "?"}, nonce ${gone.nonce}; ${lostDurable ? "still in the durable store, offered to the book once memory has room" : "no durable store: resolve it by hand from this line"}`); } catch { /* logging never throws */ }
  }
  return true;
}
/** Whether a held booking was let go from memory inside the window. */
export function gatewayPendingLostEvictedRecently(t = Date.now()) { return lostEvictedAt > 0 && t - lostEvictedAt < LOST_EVICTED_WINDOW_MS; }
/** A durable store of held bookings on a JSON document (the state database). */
export function gatewayLostDurableStore(doc) {
  const ready = Promise.resolve(doc.load(null)).catch(() => null);
  const mapOf = (b) => (isObj(b) && isObj(b.lost) ? { ...b.lost } : {});
  return {
    async load() {
      await ready;
      const r = await doc.read();
      if (!r?.ok) throw new Error("unreadable");
      return Object.values(mapOf(r.body)).filter(lostEntryValid).sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
    },
    async put(e) {
      await ready;
      const r = await doc.update((b) => {
        const lost = mapOf(b);
        lost[e.key] = e;
        const keys = Object.keys(lost);
        if (keys.length > LOST_DURABLE_MAX) {
          const drop = keys.sort((x, y) => Number(lost[x]?.at || 0) - Number(lost[y]?.at || 0)).slice(0, keys.length - LOST_DURABLE_MAX);
          for (const k of drop) { try { console.error(`[gateway] EVICTED from the durable store of held bookings (more than ${LOST_DURABLE_MAX}): ${k}`); } catch { /* logging never throws */ } delete lost[k]; }
        }
        return { lost };
      }, { fallback: null });
      return !!r?.ok;
    },
    async del(keys) {
      await ready;
      const r = await doc.update((b) => { const lost = mapOf(b); for (const k of keys) delete lost[k]; return { lost }; }, { fallback: null });
      return !!r?.ok;
    },
  };
}
function scheduleLostRetry() {
  if (lostRetryTimer || !lostPending.length || !lostLander) return;
  lostRetryTimer = setTimeout(() => {
    lostRetryTimer = null;
    retryLostPending().catch(() => {}).finally(() => scheduleLostRetry());
  }, LOST_RETRY_MS);
  if (typeof lostRetryTimer.unref === "function") lostRetryTimer.unref();
}
// Bookings the durable store holds that memory does not (an earlier
// container's, or ones memory let go) come back while memory has room.
async function adoptDurable(log = console.error) {
  if (!lostDurable || lostPending.length >= LOST_MAX) return 0;
  let list;
  try { list = await lostDurable.load(); } catch { return 0; }
  let n = 0;
  for (const e of list) {
    if (lostPending.length >= LOST_MAX) break;
    if (lostPending.some((x) => x.key === e.key)) continue;
    lostPending = [...lostPending, e];
    n++;
  }
  if (n) { persistLost(log); scheduleLostRetry(); }
  return n;
}
/** Offer every held booking to the book (and its journal) again; one either
 *  takes is no longer held. Resolves how many landed. */
export async function retryLostPending(book = lostLander) {
  if (!book) return 0;
  await adoptDurable();
  if (!lostPending.length) return 0;
  let landed = 0;
  const gone = [];
  for (const e of [...lostPending]) {
    let r = false;
    try { r = await book.book(e.booking || e, { quiet: true, at: e.at }); } catch { r = false; }
    if (r === true || r === "journaled") {
      lostPending = lostPending.filter((x) => x.key !== e.key);
      gone.push(e.key);
      landed++;
    }
  }
  if (landed) {
    await durableWrite("removal", (d) => d.del(gone));
    persistLost();
    try { console.warn(`[gateway] ${landed} pending booking(s) held outside the book landed on a retry`); } catch { /* logging never throws */ }
  }
  return landed;
}
/** Called by the client when a pending booking could not be kept anywhere. */
export function notePendingLost(entry, log = console.error) {
  const e = {
    key: pendingKey(entry?.network, entry?.payer, entry?.nonce), network: String(entry?.network || ""), payer: lc(entry?.payer), nonce: lc(entry?.nonce),
    amount: UINT.test(String(entry?.amount ?? "")) ? String(entry.amount) : null, resource: typeof entry?.resource === "string" ? entry.resource.slice(0, 300) : null,
    cause: typeof entry?.cause === "string" ? entry.cause.slice(0, 64) : null, at: Date.now(), state: "lost",
    // What the book needs to take it on a retry.
    booking: {
      payer: entry?.payer, network: entry?.network, nonce: entry?.nonce, amount: entry?.amount, payTo: entry?.payTo, resource: entry?.resource,
      slug: entry?.slug, validBefore: entry?.validBefore, origin: entry?.origin, cause: entry?.cause, ...arrivalOf(entry?.arrival),
    },
  };
  // Logged first, so a line naming the booking always comes before any
  // eviction line it causes.
  try { log(`[gateway] a batched settlement on ${e.network} left unresolved could NOT be booked (book and journal both refused); if Gateway settled it the buyer ${shortPayer(e.payer)} is owed ${e.amount ?? "?"} (nonce ${e.nonce}). Kept on local disk${lostDurable ? " and in the durable store" : ""} and offered to the book again every ${Math.round(LOST_RETRY_MS / 1000)} s; resolve it by hand on /__operator/gateway-pending.json`); } catch { /* logging never throws */ }
  if (holdLost(e, log)) void durableWrite("booking", (d) => d.put(e), log);
  persistLost(log);
  scheduleLostRetry();
}
/** The bookings held outside the book (operator view; the word reads them). */
export function gatewayPendingLost() { return lostPending.map(({ booking: _b, ...e }) => ({ ...e })); }
/** Test-only: forget the held bookings in memory (a restart), or also on disk. */
export function _resetGatewayPendingLostForTests({ disk = true } = {}) {
  lostDurable = null;
  lostDurableWrites = Promise.resolve();
  if (disk) { lostPending = []; persistLost(() => {}); }
  lostPending = [];
  lostPaths = [];
  knownLostPaths.clear();
  lostLander = null;
  lostEvictedAt = 0;
  lostEvictedCount = 0;
  privateLostDir = null;
  if (lostRetryTimer) { clearTimeout(lostRetryTimer); lostRetryTimer = null; }
}
/** Test-only: the local files held bookings were written to. */
export function _gatewayLostPathsForTests() { return [...knownLostPaths]; }
/** Test-only: wait for the durable writes queued so far. */
export function _gatewayLostDurableSettled() { return lostDurableWrites; }

export function createGatewayPendingBook({ file = gatewayPendingFile(), now = () => Date.now(), log = console.warn, maxEntries = PENDING_MAX_ENTRIES, unresolvedMs = gatewayPendingUnresolvedMs(), journal = null, alarm = console.error, onChange = null, lostStore = undefined } = {}) {
  let state = { pending: {} };
  const absorb = (s) => { if (isObj(s) && isObj(s.pending)) state = { pending: { ...s.pending } }; };
  const doc = createJsonDocument({ name: "gateway-pending", file, log: () => {} });
  absorb(doc.loadSync(null));
  const PG = doc.backend === "pg";
  const ready = trackStoreReady(PG ? doc.load(null).then(absorb) : Promise.resolve(), "gateway-pending");
  // Bookings an earlier process held outside the book come back: from the
  // local file now, and from the durable store (a state database: a deploy
  // starts a container with no volume) once it is read.
  lostPaths = lostPathsFor(file);
  for (const p of lostPaths) if (typeof p === "string") knownLostPaths.add(p);
  for (const e of readLost(lostPaths)) holdLost(e, alarm);
  if (lostStore !== undefined) lostDurable = lostStore;
  else lostDurable = PG ? gatewayLostDurableStore(createJsonDocument({ name: "gateway-pending-lost", file: `${file}.lost-store.json`, log: () => {} })) : null;
  const durableReady = lostDurable ? adoptDurable(alarm).catch(() => 0) : Promise.resolve(0);
  const refresh = async () => {
    try {
      const b = PG ? await doc.load(null) : doc.loadSync(null);
      if (isObj(b)) absorb(b); else state = { pending: {} };
    } catch { /* keep the last body read */ }
  };
  // One change at a time in this process (a file read between another
  // change's mutation and its save would lose that mutation); across
  // replicas the database update is the compare-and-set. A mutator may run
  // more than once under the database, so each run starts from the body it
  // is handed and decides afresh. Resolves true only when the write landed.
  let queue = Promise.resolve();
  const changeNow = async (fn) => {
    if (!PG) {
      await refresh();
      const next = { pending: { ...state.pending } };
      fn(next.pending);
      if (!(await doc.save(next))) return false;
      state = next;
      return true;
    }
    const r = await doc.update((b) => { const pending = isObj(b) && isObj(b.pending) ? { ...b.pending } : {}; fn(pending); return { pending }; }, { fallback: null });
    if (r.ok) absorb(r.body);
    return !!r.ok;
  };
  // Every write attempt tells the owner, so a word it holds is read afresh.
  const changed = (r) => { try { onChange?.(); } catch { /* a listener never breaks a write */ } return r; };
  const change = (fn) => { const run = queue.then(() => changeNow(fn), () => changeNow(fn)).then(changed, (e) => { changed(); throw e; }); queue = run.catch(() => {}); return run; };
  const entries = () => Object.values(state.pending);
  let journalImpl = journal;
  const journalOf = async () => {
    if (journalImpl) return journalImpl;
    const { createDeadLetter } = await import("./ledger-mirror.js");
    const { stateDbSchema } = await import("./state-db.js");
    journalImpl = createDeadLetter({ file: `${file}.pending.ndjson`, name: "gatewayPending", journalKey: PG ? `${stateDbSchema()}:gatewayPending` : "" });
    return journalImpl;
  };
  const journalCount = async () => {
    const j = await journalOf();
    const st = typeof j?.state === "function" ? j.state() : null;
    return Number(st?.total ?? (typeof j?.size === "function" ? j.size() : 0)) || 0;
  };
  // One entry into the store: "made", "exists", "full", or "failed".
  const put = async (entry) => {
    let out = "failed";
    let wrote = false;
    try {
      wrote = await change((pending) => {
        if (pending[entry.key]) { out = "exists"; return; }
        if (Object.keys(pending).length >= maxEntries) { out = "full"; return; }
        pending[entry.key] = entry;
        out = "made";
      });
    } catch { wrote = false; }
    if (out === "made" && wrote !== true) return "failed";
    return out;
  };
  const book = {
    ready,
    refresh,
    /**
     * Book one unresolved settlement under its authorization. Answers true
     * when the book holds it (made now, or already there), "journaled" when
     * the store did not take it and the journal did (the resolver lands it
     * later), false when it is refused as malformed or kept nowhere.
     */
    async book({ payer, network, nonce, amount, payTo, resource, slug, validBefore, origin, cause, arrival } = {}, { quiet = false, at = null } = {}) {
      if (!ADDR.test(String(payer || "")) || !B32.test(String(nonce || "")) || !/^eip155:[0-9]{1,12}$/.test(String(network || ""))) return false;
      const key = pendingKey(network, payer, nonce);
      const entry = {
        key, network, payer: lc(payer), nonce: lc(nonce), amount: UINT.test(String(amount ?? "")) ? String(amount) : null,
        payTo: ADDR.test(String(payTo || "")) ? lc(payTo) : null, resource: typeof resource === "string" ? resource.slice(0, 300) : null,
        slug: typeof slug === "string" && /^[a-z0-9][a-z0-9._/-]{0,119}$/i.test(slug) ? slug : null, ...arrivalOf(arrival),
        validBefore: UINT.test(String(validBefore ?? "")) ? String(validBefore) : null,
        origin: origin === "ambiguous" ? "ambiguous" : "pending", cause: typeof cause === "string" ? safeReason(cause, "unknown") : null,
        // A retry of a booking held outside the book keeps when it happened.
        at: Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : now(), state: "pending",
      };
      const r = await put(entry);
      if (r === "made" || r === "exists") return true;
      if (r === "full") log(`[gateway] pending book full (${maxEntries}); a pending settlement on ${network} is kept in the journal`);
      let id = null;
      try { const j = await journalOf(); id = j ? j.add("gateway-pending", entry) : null; } catch { id = null; }
      if (id == null) {
        if (!quiet) alarm(`[gateway] pending settlement ${shortKey(key)} could not be written to the book or its journal`);
        return false;
      }
      log(`[gateway] pending settlement ${shortKey(key)}: the book did not take it (${r}); kept in the journal until the resolver lands it`);
      return "journaled";
    },
    /** Land what the journal holds in the book. Resolves how many landed. */
    async drainJournal() {
      // Bookings held outside the book (this process's, or an earlier
      // process's read back from disk) are offered to it first.
      try { await retryLostPending(this); } catch { /* the next tick retries */ }
      let j;
      try { j = await journalOf(); } catch { return 0; }
      if (!j || !((await journalCount()) > 0)) return 0;
      try {
        return await j.drain(async (e) => {
          const entry = e?.payload;
          if (!isObj(entry) || typeof entry.key !== "string") return "drop";
          const r = await put(entry);
          return r === "made" || r === "exists" ? "landed" : "stop";
        });
      } catch { return 0; }
    },
    /** Drop an entry that is reconciled: repaid, failed at Gateway, served, or
     *  booked as an owed debt in the refund ledger (the resolver). Answers
     *  ok only when the drop landed in the store; logged only then. A key
     *  held in memory only (gatewayPendingLost) is released the same way. */
    async resolve(key, { outcome, note, owner = null } = {}) {
      if (!["refunded", "not_charged", "served", "owed"].includes(outcome)) return { ok: false, error: 'outcome must be "refunded", "not_charged", "served" or "owed"' };
      if (typeof key !== "string") return { ok: false, error: "no such entry" };
      if (!state.pending[key]) await refresh();
      if (!state.pending[key]) {
        if (lostPending.some((e) => e.key === key)) {
          if (lostDurable && !(await durableWrite("resolution", (d) => d.del([key]), alarm))) return { ok: false, error: "the durable store of held bookings could not be written; the booking is kept" };
          lostPending = lostPending.filter((e) => e.key !== key);
          persistLost(log);
          log(`[gateway] pending entry ${shortKey(key)} (held in memory only) resolved as ${outcome}${note ? ` (${String(note).slice(0, 200)})` : ""}`);
          return { ok: true, key, outcome };
        }
        return { ok: false, error: "no such entry" };
      }
      // An entry another request or the resolver holds (resuming, its lease
      // live) is theirs to close: dropping it under them would let the holder
      // serve, or book owed, an entry already gone.
      let held = false;
      let wrote = false;
      try {
        wrote = await change((pending) => {
          held = false;
          const e = pending[key];
          if (e && e.state === "resuming" && e.owner !== owner && now() - Number(e.resumeAt || 0) < RESUME_LEASE_MS) { held = true; return; }
          delete pending[key];
        });
      } catch { wrote = false; }
      if (held) return { ok: false, error: "the entry is held by a resend or the resolver; it is closed by its holder" };
      if (wrote !== true) return { ok: false, error: "the pending book could not be written" };
      log(`[gateway] pending entry ${shortKey(key)} resolved as ${outcome}${note ? ` (${String(note).slice(0, 200)})` : ""}`);
      return { ok: true, key, outcome };
    },
    /** The entry for one authorization key, read from the shared store. */
    async get(key) {
      await refresh();
      return typeof key === "string" && state.pending[key] ? { ...state.pending[key] } : null;
    },
    /** Take an entry for one resend (installGatewayRouting): true when this
     *  owner now holds it. Another owner's hold lapses after `leaseMs`, so a
     *  replica that died mid-request cannot strand the entry. */
    async claimResume(key, owner, { leaseMs = RESUME_LEASE_MS } = {}) {
      let took = false;
      const wrote = await change((pending) => {
        took = false;
        const e = pending[key];
        if (!e) return;
        if (e.state === "resuming" && e.owner !== owner && now() - Number(e.resumeAt || 0) < leaseMs) return;
        pending[key] = { ...e, state: "resuming", owner, resumeAt: now() };
        took = true;
      });
      return took && wrote === true;
    },
    /** Renew a hold this owner has (its lease restarts). True only when the
     *  write landed and the entry is still this owner's. */
    async renewResume(key, owner) {
      let mine = false;
      const wrote = await change((pending) => {
        mine = false;
        const e = pending[key];
        if (!e || e.state !== "resuming" || e.owner !== owner) return;
        pending[key] = { ...e, resumeAt: now() };
        mine = true;
      });
      return mine && wrote === true;
    },
    /** Hand an entry back after a resend that was not served. True only when
     *  the write landed. */
    async releaseResume(key, owner) {
      let back = false;
      const wrote = await change((pending) => {
        back = false;
        const e = pending[key];
        if (!e || e.owner !== owner) return;
        const { owner: _o, resumeAt: _r, ...rest } = e;
        pending[key] = { ...rest, state: "pending" };
        back = true;
      });
      return back && wrote === true;
    },
    list() { return entries(); },
    /** One word for /api/gateway-status: ok / pending / near_capacity /
     *  unresolved (an entry has waited past unresolvedMs, or a booking sits
     *  in the journal or in memory, outside the book) / full. */
    async alarmStatus() {
      await refresh();
      const list = entries();
      const n = list.length;
      if (n >= maxEntries) return "full";
      if (lostPending.length || gatewayPendingLostEvictedRecently()) return "unresolved";
      let journaled = 0;
      try { journaled = await journalCount(); } catch { journaled = 1; }
      if (journaled > 0) return "unresolved";
      if (list.some((e) => now() - Number(e.at || 0) >= unresolvedMs)) return "unresolved";
      if (n >= Math.ceil(maxEntries * 0.8)) return "near_capacity";
      return n ? "pending" : "ok";
    },
    async operatorView() {
      await refresh();
      let journaled = null;
      try { journaled = await journalCount(); } catch { journaled = null; }
      // heldInMemory stays the list a rollback reads: an older build ignores
      // the durable store, so the operator view always names what is held.
      let heldDurable = null;
      if (lostDurable) { try { heldDurable = (await lostDurable.load()).length; } catch { heldDurable = null; } }
      return {
        status: await this.alarmStatus(), count: entries().length, journaled, entries: entries().sort((a, b) => a.at - b.at), heldInMemory: gatewayPendingLost(),
        heldDurable, evictedFromMemory: lostEvictedCount, lastEvictedAt: lostEvictedAt || null,
      };
    },
  };
  lostLander = book;
  book.lostReady = durableReady;
  scheduleLostRetry();
  return book;
}

// ---------------------------------------------------------------------------
// The pending resolver: every entry is read against Gateway's transfer record
// (the keyless lookup by nonce, transferByAuthorization) on a schedule, so a
// payment nobody resends is still settled in the books:
//   confirmed / completed, never served -> one owed debt in the refund ledger
//       (wire gateway-batched, evidence the Gateway transfer id, priced at the
//       amount the buyer signed, under the catalog slug booked with the
//       entry), which refund-run proves at Gateway and repays; the entry is
//       dropped once the row is there.
//   confirmed / completed, a sale booked for it -> dropped as served.
//   failed -> dropped, not charged.
//   no record, and the authorization's validBefore has passed -> dropped,
//       not charged (it can no longer settle).
//   no record for an entry booked after an ambiguous settle call (no
//       settlement_pending from Gateway), GATEWAY_AMBIGUOUS_NONE_MINUTES
//       (default 60) after it was booked -> dropped, not charged: Gateway
//       never took it.
//   received / batched, none otherwise, unreadable -> kept for the next tick.
// Each tick first lands what the book's journal holds. The resolver holds the
// entry (claimResume) while it decides, so a resend in the same moment is
// told to wait and the buyer is never both served and owed. Evidence is the
// transfer id and the ledger is insert-if-absent by evidence, so a tick that
// books and then fails to drop books nothing more the next time; a drop that
// did not land is counted kept. Bounded per tick; entries are read in turn.
// ---------------------------------------------------------------------------
export const PENDING_RESOLVE_INTERVAL_MS = 10 * 60_000;
export const PENDING_RESOLVE_MAX_PER_TICK = 25;
/** Gateway statuses that prove the buyer was charged (as src/payment-verify.js). */
export const PROVEN_TRANSFER_STATUSES = Object.freeze(["confirmed", "completed"]);
export const DEFAULT_AMBIGUOUS_NONE_MINUTES = 60;
export function gatewayAmbiguousNoneMs(env = process.env) {
  const m = Number(env.GATEWAY_AMBIGUOUS_NONE_MINUTES);
  return (Number.isFinite(m) && m >= 10 && m <= 24 * 60 ? m : DEFAULT_AMBIGUOUS_NONE_MINUTES) * 60_000;
}

/** The slug a debt row carries when the entry booked none (a route the
 *  catalog does not list): the booked path, without its /api/ prefix. */
export function slugOfResource(resource) {
  const path = typeof resource === "string" ? String(resource.split(" ").pop() || "") : "";
  const p = path.replace(/(?<!\/)\/+$/, "");
  const s = (p.startsWith("/api/") ? p.slice(5) : p.replace(/^\//, "")).slice(0, 120);
  return /^[a-z0-9][a-z0-9._/-]{0,119}$/i.test(s) ? s : "gateway-pending";
}

/**
 * The resolver: `tick()` reads up to `maxPerTick` entries and returns counts.
 * `recordOwed(row)` books a debt (recordRefundOwed), `owedExists(evidence)`
 * says whether the ledger holds a row for it, `wasServed({ tx, network })`
 * whether a sale is booked for the transfer. `payTo` is the fallback payTo
 * for an entry booked without one.
 */
export function createGatewayPendingResolver({ book, client, recordOwed, owedExists, wasServed = null, payTo = null, maxPerTick = PENDING_RESOLVE_MAX_PER_TICK, now = () => Date.now(), ambiguousNoneMs = gatewayAmbiguousNoneMs(), log = console.warn } = {}) {
  let cursor = 0;
  const drop = async (key, outcome, note, owner) => {
    try { return (await book.resolve(key, { outcome, note, owner }))?.ok === true; } catch { return false; }
  };
  async function decide(e) {
    const amount = String(e.amount ?? "");
    const pay = e.payTo || payTo;
    if (!UINT.test(amount) || !ADDR.test(String(pay || ""))) return "kept";
    const owner = `resolver-${randomUUID()}`;
    if (!(await book.claimResume(e.key, owner))) return "kept";
    let release = true;
    try {
      const found = await client.transferByAuthorization({ payer: e.payer, payTo: pay, amount, nonce: e.nonce, network: e.network });
      if (found.state === "failed") {
        if (!(await drop(e.key, "not_charged", "Gateway reports the transfer failed", owner))) return "kept";
        release = false;
        return "not_charged";
      }
      if (found.state === "none") {
        const expired = UINT.test(String(e.validBefore ?? "")) && BigInt(e.validBefore) * 1000n < BigInt(Math.floor(now()));
        const neverTaken = e.origin === "ambiguous" && now() - Number(e.at || 0) >= ambiguousNoneMs;
        // Gateway itself answered settlement_pending for this one: no record is
        // never read as not charged; it waits for an operator (the word pages
        // once it is old).
        if (e.origin !== "ambiguous") return "kept";
        if (!expired && !neverTaken) return "kept";
        if (!(await drop(e.key, "not_charged", expired ? "no Gateway transfer and the authorization has expired" : "no Gateway transfer for an ambiguous settle call", owner))) return "kept";
        release = false;
        return "not_charged";
      }
      if (found.state !== "accepted" || !PROVEN_TRANSFER_STATUSES.includes(found.transfer.status)) return "kept";
      const tx = gatewayTransferId(found.transfer.id);
      if (typeof wasServed === "function" && await wasServed({ tx, network: e.network })) {
        if (!(await drop(e.key, "served", "a sale is booked for this transfer", owner))) return "kept";
        release = false;
        return "served";
      }
      if (!(await owedExists(tx))) {
        await recordOwed({
          slug: e.slug || slugOfResource(e.resource), network: e.network, payer: e.payer,
          priceUsd: Number(BigInt(amount)) / 1e6, tx, httpStatus: 402, wire: GATEWAY_WIRE,
          note: "batched payment settled at Gateway after its request was answered pending; never served",
        });
      }
      // Dropped only once the debt is in the ledger; otherwise kept for the next tick.
      if (!(await owedExists(tx))) return "kept";
      // Dropped as owed. Should the drop not land, the entry stays, and a
      // resend that takes it reads the owed row first (installGatewayRouting)
      // and is refused.
      if (!(await drop(e.key, "owed", `owed debt booked for Gateway transfer ${tx}`, owner))) return "kept";
      release = false;
      return "owed";
    } finally {
      if (release) { try { await book.releaseResume(e.key, owner); } catch { /* the hold lapses on its own */ } }
    }
  }
  return {
    async tick() {
      const out = { read: 0, owed: 0, not_charged: 0, served: 0, kept: 0, journaled: 0 };
      try { out.journaled = typeof book.drainJournal === "function" ? await book.drainJournal() : 0; } catch { out.journaled = 0; }
      try { await book.refresh(); } catch { return out; }
      const all = book.list().sort((a, b) => (a.at - b.at) || String(a.key).localeCompare(String(b.key)));
      if (!all.length) { cursor = 0; return out; }
      const start = cursor % all.length;
      const turn = [...all.slice(start), ...all.slice(0, start)].slice(0, Math.max(1, maxPerTick));
      cursor = start + turn.length;
      for (const e of turn) {
        out.read++;
        let r = "kept";
        try { r = await decide(e); } catch (err) { log(`[gateway] pending resolver: ${String(err?.message || err).slice(0, 120)}`); }
        out[r] = (out[r] || 0) + 1;
      }
      if (out.owed || out.not_charged || out.served || out.journaled) log(`[gateway] pending resolver: ${out.journaled} landed from the journal, ${out.owed} owed, ${out.not_charged} not charged, ${out.served} served, ${out.kept} kept`);
      return out;
    },
  };
}

let resolverTimer = null;
/** Run the resolver every `intervalMs` under one lease across replicas. */
export function startGatewayPendingResolver(opts = {}, { intervalMs = Number(process.env.GATEWAY_PENDING_RESOLVE_MS) > 0 ? Number(process.env.GATEWAY_PENDING_RESOLVE_MS) : PENDING_RESOLVE_INTERVAL_MS } = {}) {
  if (resolverTimer) return null;
  const resolver = createGatewayPendingResolver(opts);
  const tick = leased("gateway-pending-resolver", { ttlMs: Math.max(intervalMs, 120_000) }, () => resolver.tick());
  const run = () => { tick().catch(() => {}); };
  resolverTimer = setInterval(run, intervalMs);
  if (typeof resolverTimer.unref === "function") resolverTimer.unref();
  setTimeout(run, Math.min(30_000, intervalMs)).unref?.();
  return resolver;
}

// ---------------------------------------------------------------------------
// The balance watch: our Gateway balance, read every interval and bucketed to
// a word for /api/gateway-status (figure on the operator view only).
// ---------------------------------------------------------------------------
let balanceState = { usd: null, byDomain: null, readAt: 0, error: null, started: false };

/** Read once and remember. Never throws. */
export async function refreshGatewayBalance(client, { depositor, domains, now = () => Date.now() } = {}) {
  try {
    const b = await client.balances({ depositor, domains });
    balanceState = { ...balanceState, usd: b.usd, byDomain: b.byDomain, readAt: now(), error: null };
  } catch (e) {
    balanceState = { ...balanceState, error: String(e?.reason || e?.name || "error").slice(0, 40), readAt: balanceState.readAt };
  }
  return balanceState;
}

export function startGatewayBalanceWatch(client, { depositor, domains, intervalMs = Number(process.env.GATEWAY_BALANCE_READ_MS) > 0 ? Number(process.env.GATEWAY_BALANCE_READ_MS) : 10 * 60_000 } = {}) {
  if (balanceState.started) return;
  balanceState = { ...balanceState, started: true };
  const tick = () => refreshGatewayBalance(client, { depositor, domains }).catch(() => {});
  const t = setInterval(tick, intervalMs);
  if (typeof t.unref === "function") t.unref();
  setTimeout(tick, 1500).unref?.();
}

/** The status word (and, for the operator, the figure). off while the
 *  option is off or no watch runs; unknown until a read lands. */
export function gatewayBalanceStatus({ full = false, env = process.env } = {}) {
  if (!balanceState.started) return { status: "off" };
  const alertUsd = gatewayWithdrawAlertUsd(env);
  const status = balanceState.usd == null ? "unknown" : balanceState.usd >= alertUsd ? "withdraw" : "ok";
  if (!full) return { status };
  return { status, usd: balanceState.usd, byDomain: balanceState.byDomain, readAt: balanceState.readAt ? new Date(balanceState.readAt).toISOString() : null, alertUsd, ...(balanceState.error ? { lastError: balanceState.error } : {}) };
}

/** Test-only. */
export function _resetGatewayBalanceForTests() { balanceState = { usd: null, byDomain: null, readAt: 0, error: null, started: false }; }

// ---------------------------------------------------------------------------
// The live offer, for the public surfaces (set by src/payments.js from the
// final boot offer; empty until then and with the switch off).
// ---------------------------------------------------------------------------
let liveKinds = new Map();
export function setGatewayOffer(kinds) { liveKinds = kinds instanceof Map ? kinds : new Map(); }

/** The batched option as the public surfaces describe it: null when off. */
export function gatewayOfferPublic() {
  if (!liveKinds.size) return null;
  const networks = {};
  for (const k of liveKinds.values()) {
    networks[k.network] = { scheme: "exact", kind: k.name, asset: k.asset, verifyingContract: k.verifyingContract, extra: { name: k.name, version: k.version, verifyingContract: k.verifyingContract }, maxTimeoutSeconds: k.maxTimeoutSeconds, minValiditySeconds: k.minValiditySeconds };
  }
  return {
    kind: GATEWAY_KIND_NAME,
    wire: GATEWAY_WIRE,
    networks,
    buyerGas: "none per payment. After a USDC deposit into Gateway (an on-chain transfer the buyer makes and pays gas for), each payment is a signature against that balance, with no gas per payment.",
    settlement: "batched off chain by Circle Gateway and credited to the seller's Gateway balance",
    note: "Offered beside the plain accept on the same networks at the same price; identity-bound routes and routes with a lasting effect keep the plain accept only. A payment whose accept carries extra.name GatewayWalletBatched is verified and settled through Circle Gateway; every other payment settles through the network's facilitator as before.",
  };
}

/** The network short names the option is live on, in RAILS order ("arc", "base"). */
export function gatewayOfferNetworkNames() {
  const byCaip2 = Object.fromEntries(Object.entries(GATEWAY_NETWORK_NAMES).map(([n, c]) => [c, n]));
  return [...liveKinds.keys()].map((c) => byCaip2[c] || c);
}

/** True when the batched option is live on `caip2`. */
export function gatewayOfferedOn(caip2) { return liveKinds.has(String(caip2 || "")); }
