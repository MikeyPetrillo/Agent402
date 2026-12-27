// A free week by invitation, for the first SELLER_AD_FREE_MAX sellers of an ad
// (src/seller-ads.js): off unless SELLER_ADS_FREE_WEEKS=on (sellerAdsFreeWeeks).
//
// The operator makes an invitation and hands its code to one seller. The code
// is shown once: the store keeps its hash. The seller sends it with its order
// (`code`) and agrees that we may publish the ad's results
// (`publishResults: true`, its time and its exact words kept beside the terms'
// own). Every check of a paid order runs, and where the card page would open
// the code is redeemed instead, in the one store update that takes the place:
// two requests on two servers cannot both use it, nor pass the bound.
//
// A redeemed ad carries `free` and no payment (`pi`, `paidAt`, `paidCents`), so
// no refund, dispute or sale is ever written for it. It always waits to be read.
import { NOT_CHARGED } from "./not-charged.js";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { foldName } from "./tools/sanctions-core.js";
import { SELLER_AD_FREE_MAX } from "./sponsored-switch.js";

const DAY_MS = 86_400_000;
export const INVITE_ID_RE = /^inv_[0-9a-f]{12}$/;
export const INVITE_DAYS = 14;
export const INVITE_DAYS_MAX = 60;
/** Invitations kept that were never used: past it the oldest one no longer live goes. */
const KEPT = 50;
// No character a reader confuses; 16 of 31 are 79 bits.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ", LENGTH = 16;
const newCode = () => Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("").replace(/(.{4})(?!$)/g, "$1-");
const hashOf = (code) => createHash("sha256").update(`seller-ad-invite:${code}`).digest("hex");
/** A typed code as it is hashed, or null: spaces, hyphens and lower case are a reader's. */
export function readInviteCode(raw) {
  const s = typeof raw === "string" && raw.length <= 64 ? raw.replace(/[\s-]/g, "").toUpperCase() : "";
  return s.length === LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const at = (invites, id) => (typeof id === "string" && INVITE_ID_RE.test(id) && Object.hasOwn(invites || {}, id) ? invites[id] : null);
export const inviteState = (v, t) => (v.redeemedAt ? "used" : v.revokedAt ? "withdrawn" : Date.parse(v.expiresAt) > t ? "open" : "expired");
/** The ends that give a free week back: we declined the ad, or did not read it in time. Its code stays used; its business and its site may have another, with a new code. */
const GIVES_BACK = Object.freeze(["declined", "not_read"]);
/** Mark a free ad turned away for `reason` as given back, in the store update that turns it away. */
export const giveBack = (ad, reason, t) => { if (ad.free && GIVES_BACK.includes(reason)) ad.free = { ...ad.free, givenBackAt: new Date(t).toISOString() }; return ad; };
/** Free ads given: every used invitation and every ad that carries one, each once (an ad outlives an invitation an older release dropped), less those given back. */
export function freeUsed(ads, invites = {}) {
  const free = Object.values(ads).filter((a) => a.free), back = new Set(free.filter((a) => a.free.givenBackAt).map((a) => a.free.invite));
  return new Set([...Object.values(invites).filter((v) => v.redeemedAt).map((v) => v.id), ...free.map((a) => a.free.invite)].filter((id) => !back.has(id))).size;
}

/** Make an invitation in the store's document. Those open and those used are never more than SELLER_AD_FREE_MAX together. Answers it with its code, which is nowhere else. */
export function addInvite(ads, body, t, days = INVITE_DAYS) {
  if (!Number.isInteger(days) || days < 1 || days > INVITE_DAYS_MAX) throw err(400, `"days" is how long the code works: a whole number from 1 to ${INVITE_DAYS_MAX}`);
  const all = (body.invites ||= {}), used = freeUsed(ads, all), open = Object.values(all).filter((v) => inviteState(v, t) === "open").length;
  if (used + open >= SELLER_AD_FREE_MAX) throw err(409, `${used} of ${SELLER_AD_FREE_MAX} free weeks are used and ${open} invitation${open === 1 ? " is" : "s are"} open, so none can be made${open ? "; withdraw one first" : ""}`);
  const dead = Object.values(all).filter((v) => ["withdrawn", "expired"].includes(inviteState(v, t))).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (dead.length >= KEPT) delete all[dead[0].id];
  const code = newCode(), id = `inv_${randomBytes(6).toString("hex")}`;
  all[id] = { id, hash: hashOf(readInviteCode(code)), createdAt: new Date(t).toISOString(), expiresAt: new Date(t + days * DAY_MS).toISOString() };
  return { id, code, expiresAt: all[id].expiresAt };
}
export function withdrawInvite(body, id, t) {
  const v = at(body.invites, id);
  if (!v) throw err(404, "no invitation with that id");
  const state = inviteState(v, t);
  if (state === "used") throw err(409, `that invitation was used by ${v.adId}; decline or end that ad instead`);
  if (state === "open") v.revokedAt = new Date(t).toISOString();
  return v;
}
/** The invitations as the operator reads them: never a code or its hash. */
export const listInvites = (invites, t) => Object.values(invites || {}).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(({ hash: _h, ...v }) => ({ ...v, state: inviteState(v, t) }));

const OR_PAY = "Leave the code out to order an ad at its price.";
/** Why a code opens nothing. A code is 79 random bits, so what became of one tells nothing to somebody who does not hold it. */
const NOT_OPEN = Object.freeze({
  unknown: `code: we do not know this invitation code. Check each letter and digit. ${OR_PAY}`,
  used: `code: this invitation code was used already. A code works once: ask us for a new one. ${OR_PAY}`,
  withdrawn: `code: we withdrew this invitation code. Ask us for a new one. ${OR_PAY}`,
  expired: `code: this invitation code has expired. Ask us for a new one. ${OR_PAY}`,
});
/** The open invitation a typed code opens, or a 400 that says why not. */
export function inviteOf(invites, raw, t) {
  const code = readInviteCode(raw), hash = code && hashOf(code);
  const v = hash && Object.values(invites || {}).find((x) => secretEqual(x.hash, hash));
  const state = v ? inviteState(v, t) : "unknown";
  if (state !== "open") throw err(400, NOT_OPEN[state]);
  return v;
}
const sameBusiness = (a, b) => a.seller === b.seller || (foldName(a.legalName) || String(a.legalName).toLowerCase()) === (foldName(b.legalName) || String(b.legalName).toLowerCase());
/** Throws unless this order may have a free week now: its invitation is open, one of the free weeks is left, and its business and its site have had none. */
export function mayBeFree(ads, body, order, t) {
  const v = at(body.invites, order.invite);
  if (!v || inviteState(v, t) !== "open") throw err(409, `the invitation code of this order ${{ used: "was used already", withdrawn: "was withdrawn", expired: "has expired" }[v ? inviteState(v, t) : ""] || "is no longer one of ours"}. ${NOT_CHARGED} Place a new order without a code to buy an ad`);
  if (freeUsed(ads, body.invites) >= SELLER_AD_FREE_MAX) throw err(409, `every free week has been given. ${NOT_CHARGED} Place a new order without a code to buy an ad`);
  if (Object.values(ads).some((x) => x.free && !x.free.givenBackAt && x.id !== order.id && sameBusiness(x, order))) throw err(409, `this business or this site has already had its free ad. ${NOT_CHARGED} Place a new order without a code to buy an ad`);
  return v;
}
