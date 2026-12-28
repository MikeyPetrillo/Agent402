// A digest of a request's JSON body, worked out once per request. The
// explicit or implicit idempotency key, the call digest of a kept answer, a
// settle-first credit (src/idempotency.js), an MPP session's key
// (src/mpp-sessions.js) and the call a /ref answer was paid for
// (src/referral-gate.js) all bind to it, so one body hashes one way.
//
// The order a client writes an object's fields in says nothing about the call:
// {sql, ttlSeconds} and {ttlSeconds, sql} are one input, so fields are read in
// sorted order at every depth. Everything else stays apart: an array keeps its
// order, 1 is not "1", a field left out is not null. Numbers and repeated
// field names are what the server's own JSON parser made of them (the last of
// two equal names, 1.0 as 1), which is also all a tool ever sees. A body whose
// fields are already sorted hashes exactly as it did before this rule.
import { createHash } from "node:crypto";

// Past either bound a body is hashed in the order it was sent: the sort never
// costs more than this many fields or this deep a walk. Both are the same for
// any order of the same body.
export const CANONICAL_MAX_FIELDS = 200_000;
export const CANONICAL_MAX_DEPTH = 200;
const PAST_BOUND = Symbol("past the bound");

// `value` with every object's fields in sorted order: itself when they are.
function inFieldOrder(value) {
  let fields = 0;
  const sorted = (v, depth) => {
    if (v === null || typeof v !== "object") return v;
    if (depth > CANONICAL_MAX_DEPTH) throw PAST_BOUND;
    if (typeof v.toJSON === "function") return v; // writes itself (a Buffer, a Date)
    if (Array.isArray(v)) {
      let out = v;
      for (let i = 0; i < v.length; i++) {
        const s = sorted(v[i], depth + 1);
        if (s !== v[i]) { if (out === v) out = v.slice(); out[i] = s; }
      }
      return out;
    }
    const names = Object.keys(v);
    fields += names.length;
    if (fields > CANONICAL_MAX_FIELDS) throw PAST_BOUND;
    // The names are compared by code unit, the same on every machine.
    const inOrder = names.slice().sort();
    const out = Object.create(null); // "__proto__" is a field like any other here
    let same = names.every((n, i) => n === inOrder[i]);
    for (const n of inOrder) { out[n] = sorted(v[n], depth + 1); if (out[n] !== v[n]) same = false; }
    return same ? v : out;
  };
  try { return sorted(value, 0); } catch (e) { if (e !== PAST_BOUND) throw e; return value; }
}
/** JSON.stringify(value) with every object's fields in sorted order. */
export const canonicalJson = (value) => JSON.stringify(inFieldOrder(value));

const sha = (text) => createHash("sha256").update(text).digest("hex");
const bodyDigests = new WeakMap();
const digestsOf = (req) => {
  let memo = bodyDigests.get(req);
  if (!memo || memo.body !== req.body) { memo = { body: req.body }; bodyDigests.set(req, memo); }
  return memo;
};
/** sha256 of the body's canonical JSON, memoized per request while its body
 *  is the same object. Throws as JSON.stringify does. */
export function bodyDigestOf(req) {
  const memo = digestsOf(req);
  if (memo.digest) return memo.digest;
  const form = inFieldOrder(req.body);
  memo.digest = sha(JSON.stringify(form));
  if (form === req.body) memo.asSent = memo.digest; // already in order: one reading
  return memo.digest;
}
/** The digest a body had before its fields were read in sorted order: what a
 *  record written by an earlier version is still found under. */
export function bodyDigestAsSentOf(req) {
  bodyDigestOf(req);
  const memo = digestsOf(req);
  return memo.asSent ??= sha(JSON.stringify(req.body));
}
