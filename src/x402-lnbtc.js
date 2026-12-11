// The x402 `exact` scheme on Bitcoin Lightning (`lnbtc`), per
// specs/schemes/exact/scheme_exact_lnbtc.md in the x402 repository, served
// and settled by this server itself (no outside facilitator; the scheme's
// checks run here, in its order, with its error strings).
//
// Offer: one more entry in the 402's `accepts`, on mainnet only
// (lnbtc:000000000019d6689c085ae165831e93, BOLT11 `bc`), only while X402_LNBTC
// is on, and only for a request this server can bind under the `http:1`
// profile: a GET with no body, whose PaymentRequired resource URL is exactly
// the bound URL (no header is bound: this server's tools choose nothing by a
// request header; a query string the paywall's resource URL leaves out is
// added to it on such a 402). The invoice is the rail's one invoice for this 402, minted
// with the request hash as its signed description hash; `payTo` is the key
// the invoice is signed by. The entry names the `upfront` payment flow, the
// only one the scheme allows: a Lightning payment is final before the run,
// and a run that then fails is owed and repaid in sats on claim.
//
// Settlement: a PAYMENT-SIGNATURE (or X-PAYMENT) whose accepted network is an
// lnbtc one is decided here, before the x402 paywall: the request hash is
// computed again from the request that will run, the accepted invoice is
// decoded strictly and held to it, the preimage to its payment hash, and the
// invoice must be one this server issued for that request (the hosted
// wallet's signing key is shared with others, so the issued-invoice table,
// not the key alone, is what makes an invoice ours). The claim is the rail's
// (one run per payment hash, across containers). The answer carries
// PAYMENT-RESPONSE { success, transaction: <payment hash>, network } and no
// payer (Lightning names none).
import { createHash } from "node:crypto";
import { decodeBolt11 } from "./bolt11.js";
import { x402LnbtcEnabled } from "./lightning-config.js";
import { capAccepts } from "./accepts-cap.js";
import { lightningRefundToken } from "./lightning-refunds.js";

export const LNBTC_MAINNET = "lnbtc:000000000019d6689c085ae165831e93";
export const LNBTC_DOMAIN = "x402:exact:lnbtc:bolt11:";
export const LNBTC_SKEW_MS = 60_000;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const EMPTY_SHA256 = sha256(Buffer.alloc(0));

