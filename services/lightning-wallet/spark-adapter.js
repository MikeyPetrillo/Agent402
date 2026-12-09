// The hosted wallet SDK (@buildonspark/spark-sdk) behind the one interface
// the main server's Lightning rail speaks:
//
//   createInvoice({ amountSats, memo, descriptionHash, expirySeconds })
//       -> { id, invoice, paymentHash, amountSats, expiresAt, createdAt }
//   invoiceStatus(id) -> "paid" | "pending" | "expired" | "failed" | "unknown"
//   payInvoice({ invoice, maxFeeSats, idempotencyKey, amountSats })
//       -> { status: "paid" | "pending" | "failed", preimage?, feeSats?, id? }
//      (an outcome the SDK cannot establish is "pending", never "failed")
//   balanceSats() -> { available, incoming }
//
// This file lives in the wallet service only: the main server's image holds
// neither the SDK nor the seed. The SDK is loaded by loadSparkWallet, never at
// import, so the suite (and the paid canary) can use the adapter over a stub.
import { createHash } from "node:crypto";

export const NETWORKS = Object.freeze(["mainnet", "signet", "regtest"]);
const SPARK_NETWORK = { mainnet: "MAINNET", regtest: "REGTEST", signet: "SIGNET" };
const PAID_RECEIVE = new Set(["TRANSFER_COMPLETED", "LIGHTNING_PAYMENT_RECEIVED", "PAYMENT_PREIMAGE_RECOVERED", "TRANSFER_CREATED"]);
const FAILED_RECEIVE = new Set(["TRANSFER_FAILED", "TRANSFER_CREATION_FAILED", "PAYMENT_PREIMAGE_RECOVERING_FAILED", "REFUND_SIGNING_FAILED", "REFUND_SIGNING_COMMITMENTS_QUERYING_FAILED"]);

/** Reduce an error to words that can never carry a seed, key or preimage. */
export function walletErrorClass(e) {
  return String(e?.name || "Error").replace(/[^A-Za-z]/g, "").slice(0, 40) || "Error";
}

/** The SDK's "send outcome unknown" error (0.16.0 for Spark sends, 0.17.0
 *  for Lightning sends too), read by its class name so the adapter needs no
 *  SDK import. */
export function isSendOutcomeUnknown(e) {
  return e?.name === "SparkSendOutcomeUnknownError";
}

/** A stable UUID (version 4 layout) for an idempotency key. */
export function uuidOf(key) {
  const h = createHash("sha256").update(`ln-transfer:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Wrap an initialized SDK wallet in the interface. */
export function adaptSparkWallet(sdk, { network }) {
  const msOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
  return {
    kind: "spark",
    network,
    async createInvoice({ amountSats, memo, descriptionHash, expirySeconds = 600 } = {}) {
      const r = await sdk.createLightningInvoice({ amountSats, expirySeconds, ...(descriptionHash ? { descriptionHash } : { memo: typeof memo === "string" ? memo.slice(0, 120) : undefined }) });
      const inv = r?.invoice || {};
      return { id: String(r?.id || ""), invoice: String(inv.encodedInvoice || ""), paymentHash: String(inv.paymentHash || "").toLowerCase(), amountSats, createdAt: msOf(inv.createdAt), expiresAt: msOf(inv.expiresAt) };
    },
    async invoiceStatus(id) {
      const r = await sdk.getLightningReceiveRequest(String(id));
      if (!r) return "unknown";
      if (PAID_RECEIVE.has(r.status)) return "paid";
      if (FAILED_RECEIVE.has(r.status)) return "failed";
      const exp = msOf(r.invoice?.expiresAt);
      return exp && Date.now() > exp ? "expired" : "pending";
    },
    async payInvoice({ invoice, maxFeeSats = 0, idempotencyKey, amountSats } = {}) {
      // A retry under one key is one transfer (the SDK takes a UUID).
      const transferId = idempotencyKey ? uuidOf(idempotencyKey) : null;
      let r;
      try {
        r = await sdk.payLightningInvoice({ invoice, maxFeeSats, ...(amountSats ? { amountSatsToSend: amountSats } : {}), ...(transferId ? { transferId } : {}) });
      } catch (e) {
        // The SDK could not learn what became of the payment (the provider's
        // answer was lost after the swap): the invoice may have been paid. It
        // is pending, never failed, so no caller treats it as nothing sent.
        if (isSendOutcomeUnknown(e)) return { status: "pending", id: String(e.transferId || transferId || "") };
        throw e;
      }
      const status = String(r?.status || "");
      const preimage = typeof r?.paymentPreimage === "string" && /^[0-9a-f]{64}$/i.test(r.paymentPreimage) ? r.paymentPreimage.toLowerCase() : null;
      if (/SUCCEEDED|COMPLETED|PREIMAGE_PROVIDED/.test(status) || preimage) return { status: "paid", preimage, feeSats: Number(r?.fee?.originalValue) || null, id: String(r?.id || "") };
      if (/FAILED|CANCEL/.test(status)) return { status: "failed", id: String(r?.id || "") };
      return { status: "pending", id: String(r?.id || "") };
    },
    async balanceSats() {
      const b = await sdk.getBalance();
      const s = b?.satsBalance || {};
      return { available: Number(s.available ?? b?.balance ?? 0), incoming: Number(s.incoming ?? 0) };
    },
  };
}

/**
 * Load the SDK and open the wallet from a seed. { wallet } or { wallet: null,
 * state } where state is sdk-missing or init-failed. The seed is never logged.
 */
export async function loadSparkWallet({ seed, network, importSdk = () => import(["@buildonspark", "spark-sdk"].join("/")), log = console.warn }) {
  let mod;
  try { mod = await importSdk(); } catch { log("[lightning-wallet] the wallet SDK package is not installed"); return { wallet: null, state: "sdk-missing" }; }
  try {
    const { wallet } = await mod.SparkWallet.initialize({ mnemonicOrSeed: seed, options: { network: SPARK_NETWORK[network] } });
    return { wallet: adaptSparkWallet(wallet, { network }), state: "ok" };
  } catch (e) {
    log(`[lightning-wallet] the wallet did not initialize (${walletErrorClass(e)})`);
    return { wallet: null, state: "init-failed" };
  }
}
