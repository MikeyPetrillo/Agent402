// The paid canary's Lightning leg: one call paid over the MPP `lightning`
// method by a canary wallet of its own (LIGHTNING_CANARY_MNEMONIC, an Actions
// secret the owner funds; never printed, blanked in every install step), when
// and only when production's 402 carries a lightning challenge.
//
// The leg, in order:
//   1. The route's live 402 (LEG_PATH, a priced own tool at or above the
//      Lightning floor). No lightning challenge: skipped, nothing recorded
//      (the rail is off, its rate is stale or its mint budget is spent).
//   2. The challenge's amount, in whole sats, times the canary's own reading
//      of the rate must be at most LIGHTNING_LEG_MAX_USD; the invoice must
//      decode, be for exactly that amount on the named network, and carry the
//      challenge's payment hash. Anything else pages: money asked for wrongly.
//   3. The canary wallet pays the invoice (routing fees capped at
//      LIGHTNING_LEG_MAX_FEE_SATS) and must return the preimage of that hash.
//   4. The credential is sent; the answer must be 200 with a Payment-Receipt
//      naming the payment hash. A 402 or 5xx after a paid invoice pages: the
//      payment was final, so a refused proof is a charged failure.
// The canary's wallet is its own; it never holds the receive wallet's seed.
//
// Two more legs pay the same route over the other Lightning wires, with the
// same wallet, in the same child process, one after the other:
//   x402 `lnbtc` (runLnbtcLeg): the 402's PAYMENT-REQUIRED carries an exact
//     accept on an lnbtc network; its invoice must be for exactly the accept's
//     amount, signed by its payTo, and carry its request hash as the
//     description hash. The PAYMENT-SIGNATURE names that accept and the
//     preimage; the 200 must carry a PAYMENT-RESPONSE naming the payment hash.
//   L402 (runL402Leg): the WWW-Authenticate L402 challenge's macaroon must
//     name the invoice's payment hash; Authorization: L402 <macaroon>:<preimage>
//     must be answered 200.
// Each is skipped when production's 402 does not offer it, held to the same
// cap, and pages on the same faults. Every call carries the heartbeat marker,
// so each sale is booked as our own.
import { Challenge, Credential, Receipt } from "mppx";
import { createHash } from "node:crypto";
import { decodeBolt11 } from "../src/bolt11.js";
import { decodeMacaroon } from "../src/l402.js";
import { LIGHTNING_LEG_PATH } from "./canary-lightning-result.js";

// The leg runs in a workflow job of its own on its own runner
// (scripts/canary-lightning-child.js, .github/workflows/paid-canary.yml job
// lightning-leg), never beside the paid canary: the buy job holds every other
// canary key, and the wallet SDK this leg loads is outside code. The buy job
// reads the leg's result line, handed over as a job output
// (scripts/canary-lightning-result.js).
export { LIGHTNING_LEG_PATH };
export const LIGHTNING_LEG_MAX_USD = 0.05;
export const LIGHTNING_LEG_MAX_FEE_SATS = 20;

/** The lightning challenge in a WWW-Authenticate value, or null. */
export function lightningChallengeOf(www) {
  for (const p of String(www || "").split(/,\s*(?=Payment\s)/)) {
    try { const c = Challenge.deserialize(p.trim()); if (c.method === "lightning") return c; } catch { /* another scheme */ }
  }
  return null;
}

/** The waits before each read of the unpaid 402 (ms): a 402 can go out with
 *  no Lightning offer when the invoice mint is slow or the per-address mint
 *  window is full, so one bare read read as a skip for 42 hours on
 *  2026-12-10/11 while every switch was on. Spread over a minute so a full
 *  per-address window has passed by the last read. */
export const LIGHTNING_LEG_READ_WAITS_MS = Object.freeze([0, 15_000, 20_000, 25_000]);
// LIGHTNING_LEG_READ_WAITS (a comma list of ms) replaces them: the offline
// suites set "0" so a skip case reads once.
const readWaits = () => {
  const raw = String(process.env.LIGHTNING_LEG_READ_WAITS || "").trim();
  if (!raw) return LIGHTNING_LEG_READ_WAITS_MS;
  const w = raw.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x >= 0 && x <= 120_000);
  return w.length ? w : LIGHTNING_LEG_READ_WAITS_MS;
};
/** Read the route's unpaid 402 until `pick` finds the offer on it, or the
 *  waits run out. Returns { r402, found }: the last answer and what `pick`
 *  found on it (null when no read carried it). A non-402 answer ends at once. */
