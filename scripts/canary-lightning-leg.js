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
import { Challenge, Credential, Receipt } from "mppx";
import { createHash } from "node:crypto";
import { decodeBolt11 } from "../src/bolt11.js";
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

/**
 * Run the leg. `walletOf()` gives the canary's payer wallet (the adapter in
 * services/lightning-wallet/spark-adapter.js over the canary's own seed) or null; `rateUsd()` the
 * canary's own BTC/USD reading or null. Returns { kind: skip|ok|warn|page, detail }.
 */
export async function runLightningLeg({ target, fetchImpl = fetch, walletOf, rateUsd, path = LIGHTNING_LEG_PATH, maxUsd = LIGHTNING_LEG_MAX_USD } = {}) {
  const r402 = await fetchImpl(`${target}${path}`);
  if (r402.status !== 402) return { kind: "warn", detail: `the unpaid call answered ${r402.status}, not 402` };
  const ch = lightningChallengeOf(r402.headers.get("www-authenticate"));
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
