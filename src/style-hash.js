// The site's own <style> elements, allowed by hash: the page policy's
// style-src names 'self' and one 'sha256-...' per stylesheet this server
// wrote into the answer, and nothing else, so no style attribute and no
// <style> element that reached a page some other way (a missed escape in
// text we did not author) is applied.
//
// A template opens its stylesheet with STYLE_OPEN (or writes styleTag(css)).
// STYLE_OPEN carries a mark made of random bytes drawn when this process
// starts; the mark never leaves the process: when an HTML answer is sent,
// hashMarkedStyles(html) strips it from every marked <style> element, hashes
// each one's text as the browser will read it, and the answer's policy names
// those hashes (src/security-headers.js). A <style> element without the mark
// is sent as it is and is not named, so the browser refuses it.
//
// A hash, not a nonce: it is fixed by the stylesheet's text, so the same page
// is the same bytes on every answer (its ETag holds and a shared cache keeps
// the body and its policy together), and a page string a module keeps and
// sends again is hashed on each send. A string kept by another process
// (the marks differ) is sent with its stylesheets unmarked, which a browser
// refuses: no answer is built that way today (scripts/test-style-hash.js
// loads every page class in a browser and fails on any refused stylesheet).
import { randomBytes, createHash } from "node:crypto";

const MARK = randomBytes(18).toString("base64url");
/** The mark's attribute name: no answer that leaves this server holds it. */
export const STYLE_MARK_NAME = "data-own-style";
const MARK_ATTR = ` ${STYLE_MARK_NAME}="${MARK}"`;
/** The opening tag of a stylesheet this server writes. */
export const STYLE_OPEN = `<style${MARK_ATTR}>`;
/** A whole stylesheet this server writes. */
export const styleTag = (css) => `${STYLE_OPEN}${css}</style>`;

const CLOSE = /<\/style\s*>/gi;
const hashOf = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/**
 * Strip the mark from each marked <style> element of `html` and hash its text.
 * Returns { html, hashes } (hashes deduplicated, in page order); a page with no
 * marked element is returned unchanged with no hashes.
 */
export function hashMarkedStyles(html) {
  if (typeof html !== "string" || !html.includes(MARK_ATTR)) return { html, hashes: [] };
  const hashes = [];
  let out = "";
  let from = 0;
  for (;;) {
    const at = html.indexOf(STYLE_OPEN, from);
    if (at < 0) break;
    const textStart = at + STYLE_OPEN.length;
    CLOSE.lastIndex = textStart;
    const close = CLOSE.exec(html);
    const textEnd = close ? close.index : html.length;
    const h = hashOf(html.slice(textStart, textEnd));
    if (!hashes.includes(h)) hashes.push(h);
    out += html.slice(from, at) + "<style>";
    from = textStart;
  }
  return { html: out + html.slice(from), hashes };
}

/** `policy` with `sources` added to its style-src directive (a policy with none is returned as it is). */
export function withStyleSources(policy, sources) {
  if (!sources.length || typeof policy !== "string" || !policy) return policy;
  const parts = policy.split(";");
  const i = parts.findIndex((p) => /^\s*style-src(\s|$)/i.test(p));
  if (i < 0) return policy;
  parts[i] = `${parts[i].replace(/(?<!\s)\s+$/, "")} ${sources.join(" ")}`;
  return parts.join(";");
}
