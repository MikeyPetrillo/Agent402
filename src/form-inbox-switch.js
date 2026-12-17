// FORM_INBOX=on (exactly) offers the form inbox (src/form-inbox.js,
// src/tools/form-inbox-kit.js): a place a static site's form posts to, paid
// from a prepaid credits key. It needs FORM_INBOX_KEY too (32 random bytes,
// base64 or hex): the key that encrypts an owner's bot-check secret and keys
// the hash of a visitor's address. Without both:
//   - unset (the default) or any other value: the tool is absent from every
//     listing surface, the changelog and the legal pages; every form inbox
//     route answers a free 503 not-offered ahead of every payment gate.
//   - FORM_INBOX=closing (with the key): no inbox is made and no form post is
//     taken, while owners still read, export and delete what their inboxes
//     hold, the legal pages still describe it and the sweep still deletes on
//     schedule, until the last submission ages out. The step between on and
//     unset, so nothing is held that no page describes.
// No imports, so the listings, the changelog and the tests read it without a
// tool kit.
import { createHash } from "node:crypto";

export const FORM_INBOX_SLUG = "form-inbox";
/** The day the legal text about form inboxes (src/form-inbox-copy.js) was written. */
export const FORM_INBOX_TERMS_DATE = "2026-12-14";
/** Every catalog slug the switch covers. */
export const FORM_INBOX_SLUGS = Object.freeze(new Set([FORM_INBOX_SLUG]));

const word = (env) => String(env.FORM_INBOX || "");

/** The 32-byte key FORM_INBOX_KEY names (base64, base64url or hex), or null. */
export function formInboxKeyOf(env = process.env) {
  const raw = String(env.FORM_INBOX_KEY || "").trim();
  if (!raw) return null;
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) buf = Buffer.from(raw, "hex");
  else if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(raw)) buf = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return buf && buf.length === 32 ? buf : null;
}

/** A label for the key in use (never the key): the first characters of its digest. */
export const formInboxKeyLabel = (env = process.env) => { const k = formInboxKeyOf(env); return k ? createHash("sha256").update(k).digest("hex").slice(0, 8) : null; };

/** True while new inboxes are made and form posts are taken: FORM_INBOX=on exactly and a usable key. */
export function formInboxEnabled(env = process.env) {
  return word(env) === "on" && formInboxKeyOf(env) !== null;
}

/** True while inboxes may hold data: on, or closing, with a usable key. Owners read, export and delete; the sweep runs; the legal pages describe it. */
export function formInboxDataServed(env = process.env) {
  return (word(env) === "on" || word(env) === "closing") && formInboxKeyOf(env) !== null;
}

/** The refusal every form inbox route gives with the switch off. Never charged
 *  (a status >= 400 cancels settlement). The same words as the other product switches'. */
export function formInboxNotOffered() {
  return Object.assign(new Error("This tool is not currently offered on this server."), { statusCode: 503, notOffered: true });
}
