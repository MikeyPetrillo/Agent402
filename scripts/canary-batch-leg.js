// The paid canary's payment-channel leg on Base (the x402 `batch-settlement`
// accept, src/batch-settlement.js): one call paid through a channel by the
// same burner key as the Base leg, when and only when production's own 402
// offers that accept.
//
// The leg, in order:
//   1. The route's live 402. No batch-settlement accept on Base: skipped, and
//      the caller reads the server's cap report (a cut the server does not
//      report is a failure there, never a silent absence).
//   2. The treasury for Base from /.well-known/x402. The accept must pay it;
//      an accept naming another payee is never signed (page).
//   3. The deposit the leg would sign must be at most BATCH_LEG_MAX_USD (page
//      above it: money asked for that the leg never pays).
//   4. One payment from a channel of its own (a fresh salt each run): the
//      deposit is the smallest the scheme allows, the larger of the call's
//      own amount (the client's minimumDepositAmount) and the minimum the
//      server announces in extra.minDeposit, which the server's scheme
//      enforces (a deposit under it is refused). The @x402/evm server
//      announces ten times the call's amount when no floor is configured;
//      the unused remainder is returned by the server's idle refund. Signed
//      by the installed @x402/evm batch-settlement client as any buyer signs
//      it, under the canary's capped-signing guard.
//   5. The answer must be 200 with a settle receipt that names Base and reads
//      success.
//
// Once the accept is offered, a payment that does not go through fails the
// leg (page), apart from a 402 whose reason is the burner's own funding, which
// WARNs like every other leg's (canary-refusal-classify.js). An error before
// anything is sent WARNs.
//
// Pure apart from the deps passed in, so scripts/test-canary-batch-leg.js
// drives it against a stub server with a throwaway key.
import { randomBytes } from "node:crypto";
import { legRefusalVerdict } from "./canary-refusal-classify.js";
import { treasuryFor } from "./canary-cashcat-leg.js";
import { assertOwnPaidTarget } from "./lib/buyer-guard.js";

export const BATCH_LEG_PATH = "/api/hash";
export const BATCH_CAIP2 = "eip155:8453";
export const BATCH_SCHEME = "batch-settlement";
// The most one run deposits into the channel: one call on a cheap pure-code
// route, at the server's announced minimum deposit (ten times the call's
// amount by default), with room for a route price change.
export const BATCH_LEG_MAX_USD = 0.02;
// USDC's decimals on Base.
const DECIMALS = 6;

const lc = (s) => String(s || "").toLowerCase();

/** The batch-settlement accept on Base in a decoded 402, or null. Pure. */
export function batchAcceptOf(paymentRequired) {
  return (paymentRequired?.accepts || []).find((a) => a?.scheme === BATCH_SCHEME && a?.network === BATCH_CAIP2) || null;
}

const wholeUnits = (v) => (/^\d+$/.test(String(v ?? "")) ? BigInt(v) : null);

/** The smallest deposit the scheme allows for one call on `accept`: the
 *  call's amount (at least `needed`), raised to the server's announced
 *  extra.minDeposit when that is a whole number at or above the amount (the
 *  client reads it the same way). Pure. */
export function minimumDeposit(accept, needed = null) {
  const amount = wholeUnits(accept?.amount) ?? 0n;
  let floor = wholeUnits(needed) ?? amount;
  if (floor < amount) floor = amount;
  const announced = wholeUnits(accept?.extra?.minDeposit);
  return announced !== null && announced > 0n && announced >= amount && announced > floor ? announced : floor;
}

/** The deposit strategy the leg registers: the smallest deposit the scheme
 *  allows for this call. Pure. */
export const smallestDeposit = (ctx) => minimumDeposit(ctx.paymentRequirements, ctx.minimumDepositAmount).toString();

function settleReceiptOf(headers) {
  const raw = headers.get("payment-response") || headers.get("x-payment-response");
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, "base64").toString("utf8")); } catch { return null; }
}

/**
 * Run the leg. deps: { target, synthFetch, makeClient(acceptOnlyBatch) ->
 * x402Client with the batch scheme registered, HTTPClient (x402HTTPClient) }.
 * Returns { kind: "ok"|"skip"|"warn"|"page", detail, route, tx? }.
 */
