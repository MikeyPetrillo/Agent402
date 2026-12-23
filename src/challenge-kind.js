// What an MPP challenge was minted FOR, when that is not a catalog call.
//
// A challenge is not bound to a path on the wire: the catalog gates bind it
// to a route by its amount ("at or above this route's price"). A route that
// sells something else (a credits purchase, src/credits-purchase.js) marks
// its challenges with a kind, in the challenge's metadata, which rides in
// `opaque` under the challenge HMAC. The catalog gates refuse a challenge
// that carries a kind (checkTempoCredentialBinding in src/mpp-tempo.js,
// checkStripeCredentialBinding in src/mpp-stripe.js), and the route that
// minted it refuses one without it, so a credential signed for one never
// buys the other, whatever the amounts.
export const CHALLENGE_KIND_KEY = "a402_kind";
export const CREDITS_PURCHASE_KIND = "credits-purchase";

/**
 * A challenge's metadata as a flat object, or null. A challenge built here
 * carries it as `meta`; one read back from a credential carries the same
 * thing as `opaque`, the base64url JSON the challenge id's HMAC covers. Read
 * from either, never throws; anything that is not a plain object is null.
 */
export function challengeMetaOf(ch) {
  try {
    if (ch?.meta && typeof ch.meta === "object" && !Array.isArray(ch.meta)) return ch.meta;
    if (typeof ch?.opaque !== "string" || !ch.opaque || ch.opaque.length > 4096) return null;
    const m = JSON.parse(Buffer.from(ch.opaque, "base64url").toString("utf8"));
    return m && typeof m === "object" && !Array.isArray(m) ? m : null;
  } catch { return null; }
}

/** The kind a challenge names, or null for a catalog challenge. */
export function challengeKindOf(ch) {
  const m = challengeMetaOf(ch);
  const k = m && Object.hasOwn(m, CHALLENGE_KIND_KEY) ? m[CHALLENGE_KIND_KEY] : null;
  return typeof k === "string" && k ? k : null;
}

/** What a catalog gate says of a challenge that names a kind. */
export function challengeKindRefusal(kind) {
  return `this challenge was issued for ${kind === CREDITS_PURCHASE_KIND ? "a credits purchase" : "another route"}, not for this call`;
}
