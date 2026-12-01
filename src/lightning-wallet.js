// The Lightning wallet behind one small interface, so the wallet can be
// swapped (the wallet service, or a node of our own) without touching any gate.
//
//   createInvoice({ amountSats, memo, descriptionHash, expirySeconds })
//       -> { id, invoice, paymentHash, amountSats, expiresAt, createdAt }
//   invoiceStatus(id) -> "paid" | "pending" | "expired" | "failed" | "unknown"
//   payInvoice({ invoice, maxFeeSats, idempotencyKey })
//       -> { status: "paid" | "pending" | "failed", preimage?, feeSats?, id? }
//   balanceSats() -> { available, incoming }
//
// The wallet runs in its own service (services/lightning-wallet): the seed
// and the wallet SDK live there only, and this server signs every request to
// it (src/lightning-wallet-remote.js; LIGHTNING_WALLET_URL and
// LIGHTNING_WALLET_SECRET). No wallet SDK is loaded in this process.
//
// Receive-only by design: lightningWallet() hands the rail a view with no
// send at all. The only send is a refund the operator runs
// (src/lightning-refunds.js, through lightningRefundWallet()), inside the
// refund caps and the service's own ceilings.
//
// `test-fake:<seed>` as LIGHTNING_WALLET_MNEMONIC selects the in-memory test
// wallet (refused in production, src/lightning-config.js): it signs real
// BOLT11 invoices with a key derived from the seed, and derives each preimage
// from the seed and the payment counter so a suite in another process can pay
// it. Any other value of that variable is ignored here (the seed belongs in
// the wallet service).
import { createHash, createHmac, randomBytes } from "node:crypto";
import { encodeBolt11, decodeBolt11 } from "./bolt11.js";
import { lightningNetwork, fakeWalletConfigured, fakeWalletAllowed, FAKE_WALLET_PREFIX, remoteWalletSettings } from "./lightning-config.js";
import { createRemoteLightningWallet } from "./lightning-wallet-remote.js";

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
// The process's wallet: the test wallet, or the wallet service.
// ---------------------------------------------------------------------------
let fake = null;           // the test wallet, once made
let remote = null;         // the wallet service's client, once made
/** The wallet's state, for the `lightning` status word: off | starting | ok | unavailable | init-failed. */
export function lightningWalletState(env = process.env) {
  if (fake) return "ok";
  if (remote) return remote.state();
  if (!lightningNetwork(env)) return "off";
  if (fakeWalletConfigured(env)) return fakeWalletAllowed(env) ? "off" : "init-failed";
  return remoteWalletSettings(env) ? "starting" : "off";
}

function ensure(env) {
  if (fake || remote) return;
  const network = lightningNetwork(env);
  if (!network) return;
  if (fakeWalletConfigured(env)) {
    if (!fakeWalletAllowed(env)) return;
    fake = createFakeLightningWallet({ seed: String(env.LIGHTNING_WALLET_MNEMONIC).slice(FAKE_WALLET_PREFIX.length), network });
    return;
  }
  const r = remoteWalletSettings(env);
  if (!r) return;
  remote = createRemoteLightningWallet({ url: r.url, secret: r.secret, network });
  void remote.probe();
}

/** The receive wallet for the rail (no send), or null when none is configured or the service is down. */
export async function lightningWallet(env = process.env) {
  ensure(env);
  if (fake) return fake;
  return remote ? remote.available() : null;
}
/** The send side, for the operator's refund send route only. Null when no wallet is configured. */
export async function lightningRefundWallet(env = process.env) {
  ensure(env);
  if (fake) return fake;
  return remote ? remote.send : null;
}
/** One signed status read of the wallet service (the server's loop). */
export async function probeLightningWallet(env = process.env) {
  ensure(env);
  return remote ? remote.probe() : lightningWalletState(env);
}
/** Operator counts for the wallet service's connection, or null. */
export function lightningWalletCounts() { return remote ? remote.counts() : null; }

/** Tests: install a wallet (or null). */
export function __setLightningWalletForTests(w) { fake = w; remote = null; }
