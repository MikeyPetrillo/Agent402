// The request board's keyed digests and its erase helper (src/request-board.js),
// kept apart with no imports but node:crypto so the erase script and the wallet
// request (scripts/erase-subject.js, src/subject-wallet.js) read them without
// the board's own modules.
import { createHmac, createHash } from "node:crypto";

/** The board's document (src/json-document.js). */
export const BOARD_DOC = "request-board";
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The key every digest here is made with, or null (then nothing is stored). */
export function boardSecret(env = process.env) {
  const s = String(env.REQUEST_BOARD_SALT || env.TELEMETRY_ID_SECRET || env.POW_SECRET || env.MPP_SECRET_KEY || "").trim();
  return s || null;
}
export const boardDigest = (secret, kind, value) => createHmac("sha256", String(secret)).update(`request-board|${kind}|${value}`).digest("hex").slice(0, 40);
/** A poster's digest: `kind` credits (a key id) or wallet (an EVM address, case folded). */
export const posterDigest = (secret, kind, id) => boardDigest(secret, "poster", `${kind}:${kind === "wallet" ? String(id).toLowerCase() : String(id)}`);

/**
 * A short id of the secret itself, stored beside every keyed code (a request's
 * `kid`, a counted buyer's `k`). It tells an erase run made under another
 * secret that a stored code is not one it can match, so that run fails loudly
 * in place of answering "0 deleted". It is a digest, never part of the secret.
 */
export const boardKeyId = (secret) => createHmac("sha256", String(secret)).update("request-board|key-id").digest("hex").slice(0, 10);
/**
 * Our own id for one listed tool of one seller, the only name the board gives
 * a seller's tool: a digest of the seller's key, the method and the path, so it
 * is the same on every server and after a restart, and no letter of it is one
 * the seller chose.
 */
export const boardToolId = (sellerKey, method, route) => `t${createHash("sha256").update(`request-board|tool|${sellerKey}|${String(method).toUpperCase()} ${route}`).digest("hex").slice(0, 16)}`;
/** How many stored keyed codes were made under a key id other than `kid` (every one of them when `kid` is null). */
export function boardUnderOtherKey(body, kid) {
  if (!isObj(body)) return 0;
  let n = 0;
  for (const r of Object.values(isObj(body.requests) ? body.requests : {})) if (isObj(r) && r.kid !== kid) n++;
  for (const r of Object.values(isObj(body.removed) ? body.removed : {})) if (isObj(r) && r.kid !== kid) n++;
  for (const m of Object.values(isObj(body.bought) ? body.bought : {})) if (isObj(m)) for (const v of Object.values(m)) if (!isObj(v) || v.k !== kid) n++;
  return n;
}

/**
 * Remove every request the posters in `posters` (a Set of poster digests)
 * hold, and each mark that says one of them was counted as a seller's buyer
 * or showed a seller's owner proof. Edits `body` in place and returns how many it removed. The erase
 * script and the wallet request run it (scripts/erase-subject.js,
 * src/subject-wallet.js); the topic counts stay, they name nobody.
 */
export function eraseBoardPosters(body, posters) {
  if (!isObj(body) || !posters?.size) return 0;
  if (!isObj(body.requests)) body.requests = {};
  const ids = Object.keys(body.requests).filter((id) => posters.has(body.requests[id]?.poster));
  for (const id of ids) delete body.requests[id];
  // The note that says a request was removed from a full topic names its poster the same way.
  let notes = 0;
  if (isObj(body.removed)) for (const [id, r] of Object.entries(body.removed)) if (posters.has(r?.poster)) { delete body.removed[id]; notes++; }
  if (isObj(body.rate)) for (const m of Object.values(body.rate)) if (isObj(m)) for (const p of posters) delete m[`p:${p}`];
  let marks = 0;
  if (isObj(body.bought)) for (const m of Object.values(body.bought)) if (isObj(m)) for (const p of posters) if (Object.hasOwn(m, p)) { delete m[p]; marks++; }
  if (isObj(body.proofs)) for (const m of Object.values(body.proofs)) if (isObj(m)) for (const p of posters) if (Object.hasOwn(m, `p:${p}`)) { delete m[`p:${p}`]; marks++; }
  return ids.length + notes + marks;
}
