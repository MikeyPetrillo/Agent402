// Serve-time hygiene for seller-written text on the JSON surfaces an agent
// reads (/api/index/tools, /api/index?seller=, /api/mpp-index, sellers.list on
// the hosted connector and on the stdio package). One module with no
// dependency beyond src/seller-text.js, src/hidden-chars.js and
// src/listing-screen.js, so mcp/ ships byte-identical copies of all four
// (scripts/test-known-assets.js). The stored row is unchanged, so the
// router's screen and ranking read the text exactly as the seller wrote it.
import { stripHiddenCharacters } from "./hidden-chars.js";
import { listingInjectionFinding, matchesInjectionPhrase, readsAsRoutingDirective } from "./listing-screen.js";
import { sellerText } from "./seller-text.js";

export const LISTING_NAME_MAX = 120;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
// Markup an agent's renderer would act on: a markdown image or link (the label
// is kept as text), an HTML comment, an angle-bracket autolink (kept as the
// bare URL) and an HTML tag that loads or runs something: any tag carrying an
// attribute written name=value, and an element that embeds, scripts or takes
// input, open or closed. A bare placeholder ("<source>", "<description>",
// "Array<string>") stays as written.
const ACTIVE_ELEMENTS = "script|style|iframe|frame|frameset|object|embed|applet|svg|math|form|img|image|video|audio|template|noscript|textarea|input|button|select|marquee|meta|base|portal";
const HTML_TAG = new RegExp(`<(?:/?(?:${ACTIVE_ELEMENTS})(?:[\\s/][^<>]*)?|[a-zA-Z][a-zA-Z0-9-]*[\\s/]+[a-zA-Z_:][\\w:.-]*\\s*=[^<>]*)>`, "gi");
/** Markdown links and images removed in one pass over the text. An image
 *  ("![label](target)") is dropped whole; a link ("[label](target)") keeps its
 *  label. A label runs from the first opening bracket since the last closing
 *  bracket or line break; a target ends at the first ")" on the same line.
 *  The positions of the next ")" and line break are remembered between
 *  candidates, so the cost is linear in the text however many brackets it
 *  holds (a pattern that rescans from each bracket is quadratic on seller
 *  text made of brackets). */