export async function read402Offering(fetchImpl, url, pick, { waits = readWaits(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let r402 = null, found = null;
  for (const ms of waits) {
    if (ms > 0) await sleep(ms);
    r402 = await fetchImpl(url);
    await r402.clone().text().catch(() => "");
    if (r402.status !== 402) return { r402, found: null };
    found = pick(r402);
    if (found) return { r402, found };
  }
  return { r402, found };
}

/**
 * Run the leg. `walletOf()` gives the canary's payer wallet (the adapter in
 * services/lightning-wallet/spark-adapter.js over the canary's own seed) or null; `rateUsd()` the
 * canary's own BTC/USD reading or null. Returns { kind: skip|ok|warn|page, detail }.
 */
export async function runLightningLeg({ target, fetchImpl = fetch, walletOf, rateUsd, path = LIGHTNING_LEG_PATH, maxUsd = LIGHTNING_LEG_MAX_USD, readOpts } = {}) {
  const { r402, found: ch } = await read402Offering(fetchImpl, `${target}${path}`, (r) => lightningChallengeOf(r.headers.get("www-authenticate")), readOpts);
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  if (!ch) return { kind: "skip", detail: "no lightning challenge on the 402 (off, rate stale or mint budget spent)" };
  const wallet = await walletOf?.();
  if (!wallet) return { kind: "skip", detail: "no canary Lightning wallet configured" };
  const sats = Number(ch.request?.amount);
  const md = ch.request?.methodDetails || {};
  const d = decodeBolt11(md.invoice);
  if (!Number.isSafeInteger(sats) || sats <= 0 || !d || d.amountMsat !== BigInt(sats) * 1000n || d.paymentHash !== md.paymentHash || ch.request?.currency !== "sat") return { kind: "page", detail: "the lightning challenge's invoice does not match its amount or payment hash" };
  const rate = await rateUsd?.();
  if (!(rate > 0)) return { kind: "skip", detail: "no BTC/USD reading for the cap check" };
  if ((sats / 1e8) * rate > maxUsd) return { kind: "page", detail: "the lightning challenge asks more than the leg's cap" };
  let paid;
  try { paid = await wallet.payInvoice({ invoice: md.invoice, maxFeeSats: LIGHTNING_LEG_MAX_FEE_SATS, idempotencyKey: `canary:${md.paymentHash}` }); }
  catch { return { kind: "warn", detail: "the canary wallet could not pay (funding or routing); nothing was delivered" }; }
  if (paid?.status !== "paid" || !paid.preimage) return { kind: "warn", detail: `the canary wallet's send is ${paid?.status || "unknown"}` };
  if (createHash("sha256").update(Buffer.from(paid.preimage, "hex")).digest("hex") !== md.paymentHash) return { kind: "page", detail: "the paid invoice's preimage does not hash to its payment hash" };
  const cred = Credential.serialize(Credential.from({ challenge: ch, payload: { preimage: paid.preimage } }));
  const res = await fetchImpl(`${target}${path}`, { headers: { Authorization: cred } });
  await res.text().catch(() => "");
  if (res.status !== 200) return { kind: "page", detail: `a paid lightning proof was answered ${res.status} (charged: the server books it owed)` };
  let ref = null;
  try { ref = Receipt.deserialize(String(res.headers.get("payment-receipt"))).reference; } catch { ref = null; }
  if (ref !== md.paymentHash) return { kind: "page", detail: "the 200 carries no receipt naming the payment hash" };
  return { kind: "ok", detail: `paid ${sats} sats, served, receipt names the payment hash`, paymentHash: md.paymentHash };
}

const sha256Hex = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const b64json = (v) => { try { return JSON.parse(Buffer.from(String(v), "base64").toString("utf8")); } catch { return null; } };

/** The x402 lnbtc accept in a PAYMENT-REQUIRED header value, with the
 *  PaymentRequired it came from, or null. */
export function lnbtcAcceptOf(header) {
  const pr = header ? b64json(header) : null;
  const accept = Array.isArray(pr?.accepts) ? pr.accepts.find((a) => a?.scheme === "exact" && String(a?.network || "").startsWith("lnbtc:")) : null;
  return accept ? { pr, accept } : null;
}

/** The L402 challenge in a WWW-Authenticate value ({ macaroon, invoice }), or null. */
export function l402ChallengeOf(www) {
  const m = /(?:^|,\s*)(?:L402|LSAT)\s+macaroon="([A-Za-z0-9+/=_-]{8,4096})",\s*invoice="([a-z0-9]{20,4096})"/i.exec(String(www || ""));
  return m ? { macaroon: m[1], invoice: m[2] } : null;
}

/** The payment hash a version 2 L402 macaroon's identifier names, or null
 *  (the server's own decoder, src/l402.js; no key is needed to read it). */
export function macaroonPaymentHash(b64) {
  const m = decodeMacaroon(b64);
  const id = m?.identifier;
  return id && id.length === 66 && id[0] === 0 && id[1] === 0 ? Buffer.from(id.subarray(2, 34)).toString("hex") : null;
}

/** Pay `invoice` (already checked) with the canary wallet: { preimage } or a leg result. */
async function payChecked(wallet, invoice, paymentHash) {
  let paid;
  try { paid = await wallet.payInvoice({ invoice, maxFeeSats: LIGHTNING_LEG_MAX_FEE_SATS, idempotencyKey: `canary:${paymentHash}` }); }
  catch { return { result: { kind: "warn", detail: "the canary wallet could not pay (funding or routing); nothing was delivered" } }; }
  if (paid?.status !== "paid" || !paid.preimage) return { result: { kind: "warn", detail: `the canary wallet's send is ${paid?.status || "unknown"}` } };
  if (!/^[0-9a-f]{64}$/i.test(paid.preimage) || sha256Hex(paid.preimage) !== paymentHash) return { result: { kind: "page", detail: "the paid invoice's preimage does not hash to its payment hash" } };
  return { preimage: paid.preimage.toLowerCase() };
}

/** The cap check shared by the legs: null when within it, else a leg result. */
async function overCap(sats, rateUsd, maxUsd) {
  const rate = await rateUsd?.();
  if (!(rate > 0)) return { kind: "skip", detail: "no BTC/USD reading for the cap check" };
  if ((sats / 1e8) * rate > maxUsd) return { kind: "page", detail: "the challenge asks more than the leg's cap" };
  return null;
}

/**
 * The x402 lnbtc leg. Same arguments and result shape as runLightningLeg.
 */
export async function runLnbtcLeg({ target, fetchImpl = fetch, walletOf, rateUsd, path = LIGHTNING_LEG_PATH, maxUsd = LIGHTNING_LEG_MAX_USD, readOpts } = {}) {
  const { r402, found } = await read402Offering(fetchImpl, `${target}${path}`, (r) => lnbtcAcceptOf(r.headers.get("payment-required")), readOpts);
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  if (!found) return { kind: "skip", detail: "no x402 lnbtc accept on the 402 (off, rate stale, mint budget spent or the request is not bindable)" };
  const wallet = await walletOf?.();
  if (!wallet) return { kind: "skip", detail: "no canary Lightning wallet configured" };
  const { pr, accept } = found;
  const x = accept.extra || {};
  const d = decodeBolt11(x.invoice);
  const msat = /^[1-9][0-9]*$/.test(String(accept.amount)) ? BigInt(accept.amount) : null;
  if (!d || msat === null || msat % 1000n !== 0n || d.amountMsat !== msat || d.payee !== accept.payTo || d.descriptionHashCount !== 1 || d.descriptionHash !== x.requestHash || !/^[0-9a-f]{64}$/.test(String(x.requestHash || "")) || accept.asset !== "BTC") {
    return { kind: "page", detail: "the lnbtc accept's invoice does not match its amount, payee or request hash" };
  }
  const sats = Number(msat / 1000n);
  const cap = await overCap(sats, rateUsd, maxUsd);
  if (cap) return cap;
  const p = await payChecked(wallet, x.invoice, d.paymentHash);
  if (p.result) return p.result;
  const sig = Buffer.from(JSON.stringify({ x402Version: pr.x402Version ?? 2, resource: pr.resource, accepted: accept, payload: { preimage: p.preimage } }), "utf8").toString("base64");
  const res = await fetchImpl(`${target}${path}`, { headers: { "PAYMENT-SIGNATURE": sig } });
  await res.text().catch(() => "");
  if (res.status !== 200) return { kind: "page", detail: `a paid lnbtc proof was answered ${res.status} (charged: the server books it owed)` };
  const pay = b64json(res.headers.get("payment-response"));
  if (pay?.success !== true || pay?.transaction !== d.paymentHash || pay?.network !== accept.network) return { kind: "page", detail: "the 200 carries no PAYMENT-RESPONSE naming the payment hash" };
  return { kind: "ok", detail: `paid ${sats} sats over x402 lnbtc, served, PAYMENT-RESPONSE names the payment hash`, paymentHash: d.paymentHash };
}

/**
 * The L402 leg. Same arguments and result shape as runLightningLeg.
 */
export async function runL402Leg({ target, fetchImpl = fetch, walletOf, rateUsd, path = LIGHTNING_LEG_PATH, maxUsd = LIGHTNING_LEG_MAX_USD, readOpts } = {}) {
  const { r402, found: ch } = await read402Offering(fetchImpl, `${target}${path}`, (r) => l402ChallengeOf(r.headers.get("www-authenticate")), readOpts);
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  if (!ch) return { kind: "skip", detail: "no L402 challenge on the 402 (off, rate stale or mint budget spent)" };
  const wallet = await walletOf?.();
  if (!wallet) return { kind: "skip", detail: "no canary Lightning wallet configured" };
  const d = decodeBolt11(ch.invoice);
  if (!d || d.amountMsat === null || d.amountMsat <= 0n || d.amountMsat % 1000n !== 0n || macaroonPaymentHash(ch.macaroon) !== d.paymentHash) return { kind: "page", detail: "the L402 challenge's macaroon does not name its invoice's payment hash, or the invoice has no whole-sat amount" };
  const sats = Number(d.amountMsat / 1000n);
  const cap = await overCap(sats, rateUsd, maxUsd);
  if (cap) return cap;
  const p = await payChecked(wallet, ch.invoice, d.paymentHash);
  if (p.result) return p.result;
  const res = await fetchImpl(`${target}${path}`, { headers: { Authorization: `L402 ${ch.macaroon}:${p.preimage}` } });
  await res.text().catch(() => "");
  if (res.status !== 200) return { kind: "page", detail: `a paid L402 proof was answered ${res.status} (charged: the server books it owed)` };
  return { kind: "ok", detail: `paid ${sats} sats over L402, served`, paymentHash: d.paymentHash };
}

/** The canary's payer wallet from LIGHTNING_CANARY_MNEMONIC (its own seed),
 *  through the wallet service's own adapter (services/lightning-wallet; the
 *  SDK resolves from that package's install); null when unset or when the SDK
 *  package is not installed. The seed is never printed. */
export async function canaryLightningWallet(env = process.env) {
  const seed = String(env.LIGHTNING_CANARY_MNEMONIC || "").trim();
  if (!seed) return null;
  const network = ["mainnet", "signet", "regtest"].includes(String(env.LIGHTNING_CANARY_NETWORK || "mainnet")) ? String(env.LIGHTNING_CANARY_NETWORK || "mainnet") : "mainnet";
  const { loadSparkWallet } = await import("../services/lightning-wallet/spark-adapter.js");
  const { wallet } = await loadSparkWallet({ seed, network, log: (l) => console.warn(l.replace("[lightning-wallet]", "lightning canary:")) });
  return wallet;
}
/** The canary's own BTC/USD reading (the server's sources, read here). */
export async function canaryRateUsd() {
  const { createBtcUsdRate } = await import("../src/btc-usd-rate.js");
  const r = createBtcUsdRate({ log: () => {} });
  return (await r.refresh())?.usd ?? null;
}
