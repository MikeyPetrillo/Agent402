// Request and answer signatures between the main server and this service.
//
// Every request carries three headers:
//   X-Wallet-Timestamp  milliseconds since the epoch, within REPLAY_WINDOW_MS of this clock
//   X-Wallet-Nonce      16 to 64 characters [A-Za-z0-9_-], never seen in the window
//   X-Wallet-Signature  hex HMAC-SHA256(secret, "agent402-ln-req\n" + METHOD + "\n" + path
//                       with query + "\n" + timestamp + "\n" + nonce + "\n" + sha256hex(body))
// and every answer one:
//   X-Wallet-Signature  hex HMAC-SHA256(secret, "agent402-ln-res\n" + status + "\n" + the
//                       request's nonce + "\n" + sha256hex(body))
// so an answer is bound to the request it answers and cannot be replayed onto
// another. The main server's copy of this shape is src/lightning-wallet-remote.js;
// services/lightning-wallet/test.js drives this service with that client.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const REPLAY_WINDOW_MS = 30_000;
export const MIN_SECRET_LENGTH = 32;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SIG_RE = /^[0-9a-f]{64}$/;

export const sha256Hex = (b) => createHash("sha256").update(b ?? "").digest("hex");
export function requestSignature(secret, { method, path, timestamp, nonce, body }) {
  return createHmac("sha256", secret).update(`agent402-ln-req\n${String(method).toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`).digest("hex");
}
export function answerSignature(secret, { status, nonce, body }) {
  return createHmac("sha256", secret).update(`agent402-ln-res\n${status}\n${nonce}\n${sha256Hex(body)}`).digest("hex");
}
const sameHex = (a, b) => {
  if (!SIG_RE.test(String(a)) || !SIG_RE.test(String(b))) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
};

/** Nonces seen inside the window, bounded. */
export function createNonceBook({ windowMs = REPLAY_WINDOW_MS, max = 100_000 } = {}) {
  const seen = new Map(); // nonce -> expiry
  return {
    /** True when the nonce is new (and is now kept); false on a replay or when full. */
    take(nonce, now) {
      for (const [k, exp] of seen) { if (exp > now) break; seen.delete(k); }
      if (seen.has(nonce)) return false;
      if (seen.size >= max) return false;
      seen.set(nonce, now + 2 * windowMs);
      return true;
    },
    size: () => seen.size,
  };
}

/**
 * Judge a request's signature: null when it is good (and its nonce is now
 * spent), else a short reason word. `body` is the raw bytes read.
 */
export function verifyRequest(secret, { method, path, headers, body, now = Date.now(), nonces, windowMs = REPLAY_WINDOW_MS }) {
  const ts = String(headers["x-wallet-timestamp"] ?? "");
  const nonce = String(headers["x-wallet-nonce"] ?? "");
  const sig = String(headers["x-wallet-signature"] ?? "").toLowerCase();
  if (!ts || !nonce || !sig) return "unsigned";
  if (!/^\d{10,16}$/.test(ts) || !NONCE_RE.test(nonce)) return "malformed";
  if (Math.abs(now - Number(ts)) > windowMs) return "stale";
  if (!sameHex(sig, requestSignature(secret, { method, path, timestamp: ts, nonce, body }))) return "forged";
  if (!nonces.take(nonce, now)) return "replayed";
  return null;
}
export function verifyAnswer(secret, { status, nonce, body, signature }) {
  return sameHex(String(signature || "").toLowerCase(), answerSignature(secret, { status, nonce, body }));
}
