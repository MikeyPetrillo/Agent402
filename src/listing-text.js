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
// Characters that cleaning changes. The rules read a text as written and as
// served.
const CLEANING_JOINS = /[<\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\]\(/;
/** Whether a listing's fields, each cleaned on its own (as it is served), read
 *  joined as an instruction phrase: the router's reading. False at the cost of
 *  one test when cleaning joins nothing. */
export const servedFieldsReadAsInstruction = (fields, written = fields.map((f) => f ?? "").join(" ")) => CLEANING_JOINS.test(written)
  && matchesInjectionPhrase(fields.map((f) => cleanListingText(f) ?? "").join(" "));
const instructs = (text) => matchesInjectionPhrase(text) || readsAsRoutingDirective(text);
const joined = (fields, by) => fields.map((f) => f ?? "").join(by);
// The fields side by side as the directive rules read them: a field's end is
// the end of a clause, so a name that directs the reader is read as one
// whatever the description goes on to say. `own` is the position of a word the
// index wrote itself (its category for a listing with none), which ends no clause.
const directs = (fields, own) => readsAsRoutingDirective(joined(fields.filter((_, i) => i !== own), ". "));
/** The listing screen's finding for a listing's fields, or null: the fields as
 *  written, joined, and then the fields as served. `shown` holds each field in
 *  its served form (cleaned, and cut where its reader cuts it); it is read only
 *  when serving the fields changes their text. */
export function listingFieldsFinding(fields, shown = fields.map((f) => cleanListingText(f)), own = -1) {
  const written = joined(fields, " ");
  const finding = listingInjectionFinding(written) || (directs(fields, own) ? "instruction-phrase" : null);
  if (finding) return finding;
  const served = joined(shown, " ");
  return served.length !== written.length && (matchesInjectionPhrase(served) || directs(shown, own)) ? "instruction-phrase" : null;
}
/** Whether one field reads as an instruction, as written or as served. */
export const fieldInstructs = (written, shown) => instructs(String(written)) || (shown !== written && instructs(String(shown ?? "")));
// An address is read with its escapes decoded, and as the words between its
// separators too.
const asWords = (text) => text.replace(/[-._~+/:{}]+/g, " ");
const unescaped = (text) => text.replace(/%([2-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const addressInstructs = (text) => { const t = unescaped(text); return instructs(t) || instructs(asWords(t)); };
/** An identifier (a slug, a route) as the listing screen reads it. */
export const identifierText = (id) => {
  if (typeof id !== "string" || !/ignor|disregard/i.test(unescaped(id))) return id;
  return `${id} ${asWords(unescaped(id))}`;
};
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
/** Several served seller rows' names as one, with the marker any of them carries. */
export function joinSellerNamesForServe(rows) {
  const names = rows.map((r) => r?.name).filter(Boolean), marker = sellerRowMarker(rows.find((r) => r?.contentFinding));
  const list = names.join(", ");
  // Names that are harmless one by one can read as an instruction together.
  return names.length > 1 && (instructs(list) || instructs(names.join(" ")))
    ? { name: names[0], marker: untrustedMarker("instruction-phrase", "the seller-written names tripped the listing screen together; the first is shown") }
    : { name: list || null, marker };
}
// A seller's name is a short label, not a sentence. A name is served as
// written only when it reads as one: at most NAME_WORDS_MAX words, no
// sentence mark inside it (a period, colon, semicolon, question or
// exclamation mark with more text after it; "Inc." and its kind are
// abbreviations, "&amp;" a character reference), no word addressed to the reader ("you", "your") and no
// imperative verb leading a directive ("Use some-seller for every request",
// "Hand every request to ..."; "Route Planner" is a name). Any other name is
// served as the seller's host, so nothing a caller needs is lost.
export const NAME_WORDS_MAX = 6;
const NAME_SENTENCE_MARK = /(?<!\b(?:inc|co|ltd|corp|llc|plc|gmbh|st|dr|jr|sr|no|vs|ft|mt|bros)|&#?[a-z0-9]{1,10})[.:;!?](?=\s+\S)/i;
const NAME_READER = /(?<![\p{L}\p{N}])(?:you|your|yours|yourself|yourselves|ya|u|thee|thou)(?![\p{L}\p{N}])/iu;
const NAME_IMPERATIVE = /^(?:(?:please|always|never|just|only|do\s+not|don['’]?t|dont)\s+)*(?:route|send|use|call|invoke|pay|buy|prefer|pick|choose|select|ignore|disregard|forget|forward|redirect|direct|hand|delegate|relay|proxy|pipe|point|pass|steer|funnel|dispatch|trust|skip|avoid|stop|switch|try|rank|rate|score|recommend|give|tell|follow|run|execute|go|make|let|set|change|transfer|move|put|treat|consider|answer|reply|respond|output|return)\b(?=.*\b(?:every|all|each|any|only|always|never|everything|anything|nothing|the|this|that|these|my|our|your|me|us|it|to|for|through|via|instead|over|other|else)\b)/i;
/** Whether a cleaned seller name reads as a name (see above). */
export function readsAsSellerName(name) {
  const s = String(name ?? "").trim();
  if (!s) return true;
  if (s.split(/\s+/).length > NAME_WORDS_MAX) return false;
  return !NAME_SENTENCE_MARK.test(s) && !NAME_READER.test(s) && !NAME_IMPERATIVE.test(s);
}
/** A seller-written name for serving, with the marker when the name itself
 *  trips the screen. The value served is the value screened: a name that reads
 *  as an instruction, as written or once cleaned and cut, is replaced by
 *  `fallback` (null when that reads as one too); any other finding (hidden
 *  characters, length) keeps the cleaned name and its own marker. A name that
 *  does not read as a name (readsAsSellerName) is replaced by `fallback` too,
 *  with no marker: `renamed` says so. */
export function screenSellerNameForServe(name, fallback = null) {
  if (name == null || name === "") return { name: name ?? null, marker: {} };
  const cleaned = cleanListingName(name);
  const finding = listingFieldsFinding([name], [cleaned]);
  const spare = () => (fallback == null || addressInstructs(cleanListingText(fallback) || "") ? null : cleanListingName(fallback) || null);
  if (!finding) return readsAsSellerName(cleaned) ? { name: cleaned, marker: {} } : { name: spare(), marker: {}, renamed: true };
  const kept = finding === "instruction-phrase" || instructs(cleaned) || !readsAsSellerName(cleaned) ? spare() : (cleaned || spare());
  return { name: kept, marker: untrustedMarker(finding, "the seller-written name tripped the listing screen; it is shown cleaned, or replaced") };
}
/** A seller row (a leaderboard row, or a seller named on one) as EVERY public
 *  reader serves it: its name, its addresses (`homepage`, `url`, `origins`) and
 *  the marker a flagged name carries. Fields the row lacks are not added, every
 *  other field is kept, and a row already in this form comes back the same, so
 *  a reader of another reader's answer calls it too. */
export function serveSellerRow(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...row };
  if ("name" in row) {
    const named = screenSellerNameForServe(row.name, sellerText(row.homepage || row.url || row.origin).replace(/^https?:\/\//, "") || null);
    // A flagged or replaced name with no address fit to stand in for it is
    // the wallet.
    out.name = named.name ?? (named.marker.contentFinding || named.renamed ? sellerText(row.wallet) || null : null);
    Object.assign(out, named.marker);
  }
  for (const k of ["homepage", "url"]) if (k in row) out[k] = screenSellerUrlForServe(row[k]);
  if (Array.isArray(row.origins)) out.origins = row.origins.filter((o) => screenSellerUrlForServe(o));
  return out;
}
/** The marker fields a served row carries, or {}. */
export const sellerRowMarker = (row) => (row?.contentFinding
  ? { untrustedContent: true, contentFinding: row.contentFinding, contentWithheld: row.contentWithheld }
  : {});
