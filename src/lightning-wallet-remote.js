// The Lightning wallet as a separate service (services/lightning-wallet),
// reached over Railway private networking. The main server holds neither the
// wallet SDK nor the seed: only the service's address (LIGHTNING_WALLET_URL)
// and the shared signing secret (LIGHTNING_WALLET_SECRET).
//
// Each request is signed over its method, path, timestamp, a fresh nonce and
// its body; each answer must carry the service's signature bound to that
// nonce, or it is not read (the shape is services/lightning-wallet/auth.js;
// that service's suite drives it with this client).
//
// Two views of one connection:
//   receive  createInvoice, invoiceStatus, balanceSats: what the rail uses.
//   send     payInvoice only: handed to the operator's refund send route
//            (src/lightning-refunds.js) and nothing else.
// Reachability: any transport failure, timeout, unsigned answer or 5xx marks
// the wallet down; a signed status probe (at most every probeEveryMs, and on
// the server's loop) brings it back. While down the rail is handed no wallet,
// so only the Lightning option leaves the 402 and no 402 waits on the wallet.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { signingHalted } from "./signing-halt.js";

const sha256Hex = (b) => createHash("sha256").update(b ?? "").digest("hex");
export function requestSignature(secret, { method, path, timestamp, nonce, body }) {
  return createHmac("sha256", secret).update(`agent402-ln-req\n${String(method).toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`).digest("hex");
}
export function answerSignature(secret, { status, nonce, body }) {
  return createHmac("sha256", secret).update(`agent402-ln-res\n${status}\n${nonce}\n${sha256Hex(body)}`).digest("hex");
}
const named = (name) => Object.assign(new Error(name), { name });

export const REMOTE_TIMEOUTS = Object.freeze({ invoice: 4_000, status: 4_000, balance: 4_000, probe: 3_000, pay: 60_000 });

export function createRemoteLightningWallet({ url, secret, network, fetchImpl = (...a) => fetch(...a), timeouts = REMOTE_TIMEOUTS, now = () => Date.now(), probeEveryMs = 15_000 } = {}) {
  const base = String(url || "").replace(/\/+$/, "");
  let state = "starting"; // starting | ok | unavailable
  let lastProbeAt = 0;
  let probing = null;
  const counts = { calls: 0, failures: 0, unsigned: 0, probes: 0 };

  async function call(method, path, payload, timeoutMs) {
    counts.calls++;
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const timestamp = String(now());
    const nonce = randomBytes(18).toString("base64url");
    const headers = { "X-Wallet-Timestamp": timestamp, "X-Wallet-Nonce": nonce, "X-Wallet-Signature": requestSignature(secret, { method, path, timestamp, nonce, body }) };
    if (body) headers["Content-Type"] = "application/json";
    let r, text;
    try {
      r = await fetchImpl(`${base}${path}`, { method, headers, body: body || undefined, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
      text = await r.text();
    } catch (e) {
      counts.failures++; state = "unavailable";
      throw named(e?.name === "TimeoutError" || e?.name === "AbortError" ? "WalletTimeout" : "WalletUnreachable");
    }
    const sig = String(r.headers.get("x-wallet-signature") || "").toLowerCase();
    const want = answerSignature(secret, { status: r.status, nonce, body: text });
    if (!/^[0-9a-f]{64}$/.test(sig) || !secretEqual(Buffer.from(sig, "hex"), Buffer.from(want, "hex"))) {
      counts.unsigned++; state = "unavailable";
      throw named("WalletUnsignedAnswer");
    }
    let json = null;
    try { json = JSON.parse(text); } catch { throw named("WalletBadAnswer"); }
    if (r.status >= 500) { counts.failures++; state = "unavailable"; throw named(json?.error === "wallet_unavailable" ? "WalletUnavailable" : "WalletError"); }
    if (r.status >= 400) throw named("WalletRefused");
    state = "ok";
    return json;
  }

  async function probe() {
    if (probing) return probing;
    lastProbeAt = now();
    counts.probes++;
    probing = (async () => {
      try {
        const s = await call("GET", "/v1/status", undefined, timeouts.probe);
        state = s?.wallet === "ok" && (!network || s?.network === network) ? "ok" : "unavailable";
      } catch { state = "unavailable"; }
      return state;
    })().finally(() => { probing = null; });
    return probing;
  }

  const receive = Object.freeze({
    kind: "remote",
    network,
    async createInvoice({ amountSats, memo, descriptionHash, expirySeconds = 600 } = {}) {
      const r = await call("POST", "/v1/invoices", { amountSats, ...(typeof memo === "string" ? { memo: memo.slice(0, 120) } : {}), ...(descriptionHash ? { descriptionHash } : {}), expirySeconds }, timeouts.invoice);
      return { id: String(r?.id || ""), invoice: String(r?.invoice || ""), paymentHash: String(r?.paymentHash || "").toLowerCase(), amountSats, createdAt: Number(r?.createdAt) || null, expiresAt: Number(r?.expiresAt) || null };
    },
    async invoiceStatus(id) {
      const r = await call("GET", `/v1/invoices/${encodeURIComponent(String(id))}`, undefined, timeouts.status);
      return ["paid", "pending", "expired", "failed", "unknown"].includes(r?.status) ? r.status : "unknown";
    },
    async balanceSats() {
      const r = await call("GET", "/v1/balance", undefined, timeouts.balance);
      return { available: Number(r?.available) || 0, incoming: Number(r?.incoming) || 0 };
    },
  });
  const send = Object.freeze({
    kind: "remote",
    network,
    async payInvoice({ invoice, maxFeeSats = 0, idempotencyKey, amountSats } = {}) {
      // The emergency stop: the wallet service is not asked, so nothing was sent.
      if (signingHalted()) return { status: "failed", reason: "signing halted" };
      const r = await call("POST", "/v1/payments", { invoice, maxFeeSats, idempotencyKey, ...(amountSats ? { amountSats } : {}) }, timeouts.pay);
      return { status: ["paid", "pending", "failed"].includes(r?.status) ? r.status : "pending", ...(r?.preimage ? { preimage: r.preimage } : {}), ...(r?.feeSats != null ? { feeSats: r.feeSats } : {}), ...(r?.id ? { id: r.id } : {}) };
    },
  });
  return {
    receive,
    send,
    probe,
    state: () => state,
    /** The receive view when the wallet is up, else null (and a probe is started when one is due). */
    available() {
      if (state === "ok") return receive;
      if (!probing && now() - lastProbeAt >= probeEveryMs) void probe();
      return null;
    },
    counts: () => ({ ...counts }),
  };
}
