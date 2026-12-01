// The Lightning wallet behind one small interface, so the hosted wallet SDK
// can be swapped for a node of our own without touching any gate.
//
//   createInvoice({ amountSats, memo, descriptionHash, expirySeconds })
//       -> { id, invoice, paymentHash, amountSats, expiresAt, createdAt }
//   invoiceStatus(id) -> "paid" | "pending" | "expired" | "failed" | "unknown"
//   payInvoice({ invoice, maxFeeSats, idempotencyKey })
//       -> { status: "paid" | "pending" | "failed", preimage?, feeSats?, id? }
//   balanceSats() -> { available, incoming }
//
// Receive-only by design: the only send is a refund the operator runs
// (src/lightning-refunds.js), inside the refund caps.
//
// The hosted SDK (@buildonspark/spark-sdk) is loaded only when a Lightning
// surface is switched on, and only from its package: when the package is not
// installed the wallet reads `sdk-missing`, nothing is offered, and the boot
// line says so. The seed is read once from LIGHTNING_WALLET_MNEMONIC and never
// printed: every error this module passes on is reduced to its class name.
//
// `test-fake:<seed>` as the mnemonic selects the in-memory test wallet
// (refused in production, src/lightning-config.js): it signs real BOLT11
// invoices with a key derived from the seed, and derives each preimage from
// the seed and the payment counter so a suite in another process can pay it.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { encodeBolt11, decodeBolt11 } from "./bolt11.js";
import { lightningNetwork, fakeWalletConfigured, fakeWalletAllowed, FAKE_WALLET_PREFIX } from "./lightning-config.js";

/** Reduce an error to words that can never carry a seed, key or preimage. */
export function walletErrorClass(e) {
  const name = String(e?.name || "Error").replace(/[^A-Za-z]/g, "").slice(0, 40) || "Error";
  return name;
}

// ---------------------------------------------------------------------------
// The in-memory test wallet.
// ---------------------------------------------------------------------------
/** The preimage the test wallet issues as its `n`th invoice under `seed`. */
export function fakePreimageFor(seed, n) {
  return createHmac("sha256", `ln-fake-preimage:${seed}`).update(String(n)).digest("hex");
}
export function fakeNodeKeyFor(seed) {
  return createHash("sha256").update(`ln-fake-node:${seed}`).digest();
}

export function createFakeLightningWallet({ seed = randomBytes(8).toString("hex"), network = "regtest", now = () => Date.now() } = {}) {
  const key = fakeNodeKeyFor(seed);
  const issued = new Map(); // id -> { invoice, paymentHash, preimage, amountSats, expiresAt, paid }
  const sent = [];
  let counter = 0;
  let available = 0;
  let down = false;
  const wallet = {
    kind: "fake",
    network,
    async createInvoice({ amountSats, memo, descriptionHash, expirySeconds = 600 } = {}) {
      if (down) throw Object.assign(new Error("wallet down"), { name: "WalletUnavailable" });
      const n = ++counter;
      const preimage = fakePreimageFor(seed, n);
      const paymentHash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
      const createdAt = Math.floor(now() / 1000);
      const invoice = encodeBolt11({
        network, amountMsat: BigInt(amountSats) * 1000n, timestamp: createdAt, paymentHash,
        paymentSecret: createHash("sha256").update(`secret:${seed}:${n}`).digest("hex"),
        ...(descriptionHash ? { descriptionHash } : { description: typeof memo === "string" ? memo : "" }),
        expirySeconds, privateKey: key,
      });
      const id = `fake-${n}`;
      issued.set(id, { invoice, paymentHash, preimage, amountSats, expiresAt: (createdAt + expirySeconds) * 1000, paid: false });
      return { id, invoice, paymentHash, amountSats, createdAt: createdAt * 1000, expiresAt: (createdAt + expirySeconds) * 1000 };
    },
    async invoiceStatus(id) {
      const r = issued.get(String(id));
      if (!r) return "unknown";
      if (r.paid) return "paid";
      return now() > r.expiresAt ? "expired" : "pending";
    },
    async payInvoice({ invoice, maxFeeSats = 0, idempotencyKey, amountSats } = {}) {
      if (down) throw Object.assign(new Error("wallet down"), { name: "WalletUnavailable" });
      const d = decodeBolt11(invoice);
      if (!d) return { status: "failed", reason: "invalid invoice" };
      const prior = sent.find((s) => s.idempotencyKey && s.idempotencyKey === idempotencyKey);
      if (prior) return prior.result;
      const sats = d.amountMsat === null ? Number(amountSats) || 0 : Number(d.amountMsat / 1000n);
      if (sats > available) { const result = { status: "failed", reason: "insufficient balance" }; return result; }
      available -= sats;
      const result = { status: "paid", preimage: randomBytes(32).toString("hex"), feeSats: 0, id: `fake-send-${sent.length + 1}` };
      sent.push({ invoice, idempotencyKey, sats, maxFeeSats, result });
      return result;
    },
    async balanceSats() {
      if (down) throw Object.assign(new Error("wallet down"), { name: "WalletUnavailable" });
      return { available, incoming: 0 };
    },
    async payeeKey() { return (await import("./secp256k1-recover.js")).publicKeyOf(key); },
    // Test controls.
    __markPaid(id) { const r = issued.get(String(id)); if (r && !r.paid) { r.paid = true; available += r.amountSats; } return r?.preimage || null; },
    __preimageOf(paymentHash) { for (const r of issued.values()) if (r.paymentHash === paymentHash) return r.preimage; return null; },
    __setDown(v) { down = !!v; },
    __setBalance(sats) { available = Number(sats) || 0; },
    __sent: sent,
    __issued: issued,
  };
  return wallet;
}

