// The owner's click for a seller ad's refund, from a phone.
//
// The daily mail (src/seller-ads.js, src/seller-ads-copy.js) gives each refund
// that waits for an approval a code. The owner pastes that code alone into a
// dispatch-only workflow (.github/workflows/seller-ad-refund.yml): a first job
// asks this server whether the code still stands, a second one, behind the
// `refund-approval` environment, asks it to send. The run is public, so the
// workflow never learns or prints an ad, a seller, an amount or a place the
// money goes to: this server finds the refund from the code.
//
// A code is random, stored on the refund's own row with what its mail said
// (`said`), and stands only while all of that is still true and the refund
// waits for an approval. Sent, disputed, or another amount: it stands no more.
import { randomInt } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { actorAllows, parseActorConfig } from "./operator-actors.js";
import { repoUrl } from "./repo-link.js";

export const REFUND_CLICK_WORKFLOW = "seller-ad-refund.yml";
export const refundClickUrl = () => repoUrl(`actions/workflows/${REFUND_CLICK_WORKFLOW}`);
export const REFUND_CHECK_PATH = "/__operator/seller-ads/refund-check";
export const REFUND_SEND_PATH = "/__operator/seller-ads/refund-send";

// 31 characters no reader confuses (no 0, O, 1, I or L); 12 of them are 59 bits.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const REFUND_CODE_LENGTH = 12;
export const newRefundCode = () => Array.from({ length: REFUND_CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
/** A pasted code as it is stored, or null: spaces, hyphens and lower case are a phone's. */
export function readRefundCode(raw) {
  const s = typeof raw === "string" && raw.length <= 64 ? raw.replace(/[\s-]/g, "").toUpperCase() : "";
  return s.length === REFUND_CODE_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}
export const sameCode = (a, b) => secretEqual(a, b);

/** What a code covers: the refund, its payment, amount, reason and the way it goes back, and how many of its refunds have failed. */
export const saidOf = (ad, r) => ({ ad: ad.id, key: r.key, pi: r.pi, cents: r.cents, currency: r.currency || "usd", why: r.why || null, method: r.method === "usdc" ? "usdc" : "card", failed: (r.failedIds || []).length });
const SAID = ["ad", "key", "pi", "cents", "currency", "why", "method", "failed"];
/** Do two records of what a code covers say the same? By name: a store may give the fields back in another order. */
export const sameSaid = (a, b) => Boolean(a && b) && SAID.every((k) => Object.hasOwn(a, k) && a[k] === b[k]);

/**
 * Is the click set up on this server? `missing` names what is not. Two actors
 * (src/operator-actors.js): one whose token opens the check and not the send,
 * and one that opens the send. What GitHub holds cannot be read from here.
 */
export function refundClickReady(env = process.env) {
  const { state, actors } = parseActorConfig(env?.OPERATOR_ACTOR_TOKENS), all = [...actors.values()];
  const opens = (a, path) => actorAllows(a, { method: "POST", path });
  const missing = [];
  if (state === "invalid") missing.push("OPERATOR_ACTOR_TOKENS could not be read");
  else {
    if (!all.some((a) => opens(a, REFUND_CHECK_PATH) && !opens(a, REFUND_SEND_PATH))) missing.push("the ad-refund-check token (it checks a code and cannot send)");
    if (!all.some((a) => opens(a, REFUND_SEND_PATH) && !a.session)) missing.push("the ad-refund-send token");
  }
  return { ready: missing.length === 0, missing };
}