export async function runBatchLeg({ target, synthFetch, makeClient, HTTPClient, route = BATCH_LEG_PATH, env = process.env }) {
  // Signs only for our own service (or the explicit override), checked here as
  // well as by the caller, so no other caller can point this leg elsewhere.
  assertOwnPaidTarget(target, "canary-batch-leg", { throwOnRefuse: true, env });
  const reqInit = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "batch-canary" }) };
  const bare = await synthFetch(`${target}${route}`, reqInit);
  if (bare.status !== 402) return { kind: "page", detail: `expected a 402 challenge from ${route}, got HTTP ${bare.status}; the leg proved nothing`, route };
  const client = makeClient();
  const http = new HTTPClient(client);
  let paymentRequired;
  try {
    const body = await bare.json().catch(() => undefined);
    paymentRequired = http.getPaymentRequiredResponse((n) => bare.headers.get(n), body);
  } catch (e) {
    return { kind: "page", detail: `could not parse the 402 challenge: ${String(e?.message || e).slice(0, 120)}`, route };
  }
  const accept = batchAcceptOf(paymentRequired);
  if (!accept) return { kind: "skip", detail: `batch-settlement not offered on ${route}`, route };

  let manifest = null;
  try { manifest = await (await synthFetch(`${target}/.well-known/x402`, { redirect: "manual", signal: AbortSignal.timeout(20_000) })).json(); } catch { manifest = null; }
  const treasury = treasuryFor(manifest, { network: BATCH_CAIP2, resourceUrl: paymentRequired?.resource?.url || null });
  if (!treasury) return { kind: "warn", detail: `the treasury for ${BATCH_CAIP2} could not be read from /.well-known/x402; nothing signed`, route };
  if (lc(accept.payTo) !== lc(treasury)) return { kind: "page", detail: `the batch-settlement accept pays ${accept.payTo}, not the treasury /.well-known/x402 publishes for ${BATCH_CAIP2} (${treasury}); nothing signed`, route };
  const atomic = /^\d+$/.test(String(accept.amount ?? "")) ? BigInt(accept.amount) : null;
  if (atomic === null || atomic <= 0n) return { kind: "page", detail: `the batch-settlement accept's amount ${JSON.stringify(accept.amount)} is not a positive whole number of base units; nothing signed`, route };
  const capAtomic = BigInt(Math.round(BATCH_LEG_MAX_USD * 10 ** DECIMALS));
  const want = minimumDeposit(accept);
  if (want > capAtomic) return { kind: "page", detail: `the batch-settlement accept asks a ${want} base unit deposit for a ${atomic} unit call, over the leg's cap (${capAtomic}); nothing signed`, route };

  let payload;
  try {
    payload = await client.createPaymentPayload({ ...paymentRequired, accepts: [accept] });
  } catch (e) {
    return { kind: "warn", detail: `could not sign the channel payment: ${String(e?.message || e).slice(0, 160)}`, route };
  }
  const deposit = payload?.payload?.deposit?.amount;
  if (payload?.payload?.type !== "deposit" || String(deposit) !== String(want)) {
    return { kind: "page", detail: `the signed channel payment is not a deposit of exactly the smallest the scheme allows, ${want} base units (${payload?.payload?.type} ${deposit}); not sent`, route };
  }
  const paid = await synthFetch(`${target}${route}`, {
    ...reqInit,
    headers: { ...reqInit.headers, ...http.encodePaymentSignatureHeader(payload) },
  });
  const receipt = settleReceiptOf(paid.headers);
  if (paid.status === 200) {
    if (receipt?.success === false) return { kind: "page", detail: `HTTP 200 with a failed settle receipt (${String(receipt?.errorReason || "no reason").slice(0, 80)})`, route };
    if (receipt?.network && receipt.network !== BATCH_CAIP2) return { kind: "page", detail: `HTTP 200 settled on ${receipt.network}, not ${BATCH_CAIP2}`, route };
    return { kind: "ok", detail: `paid ${atomic} base units of USDC through a payment channel on Base (deposit ${deposit})`, route, tx: receipt?.transaction || null };
  }
  if (paid.status === 402) {
    const reason = receipt?.errorReason || null;
    const verdict = legRefusalVerdict(reason);
    if (verdict === "warn") return { kind: "warn", detail: `did not settle: ${String(reason).slice(0, 120)} (the burner's funding on Base)`, route };
    return { kind: "page", detail: `did not settle (HTTP 402${reason ? `, reason ${String(reason).slice(0, 120)}` : ""}) with the batch-settlement accept offered`, route };
  }
  return { kind: "page", detail: `HTTP ${paid.status} with the batch-settlement accept offered`, route };
}

/** A fresh channel salt (bytes32 hex) for one run. */
export const freshChannelSalt = () => `0x${randomBytes(32).toString("hex")}`;