// ---------------------------------------------------------------------------
// The hosted SDK adapter.
// ---------------------------------------------------------------------------
/** A stable UUID (version 4 layout) for an idempotency key. */
export function uuidOf(key) {
  const h = createHash("sha256").update(`ln-transfer:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const SPARK_NETWORK = { mainnet: "MAINNET", regtest: "REGTEST", signet: "SIGNET" };
const PAID_RECEIVE = new Set(["TRANSFER_COMPLETED", "LIGHTNING_PAYMENT_RECEIVED", "PAYMENT_PREIMAGE_RECOVERED", "TRANSFER_CREATED"]);
const FAILED_RECEIVE = new Set(["TRANSFER_FAILED", "TRANSFER_CREATION_FAILED", "PAYMENT_PREIMAGE_RECOVERING_FAILED", "REFUND_SIGNING_FAILED", "REFUND_SIGNING_COMMITMENTS_QUERYING_FAILED"]);

/** Wrap an initialized SDK wallet in our interface. Exported for the suite (a stub SDK object). */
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
      const r = await sdk.payLightningInvoice({ invoice, maxFeeSats, ...(amountSats ? { amountSatsToSend: amountSats } : {}), ...(idempotencyKey ? { transferId: uuidOf(idempotencyKey) } : {}) });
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

let current = null;        // the wallet, once loaded
let loading = null;
let state = "off";         // off | loading | ok | sdk-missing | init-failed
/** The wallet's load state, for the `lightning` status word. */
export function lightningWalletState() { return state; }

/** The process's wallet, loaded on first use. Null when none can be loaded. */
export async function lightningWallet(env = process.env) {
  if (current) return current;
  if (loading) return loading;
  const network = lightningNetwork(env);
  const seedSetting = String(env.LIGHTNING_WALLET_MNEMONIC || "");
  if (!network || !seedSetting) { state = "off"; return null; }
  if (fakeWalletConfigured(env)) {
    if (!fakeWalletAllowed(env)) { state = "init-failed"; return null; }
    current = createFakeLightningWallet({ seed: seedSetting.slice(FAKE_WALLET_PREFIX.length), network });
    state = "ok";
    return current;
  }
  state = "loading";
  loading = (async () => {
    let mod;
    try {
      // The specifier is built so a bundler never pulls the SDK into a build that does not use it.
      const pkg = ["@buildonspark", "spark-sdk"].join("/");
      mod = await import(pkg);
    } catch { state = "sdk-missing"; console.warn("[lightning] wallet SDK package is not installed; Lightning stays off"); return null; }
    try {
      const { wallet } = await mod.SparkWallet.initialize({ mnemonicOrSeed: seedSetting, options: { network: SPARK_NETWORK[network] } });
      current = adaptSparkWallet(wallet, { network });
      state = "ok";
      return current;
    } catch (e) {
      state = "init-failed";
      console.warn(`[lightning] wallet did not initialize (${walletErrorClass(e)}); Lightning stays off`);
      return null;
    }
  })().finally(() => { loading = null; });
  return loading;
}

/** Tests: install a wallet (or null). */
export function __setLightningWalletForTests(w) { current = w; state = w ? "ok" : "off"; loading = null; }