/** JSON Canonicalization (RFC 8785) for the binding objects: strings, arrays, objects, numbers. */
export function jcs(v) {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("JCS: number out of range"); return JSON.stringify(v); }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (typeof v === "object") {
    const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(",")}}`;
  }
  throw new Error("JCS: unsupported value");
}

/** The http:1 request hash: { domain, method, url, bodyHash, headers: [] }. */
export function httpRequestHash({ method, url, bodyHash = EMPTY_SHA256, headers = [] }) {
  return sha256(Buffer.from(jcs({ domain: `${LNBTC_DOMAIN}http:1`, method, url, bodyHash, headers }), "utf8"));
}

/** The public URL a request is bound under, or null when it cannot be bound. */
export function boundUrlOf(req, baseUrl) {
  try {
    const origin = new URL(baseUrl).origin;
    const target = String(req.originalUrl || req.url || "");
    if (!target.startsWith("/") || target.includes("#") || /[^\x21-\x7e]/.test(target)) return null;
    return `${origin}${target}`;
  } catch { return null; }
}
/** True when this request can be bound under http:1 here: a GET with no body. */
export function bindableRequest(req) {
  const method = Object.hasOwn(req, "__methodAliased") ? req.__methodAliased : req.method;
  if (method !== "GET") return false;
  const len = req.headers["content-length"];
  if (req.headers["transfer-encoding"] || (len !== undefined && String(len) !== "0")) return false;
  return true;
}
export function requestHashOf(req, baseUrl) {
  if (!bindableRequest(req)) return null;
  const url = boundUrlOf(req, baseUrl);
  return url ? httpRequestHash({ method: "GET", url }) : null;
}

/** The accepts entry for an offer. `refundToken` is for a refund claim only
 *  (src/lightning-refunds.js): it differs per invoice and settling never reads it. */
export function lnbtcAcceptFor(offer, requestHash) {
  return {
    scheme: "exact", network: LNBTC_MAINNET, amount: String(BigInt(offer.sats) * 1000n), asset: "BTC", payTo: offer.payee, maxTimeoutSeconds: offer.expirySeconds,
    extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront", requestHash, requestBindingProfile: "http:1", requestBindingParams: { headers: [] }, invoice: offer.invoice, refundToken: lightningRefundToken(offer.paymentHash) },
  };
}

const b64json = (s) => { try { return JSON.parse(Buffer.from(String(s), "base64").toString("utf8")); } catch { return null; } };
const toB64 = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");

/** The x402 payload of a request when it pays on lnbtc, else null. */
export function lnbtcPayloadOf(req) {
  const h = req.headers["payment-signature"] || req.headers["x-payment"];
  if (!h) return null;
  const p = b64json(h);
  return p && typeof p === "object" && String(p.accepted?.network || "").startsWith("lnbtc:") ? p : null;
}

/**
 * The scheme's settle checks, in its order, for a payload against the
 * requirements this server computes for the request. Pure. Returns
 * { ok: true, paymentHash } or { ok: false, reason } (the spec's strings).
 */
export function checkLnbtcPayment(payload, requirements, { now = Date.now() } = {}) {
  const a = payload?.accepted || {};
  const r = requirements;
  if (a.scheme !== "exact" || r.scheme !== "exact") return { ok: false, reason: "unsupported_scheme" };
  if (a.network !== r.network) return { ok: false, reason: "network_mismatch" };
  if (r.network !== LNBTC_MAINNET) return { ok: false, reason: "unsupported_network" };
  if (a.asset !== "BTC" || r.asset !== "BTC") return { ok: false, reason: "invalid_exact_lnbtc_asset" };
  const posInt = (v) => typeof v === "string" && /^[1-9][0-9]*$/.test(v);
  if (!posInt(a.amount) || !posInt(r.amount)) return { ok: false, reason: "invalid_exact_lnbtc_amount" };
  if (a.amount !== r.amount) return { ok: false, reason: "invalid_exact_lnbtc_amount_mismatch" };
  if (!/^0[23][0-9a-f]{64}$/.test(String(r.payTo))) return { ok: false, reason: "invalid_exact_lnbtc_pay_to_malformed" };
  if (a.payTo !== r.payTo) return { ok: false, reason: "invalid_exact_lnbtc_pay_to_mismatch" };
  if (!Number.isInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds <= 0) return { ok: false, reason: "invalid_exact_lnbtc_max_timeout" };
  if (a.maxTimeoutSeconds !== r.maxTimeoutSeconds) return { ok: false, reason: "invalid_exact_lnbtc_max_timeout_mismatch" };
  const ae = a.extra || {}, re = r.extra || {};
  if ((ae.assetTransferMethod ?? "bolt11") !== "bolt11" || (re.assetTransferMethod ?? "bolt11") !== "bolt11") return { ok: false, reason: "invalid_exact_lnbtc_asset_transfer_method" };
  if (ae.paymentFlow !== "upfront" || re.paymentFlow !== "upfront") return { ok: false, reason: "invalid_exact_lnbtc_payment_flow" };
  const hexHash = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  const params = (p) => p && typeof p === "object" && !Array.isArray(p) && Object.keys(p).length === 1 && Array.isArray(p.headers) && p.headers.every((h) => typeof h === "string" && /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(h) && h !== "payment-signature");
  if (!hexHash(ae.requestHash) || !hexHash(re.requestHash) || ae.requestBindingProfile !== "http:1" || re.requestBindingProfile !== "http:1" || !params(ae.requestBindingParams) || !params(re.requestBindingParams)) return { ok: false, reason: "invalid_exact_lnbtc_request_binding" };
  if (ae.requestHash !== re.requestHash || jcs(ae.requestBindingParams) !== jcs(re.requestBindingParams)) return { ok: false, reason: "invalid_exact_lnbtc_request_mismatch" };
  for (const k of Object.keys(re)) if (!["invoice", "requestHash", "requestBindingProfile", "requestBindingParams", "assetTransferMethod", "paymentFlow"].includes(k) && jcs(re[k]) !== jcs(ae[k] ?? null)) return { ok: false, reason: "invalid_exact_lnbtc_extra_mismatch" };
  if (typeof ae.invoice !== "string" || !ae.invoice || typeof re.invoice !== "string" || !re.invoice) return { ok: false, reason: "invalid_exact_lnbtc_invoice_missing" };
  const d = decodeBolt11(ae.invoice);
  if (!d || d.amountMsat === null) return { ok: false, reason: "invalid_exact_lnbtc_invoice_decode_failed" };
  if (d.descriptionHashCount !== 1 || d.descriptionCount !== 0) return { ok: false, reason: "invalid_exact_lnbtc_invoice_description" };
  if (d.descriptionHash !== re.requestHash) return { ok: false, reason: "invalid_exact_lnbtc_invoice_request_mismatch" };
  if (d.payee !== r.payTo) return { ok: false, reason: "invalid_exact_lnbtc_invoice_payee_mismatch" };
  if (d.prefix !== "bc") return { ok: false, reason: "invalid_exact_lnbtc_invoice_currency_mismatch" };
  if (String(d.amountMsat) !== r.amount) return { ok: false, reason: "invalid_exact_lnbtc_invoice_amount_mismatch" };
  if (d.expirySeconds !== r.maxTimeoutSeconds) return { ok: false, reason: "invalid_exact_lnbtc_invoice_expiry_mismatch" };
  if (d.timestamp * 1000 > now + LNBTC_SKEW_MS) return { ok: false, reason: "invalid_exact_lnbtc_invoice_created_in_future" };
  const pre = payload?.payload?.preimage;
  if (pre === undefined || pre === null) return { ok: false, reason: "invalid_exact_lnbtc_preimage_missing" };
  if (typeof pre !== "string" || !/^[0-9a-f]*$/.test(pre)) return { ok: false, reason: "invalid_exact_lnbtc_preimage_malformed" };
  if (pre.length !== 64) return { ok: false, reason: "invalid_exact_lnbtc_preimage_length" };
  if (sha256(Buffer.from(pre, "hex")) !== d.paymentHash) return { ok: false, reason: "invalid_exact_lnbtc_preimage_hash_mismatch" };
  if (now > (d.timestamp + d.expirySeconds) * 1000 + LNBTC_SKEW_MS) return { ok: false, reason: "invalid_exact_lnbtc_invoice_expired" };
  return { ok: true, paymentHash: d.paymentHash, preimage: pre, invoice: ae.invoice };
}

/** The lnbtc surface for the rail. */
export function createLnbtcSurface({ baseUrl }) {
  return {
    name: "lnbtc",
    enabled: () => x402LnbtcEnabled(),
    descriptionHashFor: (req) => requestHashOf(req, baseUrl),
    bind(req, offer) {
      const requestHash = requestHashOf(req, baseUrl);
      if (requestHash && offer.descriptionHash === requestHash) offer.__lnbtcAccept = lnbtcAcceptFor(offer, requestHash);
      return requestHash ? { requestHash } : {};
    },
    receiptHeaders(row) {
      return { "PAYMENT-RESPONSE": toB64({ success: true, transaction: row.paymentHash, network: LNBTC_MAINNET }) };
    },
  };
}

/**
 * The 402 offer: appends the lnbtc entry to the PaymentRequired the paywall
 * wrote (header and the body mirror alike), and names a refused lnbtc proof's
 * reason in its `error`. Mounted after the 402 body mirror, so its send
 * wrapper runs first and the mirror copies the changed header.
 */
export function lnbtcOfferMiddleware({ baseUrl }) {
  return function lnbtcOffer(req, res, next) {
    if (!x402LnbtcEnabled()) return next();
    const origSend = res.send;
    res.send = function lnbtcSend(chunk) {
      try {
        const offer = Object.hasOwn(req, "__lightningOffer") ? req.__lightningOffer : null;
        const err = Object.hasOwn(req, "__lnbtcError") ? req.__lnbtcError : null;
        const header = res.getHeader("PAYMENT-REQUIRED");
        if (res.statusCode === 402 && typeof header === "string" && (offer?.__lnbtcAccept || err)) {
          const pr = b64json(header);
          if (pr && Array.isArray(pr.accepts)) {
            const url = boundUrlOf(req, baseUrl);
            // The scheme holds the resource URL to the bound one; the paywall
            // names the path alone, so a query string is added to it here, and
            // only when the lnbtc entry is offered.
            const same = pr.resource?.url === url || (typeof pr.resource?.url === "string" && url && url.startsWith(`${pr.resource.url}?`));
            if (offer?.__lnbtcAccept && same) { pr.resource = { ...pr.resource, url }; pr.accepts = capAccepts([...pr.accepts, offer.__lnbtcAccept]); }
            if (err) pr.error = err;
            res.setHeader("PAYMENT-REQUIRED", toB64(pr));
          }
        }
      } catch { /* the 402 goes out as the paywall wrote it */ }
      return origSend.call(this, chunk);
    };
    return next();
  };
}

/** The inbound gate: an lnbtc payment is checked and its invoice spent before the paywall. */
export function createLnbtcGate({ rail, store, baseUrl }) {
  return async function lnbtcGate(req, res, next) {
    const payload = lnbtcPayloadOf(req);
    if (!payload) return next();
    const fallThrough = (reason) => {
      delete req.headers["payment-signature"]; delete req.headers["x-payment"];
      Object.defineProperty(req, "__lnbtcError", { value: reason, configurable: true });
      return next();
    };
    if (!x402LnbtcEnabled()) return fallThrough("unsupported_network");
    const requestHash = requestHashOf(req, baseUrl);
    if (!requestHash) return fallThrough("invalid_exact_lnbtc_request_binding");
    // The accepted invoice's payment hash names our record of it: the
    // requirements are what this server offered for that invoice, with the
    // request hash computed from the request that will run.
    const d = decodeBolt11(payload?.accepted?.extra?.invoice);
    let row = null;
    try { row = d ? await store.get(d.paymentHash) : null; } catch { res.setHeader("Retry-After", "5"); return res.status(503).json({ error: "The invoice store did not answer; nothing was spent. Retry in a few seconds." }); }
    // Only an invoice this server issued pays: one signed by the same hosted
    // key but minted by anyone else names no row here.
    const ours = row && row.invoice === payload.accepted.extra.invoice ? decodeBolt11(row.invoice) : null;
    if (!ours) return fallThrough("invalid_exact_lnbtc_invoice_request_mismatch");
    const requirements = { scheme: "exact", network: LNBTC_MAINNET, amount: String(BigInt(row?.sats || 0) * 1000n), asset: "BTC", payTo: ours?.payee || "", maxTimeoutSeconds: ours?.expirySeconds || 0, extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront", requestHash, requestBindingProfile: "http:1", requestBindingParams: { headers: [] }, invoice: row?.invoice || "" } };
    const c = checkLnbtcPayment(payload, requirements);
    if (!c.ok) return fallThrough(c.reason);
    // And issued for this request.
    if (row.requestHash !== requestHash) return fallThrough("invalid_exact_lnbtc_invoice_request_mismatch");
    let a;
    try { a = await rail.admit(req, res, { surface: "lnbtc", preimage: c.preimage, expectedHash: c.paymentHash }); }
    catch { res.setHeader("Retry-After", "5"); return res.status(503).json({ error: "The Lightning payment could not be checked right now; nothing was spent." }); }
    if (!a.ok) {
      const p = a.problem;
      if (p.status === 503) { res.setHeader("Retry-After", "5"); return res.status(503).json({ error: p.detail }); }
      if (p.details?.charged === true) return res.status(402).set("Cache-Control", "no-store").json({ x402Version: 2, error: "invalid_exact_lnbtc_invoice_expired", detail: p.detail, ...p.details });
      return fallThrough(p.details?.reason === "consumed" ? "duplicate_settlement" : "invalid_exact_lnbtc_request_mismatch");
    }
    return next();
  };
}