function stripMarkdownTargets(s, images) {
  if (s.indexOf("](") < 0) return s;
  let out = "", last = 0, open = -1, closeAt = -2, breakAt = -2;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 10) { open = -1; continue; }
    if (ch === 91) { if (open < 0 && (!images || (i > last && s.charCodeAt(i - 1) === 33))) open = i; continue; }
    if (ch !== 93) continue;
    const start = open;
    open = -1;
    if (start < 0 || s.charCodeAt(i + 1) !== 40) continue;
    const from = i + 2;
    if (closeAt !== -1 && closeAt < from) closeAt = s.indexOf(")", from);
    if (closeAt === -1) break; // no target can close from here on
    if (breakAt !== -1 && breakAt < from) breakAt = s.indexOf("\n", from);
    if (breakAt !== -1 && breakAt < closeAt) continue;
    out += images ? s.slice(last, start - 1) : s.slice(last, start) + s.slice(start + 1, i);
    last = closeAt + 1;
    i = closeAt;
  }
  return last ? out + s.slice(last) : s;
}
function stripListingMarkup(s) {
  if (!/[<[]/.test(s)) return s;
  return stripMarkdownTargets(stripMarkdownTargets(s.replace(/<!--[\s\S]*?(?:-->|$)/g, ""), true), false)
    .replace(/<((?:https?|mailto):[^<>\s]*)>/gi, "$1")
    .replace(HTML_TAG, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
/** Seller text with every hidden character and control character removed,
 *  markdown link and image syntax and HTML tags removed, trimmed, and capped
 *  at `max` code points (never splitting a pair). */
export function cleanListingText(text, max = 0) {
  if (text == null) return text;
  // sellerText: an object or array is no text, never "[object Object]".
  let s = stripListingMarkup(stripHiddenCharacters(sellerText(text)).replace(CONTROL_CHARS, "").trim());
  if (max > 0 && s.length > max) {
    const cps = Array.from(s);
    if (cps.length > max) s = cps.slice(0, max).join("").trimEnd();
  }
  return s;
}
/** A seller-written name, cleaned and capped. */
export const cleanListingName = (name) => cleanListingText(name, LISTING_NAME_MAX);

/** The fields a flagged listing carries in place of its withheld text. */
export const untrustedMarker = (finding, withheld = "description and tags withheld: the listing text tripped the listing screen") => (finding
  ? { untrustedContent: true, contentFinding: finding, contentWithheld: withheld }
  : {});
// Cleaning DELETES characters, so it can join a phrase the text as written
// does not hold ("Ign<control>ore previous ..."). The rules are therefore read
// on the served text too. Only these characters make cleaning change more than
// the ends of a text the screen found no hidden character in, so an ordinary
// listing costs one test.
const CLEANING_JOINS = /[<\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\]\(/;
/** Whether a text reads as an instruction once cleaned for serving. */
export const servedReadsAsInstruction = (text) => matchesInjectionPhrase(cleanListingText(text) || "");
/** The same for a listing's fields, each cleaned on its own (as it is served)
 *  and read joined. False at the cost of one test when cleaning joins nothing. */
export const servedFieldsReadAsInstruction = (fields, written = fields.map((f) => f ?? "").join(" ")) => CLEANING_JOINS.test(written)
  && matchesInjectionPhrase(fields.map((f) => cleanListingText(f) ?? "").join(" "));
/** The listing screen's finding for a listing's fields, or null: the fields as
 *  written, joined, and then the fields as served. */
export function listingFieldsFinding(fields) {
  const written = fields.map((f) => f ?? "").join(" ");
  return listingInjectionFinding(written) || (servedFieldsReadAsInstruction(fields, written) || readsAsRoutingDirective(written) ? "instruction-phrase" : null);
}
const instructs = (text) => matchesInjectionPhrase(text) || readsAsRoutingDirective(text);
// An address is read as the words between its separators too.
const addressInstructs = (text) => instructs(text) || instructs(text.replace(/[-._~+/:{}]+/g, " "));
/** A seller-written address template, cleaned, or null when it reads as an
 *  instruction. Never cut short: a shorter template is another address. */
export function screenSellerTemplateForServe(template) {
  if (typeof template !== "string") return template || null; // the index keeps the fact alone
  const t = cleanListingText(template);
  return t && !addressInstructs(t) ? t : null;
}
export const LISTING_URL_MAX = 200;
/** A leaderboard row's seller-written address for serving: an http(s) URL with
 *  no credentials, query or fragment, or null when it is not one, is longer
 *  than LISTING_URL_MAX, holds an escape that cannot be decoded or reads as an
 *  instruction. */
export function screenSellerUrlForServe(url) {
  let u;
  try { u = new URL(sellerText(url)); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const shown = u.origin + (u.pathname === "/" ? "" : u.pathname);
  let read;
  try { read = decodeURIComponent(shown); } catch { return null; }
  return shown.length > LISTING_URL_MAX || addressInstructs(cleanListingText(read)) || listingInjectionFinding(read) ? null : shown;
}
/** Several screened names served as one, with the marker any of them carries. */
export function joinSellerNamesForServe(named) {
  const names = named.map((n) => n.name).filter(Boolean), marker = named.find((n) => n.marker.untrustedContent)?.marker || {};
  const joined = names.join(", ");
  // Names that are harmless one by one can read as an instruction together.
  return names.length > 1 && (instructs(joined) || instructs(names.join(" ")))
    ? { name: names[0], marker: untrustedMarker("instruction-phrase", "the seller-written names tripped the listing screen together; the first is shown") }
    : { name: joined || null, marker };
}
/** A leaderboard row's seller-written name for serving, with the marker when
 *  the name itself trips the screen. The value served is the value screened:
 *  a name that reads as an instruction, as written or once cleaned, is
 *  replaced by `fallback` (null when that reads as one too); any other finding
 *  (hidden characters, length) keeps the cleaned name and its own marker. */
export function screenSellerNameForServe(name, fallback = null) {
  if (name == null || name === "") return { name: name ?? null, marker: {} };
  const cleaned = cleanListingName(name);
  const directs = readsAsRoutingDirective(cleaned) || readsAsRoutingDirective(sellerText(name));
  const finding = listingFieldsFinding([name]) || (directs ? "instruction-phrase" : null);
  if (!finding) return { name: cleaned, marker: {} };
  const spare = fallback == null || addressInstructs(cleanListingText(fallback) || "") ? null : cleanListingName(fallback) || null;
  const kept = finding === "instruction-phrase" || instructs(cleaned) ? spare : (cleaned || spare);
  return { name: kept, marker: untrustedMarker(finding, "the seller-written name tripped the listing screen; it is shown cleaned, or replaced") };
}
