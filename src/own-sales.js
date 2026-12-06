// Our own card-side purchases: the operator's credits keys and card checkout
// emails, so a test of our own card or credits rail is booked internal like
// any other payment of ours (burner wallets, the heartbeat token) and no
// public figure counts it as an outside sale.
//
//   OWN_CREDITS_KEY_IDS     comma list of credits key ids (the 12-character
//                           id a receipt and the balance page show; never a
//                           key). A credits call or pack load on one is internal.
//   OWN_CARD_EMAILS_SHA256  comma list of sha256 hex digests of a checkout
//                           email, trimmed and lower-cased before hashing (the
//                           email itself is never configured, stored or
//                           printed). A card checkout or subscription invoice
//                           whose buyer email hashes to one is internal.
//
// Unset or empty: nothing here matches, and every sale is classified exactly
// as before. Read once per process (the first ask). Values never printed.
import { createHash } from "node:crypto";

const KEY_ID_RE = /^[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const listOf = (v, re) => Object.freeze(new Set(String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => re.test(s))));

/** The configured own credits key ids and own checkout email digests. */
export function ownSalesConfig(env = process.env) {
  return Object.freeze({ creditsKeyIds: listOf(env.OWN_CREDITS_KEY_IDS, KEY_ID_RE), cardEmailDigests: listOf(env.OWN_CARD_EMAILS_SHA256, SHA256_RE) });
}

let _cfg = null;
const cfg = () => (_cfg ||= ownSalesConfig());
/** Test hook: read the environment again on the next ask. */
export function _resetOwnSales() { _cfg = null; }

/** The digest an email is listed by: sha256 hex of the trimmed, lower-cased address. */
export function ownEmailDigest(email) {
  const e = typeof email === "string" ? email.trim().toLowerCase() : "";
  return e ? createHash("sha256").update(e).digest("hex") : null;
}

/** Whether a credits key id is one of ours. */
export function isOwnCreditsKey(keyId, c = cfg()) {
  return typeof keyId === "string" && KEY_ID_RE.test(keyId) && c.creditsKeyIds.has(keyId);
}

/** Whether a checkout email is one of ours (compared by digest; the email is not kept). */
export function isOwnCardEmail(email, c = cfg()) {
  if (!c.cardEmailDigests.size) return false;
  const d = ownEmailDigest(email);
  return d !== null && c.cardEmailDigests.has(d);
}

/** The configured key ids, as a list (the backfill's selector). */
export function ownCreditsKeyIds(c = cfg()) { return [...c.creditsKeyIds]; }
