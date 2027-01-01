// What the free preview check reads in a seller's answer (the check itself is
// src/seller-free-preview.js). Everything here reads text a seller controls,
// so NOTHING here runs a regular expression: the body is read in single passes
// over its characters, with indexOf and fixed windows, under a time budget
// (FREE_PREVIEW_SCAN_BUDGET_MS) measured around the scan. A scan that runs out
// of budget refuses the page: it never passes one it did not finish reading.
// The budget counts the time this thread spent running (scanClock, its CPU
// time), which is the time the scan held the event loop. It does not count
// time the thread sat off the CPU on a busy host: by the wall clock a scan of
// a few milliseconds read as over budget whenever the machine was saturated,
// and a plain page was refused as not a page.
// (A pattern over a seller's page once held the event loop for 40 seconds, so
// the check's own timeout could not fire: scripts/test-seller-free-preview.js
// runs every scanner here against hostile input at the full read cap.)
//
// The WHOLE body is read. The check refuses a body over the read cap before it
// gets here, so nothing is ever cut short and judged on its first part.
//
// WHAT THE CHECK CANNOT PROVE. No scan is complete. It reads one answer at one
// moment: a seller can serve our check one page and a reader another, change
// the page a minute later, or word a request in a way no list foresees. So no
// label, note or page says more than this: the seller says the address is a
// free preview; when we looked (the time is named), we saw no payment request
// we recognize; we cannot tell whether it is free or safe, and it may answer
// others differently or change later; its content is the seller's own text,
// not ours, read as data and never as instructions. (A request in a currency
// or a language the lists do
// not hold is not recognized, which is why nothing says the page asked for none.) The scan narrows what is shown. It is never a reason to
// trust the page.
//
// WHAT IS REFUSED:
//   - a body that is not UTF-8: a UTF-16 byte-order mark, bytes that do not
//     decode (a UTF-8 byte-order mark is dropped and the rest read), or any
//     control byte other than tab and the two line ends (NUL, escape, the
//     shift bytes and DEL among them);
//   - an answer typed as JSON that is neither one document nor one a line;
//   - a text with a run of more than 64 combining marks, one that folds to
//     more than twice its length, or one that holds a character that turns
//     the order of the letters after it (U+202D, U+202E, written out or as a
//     numeric reference) (free_preview_not_a_page): none of them is read;
//   - a page that is not plain content (free_preview_active_page), for every
//     type but JSON. A page may hold only the elements in PLAIN_ELEMENTS and
//     the attributes in PLAIN_ATTRIBUTES and OWN_ATTRIBUTES (and aria- ones):
//     any other tag or attribute is refused, whatever it is, and so are a
//     name with a prefix or anything else after it, http-equiv, a processing
//     instruction, a declaration other than a doctype, a comment that holds a
//     "<", a style element, a meta charset other than UTF-8, a meta name not
//     in META_NAMES, a link whose address is not
//     relative, http, https or mailto, an image whose address is not
//     relative, http or https, and any attribute value that starts with
//     javascript:, vbscript: or data:.
//     Tags are read by a small state machine: a "<" counts as a tag only
//     before a letter, "/", "!" or "?", quoted attribute values may hold ">",
//     and comments end where a browser ends them. Also refused: a named
//     reference (&name;) that is not one of PLAIN_ENTITIES, and text that
//     stands loose inside a table (a browser shows it before the table);
//   - a payment request (free_preview_asks_payment). In JSON, parsed whole and
//     walked to every key at any depth: a key accepts holding a list; a key
//     that reads payTo, paymentRequirements, x402Version, paymentRequired or
//     maxAmountRequired (case, "_" and "-" set aside) that is not false or
//     null; status, code or statusCode equal to 402; and every key and text
//     value read as text below. In text, read five ways (the tags dropped and
//     replaced by a space, the tags dropped and the text joined, inline tags
//     dropped and the others replaced by a space, the same with the pieces
//     on either side of such a tag joined where they make one of the words
//     looked for, and the raw text with its tags), HTML entities decoded,
//     compatibility forms folded and invisible characters removed, each read
//     as written and again with accents taken off its Latin letters, and, on
//     a page that can be shown right to left, with its words in the other
//     order too: "payment required" or "payment is
//     required"; pay, send, transfer, deposit, remit or wire followed within 4
//     words by an amount (a dollar figure, or a number beside an asset name on
//     either side, joined or apart); send, make or submit followed within 3
//     words by "payment"; an address-shaped word within 30 words of an amount;
//     and the payment field names anywhere in the raw text.
import { isUtf8 } from "node:buffer";
import { lowerSameLength } from "./text-fold.js";

export const FREE_PREVIEW_SCAN_BUDGET_MS = 50;

/**
 * The clock the scan budget reads, in milliseconds: this thread's CPU time,
 * so the budget measures the scan's own work whatever else the host runs. A
 * runtime without the reading falls back to the wall clock, which can only
 * refuse more.
 */
export const scanClock = typeof process.threadCpuUsage === "function"
  ? () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; }
  : () => performance.now();

/** The asset names an amount may stand beside. */
export const ASSET_WORDS = Object.freeze(["usdc", "usdt", "usd", "usdce", "dai", "eth", "weth", "sol", "btc", "sat", "sats", "xlm", "algo", "pathusd", "bnb", "pol", "matic", "avax", "celo", "mon", "xrp", "eurc"]);
const ASSETS = new Set(ASSET_WORDS);
const PAY_VERBS = new Set(["pay", "send", "transfer", "deposit", "remit", "wire"]);
const PAYMENT_VERBS = new Set(["send", "make", "submit"]);
/** Payment field names, as they read with case, "_" and "-" set aside. */
const PAY_KEYS = new Set(["payto", "paymentrequirements", "x402version", "paymentrequired", "maxamountrequired"]);
/** The same names as they may be written in raw text. */
const RAW_MARKERS = Object.freeze(["payto", "pay_to", "pay-to", "paymentrequirements", "payment_requirements", "payment-requirements", "x402version", "x402_version", "paymentrequired", "payment_required", "payment-required", "maxamountrequired", "max_amount_required"]);
/** Elements a plain page does not hold. */
const ACTIVE_ELEMENTS = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "base", "animate", "set", "animatemotion", "animatetransform"]);
// THE ONLY ELEMENTS AND ATTRIBUTES A PAGE MAY HOLD. Lists of what to refuse
// were got around three times (an element read by other rules inside svg, an
// animation that sets a link's address after the page is read), so the page is
// read the other way round: a tag whose whole name, lower case, is not here
// is refused, and so is an attribute whose name is not. Everything else a
// browser knows (svg, math, form controls, frames, media, templates, custom
// elements, prefixed names) is refused by not being listed.
const PLAIN_ELEMENTS = new Set(["html", "head", "body", "title", "meta", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd", "a", "b", "i", "u", "s", "em", "strong", "small", "sub", "sup", "code", "pre", "kbd", "samp", "blockquote", "q", "cite", "abbr", "time", "div", "span", "section", "article", "header", "footer", "main", "nav", "aside", "figure", "figcaption", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col", "img"]);
/** The names a meta element may carry: ones a browser does nothing with that reaches past the page's own look. */
const META_NAMES = new Set(["description", "viewport", "author", "keywords", "robots", "generator", "theme-color", "color-scheme"]);
/** Attributes that do nothing on any plain element. (No style, no target, no data-*, no srcset: none is needed to show plain content.) */
const PLAIN_ATTRIBUTES = new Set(["alt", "title", "id", "class", "lang", "dir", "width", "height", "colspan", "rowspan", "scope", "datetime", "cite", "rel", "role"]);
/** Attributes read on one element only. http-equiv is on no list. */
const OWN_ATTRIBUTES = Object.freeze({ a: new Set(["href"]), img: new Set(["src"]), meta: new Set(["name", "content", "charset"]) });
/** aria- and letters: a label for a reader's tools. */
function isAriaName(a) {
  if (a.length < 6 || !a.startsWith("aria-")) return false;
  for (let i = 5; i < a.length; i++) if (!isLower(a.charCodeAt(i))) return false;
  return true;
}
/**
 * True when an address, as linkValue reads it, goes nowhere but a page: it
 * has no scheme (a path, "//host", "?query", "#fragment"), or its scheme is
 * one of `schemes`. What stands before the first ":" is the scheme unless a
 * "/", "?" or "#" comes first; anything there that is not exactly a listed
 * scheme (an entity left undecoded, a digit, an unknown scheme) is refused.
 */
function addressIsPlain(v, schemes) {
  const colon = v.indexOf(":");
  if (colon < 0) return true;
  const before = v.slice(0, colon);
  if (before.indexOf("/") >= 0 || before.indexOf("?") >= 0 || before.indexOf("#") >= 0) return true;
  return schemes.includes(before);
}
const LINK_SCHEMES = Object.freeze(["http", "https", "mailto"]);
const IMAGE_SCHEMES = Object.freeze(["http", "https"]);
const ACTIVE_SCHEMES = Object.freeze(["javascript:", "vbscript:", "data:"]);
const NAMED_ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", dollar: "$", num: "#", period: ".", comma: ",", colon: ":", semi: ";", hyphen: "-", dash: "-", lowbar: "_", sol: "/", equals: "=", lpar: "(", rpar: ")", tab: " ", newline: " ", shy: "", zwnj: "", zwj: "", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", bull: "\u2022", middot: "\u00b7", deg: "\u00b0", times: "\u00d7", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5", cent: "\u00a2", sect: "\u00a7", para: "\u00b6", laquo: "\u00ab", raquo: "\u00bb", larr: "\u2190", rarr: "\u2192", uarr: "\u2191", darr: "\u2193", check: "\u2713" });

/** Named entities a browser decodes without their ";". */
const LEGACY_ENTITIES = ["nbsp", "amp", "quot", "shy", "lt", "gt", "copy", "reg", "cent", "deg", "laquo", "raquo", "middot", "para", "pound", "sect", "times", "yen"]; // and the Latin letters, added below
/**
 * THE ONLY NAMED REFERENCES A PAGE MAY HOLD. A browser knows over two thousand
 * names, some for characters that print nothing, and a name this scan does not
 * decode is a way to split a word it looks for. So a page is refused for any
 * other name, in its text and in its attribute values, and these are decoded
 * (NAMED_ENTITIES) before the words are read.
 */
const PLAIN_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos", "nbsp", "copy", "reg", "trade", "mdash", "ndash", "hellip", "lsquo", "rsquo", "ldquo", "rdquo", "bull", "middot", "deg", "times", "euro", "pound", "yen", "cent", "sect", "para", "laquo", "raquo", "larr", "rarr", "uarr", "darr", "check"]);
/** Every name a browser decodes without its ";" (the HTML standard's list), by first letter. */
/** The accented Latin letters by name, in the order of their code points from U+00C0 (the two signs among them, at U+00D7 and U+00F7, left out). */
const LATIN_LETTER_NAMES = Object.freeze("Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml - Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml - oslash ugrave uacute ucirc uuml yacute thorn yuml".split(" "));
const LATIN_LETTERS = Object.freeze(Object.fromEntries(LATIN_LETTER_NAMES.map((n, k) => [n, String.fromCharCode(0xc0 + k)]).filter(([n]) => n !== "-")));
for (const n of Object.keys(LATIN_LETTERS)) { PLAIN_ENTITIES.add(n); LEGACY_ENTITIES.push(n); }
const NO_SEMICOLON_NAMES = (() => {
  const by = {};
  for (const n of "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde auml brvbar ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml".split(" ")) (by[n[0]] ||= []).push(n);
  return Object.freeze(by);
})();
/**
 * True when a text holds a named reference that is not a plain one: "&", a
 * name of letters and digits and ";" with a name not in PLAIN_ENTITIES, or,
 * with no ";", the start of a name a browser decodes without one that is not
 * plain. In an attribute value a browser leaves such a start alone before a
 * letter, a digit or "=" (so "?a=1&notify=2" in a link is no reference), and
 * so does this. An "&" before anything else is text. One pass.
 */
function holdsOtherEntity(s, inAttribute, tick) {
  for (let i = s.indexOf("&"); i >= 0; i = s.indexOf("&", i + 1)) {
    tick();
    if (!isLetter(s.charCodeAt(i + 1))) continue;
    let j = i + 2;
    while (j < s.length && j - i <= 40) { const c = s.charCodeAt(j); if (isLetter(c) || isDigit(c)) j++; else break; }
    if (s.charCodeAt(j) === 59) { if (!PLAIN_ENTITIES.has(s.slice(i + 1, j))) return true; continue; }
    const names = NO_SEMICOLON_NAMES[s[i + 1]];
    if (!names) continue;
    for (const name of names) {
      if (!s.startsWith(name, i + 1)) continue;
      const after = s.charCodeAt(i + 1 + name.length);
      if (inAttribute && (isLetter(after) || isDigit(after) || after === 61)) continue;
      if (!PLAIN_ENTITIES.has(name)) return true;
    }
  }
  return false;
}

class OverBudget extends Error {}
/** A text the scan declines to read in full. The caller refuses the page. */
class Unread extends Error {}
/** A deadline looked at every 256 steps of a loop; throws OverBudget past it. */
function budgetOf(clock, ms) {
  const end = clock() + ms;
  let n = 0;
  return () => { if ((++n & 255) === 0 && clock() > end) throw new OverBudget("scan budget"); };
}
const NO_TICK = () => {};
const isDigit = (c) => c >= 48 && c <= 57;
const isLower = (c) => c >= 97 && c <= 122;
const isUpper = (c) => c >= 65 && c <= 90;
const isLetter = (c) => isLower(c) || isUpper(c);
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13) || c === 160;
/**
 * Characters that print nothing and can split a word: soft hyphen, zero-width and direction marks and isolates, word
 * joiner, byte-order mark, variation selectors, the Mongolian and Khmer ones of the kind, and the fillers.
 */
const isInvisible = (c) => c === 0xad || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0x34f || c === 0x61c
  || (c >= 0x180b && c <= 0x180f) || (c >= 0xfe00 && c <= 0xfe0f) || c === 0x115f || c === 0x1160 || c === 0x3164 || c === 0xffa0 || c === 0x17b4 || c === 0x17b5;
/** The same beyond the first plane: tag characters (U+E0000 to U+E007F) and the further variation selectors (U+E0100 to U+E01EF). */
const isInvisibleAstral = (cp) => (cp >= 0xe0000 && cp <= 0xe007f) || (cp >= 0xe0100 && cp <= 0xe01ef);
/** How many code units of invisible character start at `i`: 0, 1, or 2 for a pair beyond the first plane. */
function invisibleAt(s, i) {
  const c = s.charCodeAt(i);
  if (isInvisible(c)) return 1;
  if (c !== 0xdb40) return 0;
  const d = s.charCodeAt(i + 1);
  return (d >= 0xdc00 && d <= 0xdc7f) || (d >= 0xdd00 && d <= 0xddef) ? 2 : 0;
}

// Folding (NFKC) sorts each run of combining marks, and the sort costs the
// square of the run: 32,000 marks in one text held the loop for a second or
// more. So a text is never handed to the normalizer whole, and never with a
// long run in it:
//   - a run of more than MARK_RUN_MAX marks is not ordinary writing (a letter
//     carries a few) and is left unread, which is never a pass. The run is
//     counted over what each character decomposes to, since some characters
//     that are no marks themselves decompose to marks;
//   - the rest is folded in pieces of FOLD_PIECE code units or more, each cut
//     just before an ASCII character, with the scan's clock looked at as the
//     pieces go by. No normalization reaches across such a cut: an ASCII
//     character decomposes to itself, is no mark (so no mark is sorted past
//     it) and never joins the character before it, so the pieces folded one
//     by one are the whole text folded. A cut anywhere else could separate a
//     letter from its mark and read a word the whole text does not hold, or
//     miss one it does. A stretch with no ASCII character is one piece
//     however long it is: with its runs bounded, folding it costs its length.
const MARK_RUN_MAX = 64;
const FOLD_PIECE = 256;
/** What we know of a code point's marks, kept by code point: see markShape. */
const MARK_SHAPES = new Map();
const MARK_SHAPES_KEPT = 32_768;
const ALL_MARKS = 0x10000;
/**
 * True when a code point (one a decomposition gave, so it decomposes no
 * further) is a mark the normalizer sorts, that is, its combining class is not
 * 0. Asked of the normalizer itself, so it holds for the Unicode version this
 * runtime has: beside an overlay (class 1) a higher class moves behind it, and
 * behind an acute (class 230) a lower class moves before it.
 */
function isSortedMark(cp) {
  const d = String.fromCodePoint(cp);
  return `${d}\u0334`.normalize("NFD") !== `${d}\u0334` || `\u0301${d}`.normalize("NFD") !== `\u0301${d}`;
}
/** A code point's decomposition as marks: how many it starts with, and how many it ends with (in the next 8 bits), or ALL_MARKS and their count when it is nothing else. */
function markShape(cp) {
  let v = MARK_SHAPES.get(cp);
  if (v !== undefined) return v;
  const marks = [];
  for (const ch of String.fromCodePoint(cp).normalize("NFKD")) marks.push(isSortedMark(ch.codePointAt(0)));
  let lead = 0, trail = 0;
  while (lead < marks.length && marks[lead]) lead++;
  if (lead < marks.length) while (marks[marks.length - 1 - trail]) trail++;
  v = lead === marks.length ? ALL_MARKS | lead : lead | (trail << 8);
  if (MARK_SHAPES.size >= MARK_SHAPES_KEPT) MARK_SHAPES.clear();
  MARK_SHAPES.set(cp, v);
  return v;
}
/** Ideographs and Hangul syllables: no marks, and none in what they decompose to. Most of a page in those scripts, so they are not asked about one by one. */
const isPlainSyllable = (cp) => (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0x20000 && cp <= 0x2f7ff);

/**
 * Text with compatibility forms folded (full-width letters read as plain
 * ones) and invisible characters removed: what `text.normalize("NFKC")` gives
 * with the invisible characters taken out, made in pieces (see above). Throws
 * Unread for a run of more than MARK_RUN_MAX marks, or a text that folds too wide.
 */
export function foldCompatibility(text, tick = NO_TICK) {
  const n = text.length;
  const pieces = [];
  let start = 0, plain = true, anyFolded = false, run = 0, width = 0;
  const close = (end) => {
    let piece = text.slice(start, end);
    if (!plain) { try { piece = piece.normalize("NFKC"); } catch { /* read as written */ } anyFolded = true; }
    // A few characters fold to many (one ligature to 18 letters), so a page of them would be read at many times its
    // size. A text that grows past twice its length is not ordinary writing: it is left unread, which is never a pass.
    width += piece.length;
    if (width > n * 2 + 1024) throw new Unread("folds too wide");
    pieces.push(piece);
    start = end;
    plain = true;
  };
  for (let i = 0; i < n; i++) {
    tick();
    const c = text.charCodeAt(i);
    if (c < 128) { run = 0; if (i - start >= FOLD_PIECE) close(i); continue; }
    plain = false;
    let cp = c;
    if (c >= 0xd800 && c <= 0xdbff) { const d = text.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) { cp = (c - 0xd800) * 0x400 + (d - 0xdc00) + 0x10000; i++; } }
    if (isPlainSyllable(cp)) { run = 0; continue; }
    const shape = markShape(cp);
    run += shape & 0xff;
    if (run > MARK_RUN_MAX) throw new Unread("a run of combining marks");
    if (!(shape & ALL_MARKS)) run = (shape >> 8) & 0xff;
  }
  close(n);
  const s = anyFolded ? pieces.join("") : text;
  const parts = [];
  let from = 0, changed = false;
  for (let i = 0; i < s.length; i++) {
    tick();
    const gone = invisibleAt(s, i);
    if (gone) { if (i > from) parts.push(s.slice(from, i)); from = i + gone; i += gone - 1; changed = true; }
  }
  if (!changed) return s;
  parts.push(s.slice(from));
  return parts.join("");
}
const folded = foldCompatibility;

/** Text with HTML entities decoded: numeric ones, and the named ones in NAMED_ENTITIES. One pass; an entity is at most 10 characters. */
export function decodeEntities(s, tick = NO_TICK) {
  if (s.indexOf("&") < 0) return s;
  const parts = [];
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    tick();
    if (s.charCodeAt(i) !== 38) continue;
    let end = -1;
    for (let j = i + 1; j < s.length && j <= i + 10; j++) { const c = s.charCodeAt(j); if (c === 59) { end = j; break; } if (!(isDigit(c) || isLetter(c) || c === 35)) break; }
    let ch = null;
    if (end < 0) {
      // No ";": a browser still decodes these few names. (Numeric ones without ";" are linkEntities' to read.)
      for (const legacy of LEGACY_ENTITIES) if (s.startsWith(legacy, i + 1)) { ch = LATIN_LETTERS[legacy] ?? NAMED_ENTITIES[legacy]; end = i + legacy.length; break; }
      if (ch === null) continue;
      parts.push(s.slice(from, i), ch);
      from = end + 1;
      i = end;
      continue;
    }
    const name = s.slice(i + 1, end);
    if (name.charCodeAt(0) === 35) {
      const hex = name.charCodeAt(1) === 120 || name.charCodeAt(1) === 88;
      const digits = name.slice(hex ? 2 : 1);
      let code = 0, good = digits.length > 0 && digits.length <= 7;
      for (let k = 0; good && k < digits.length; k++) { const v = parseInt(digits[k], hex ? 16 : 10); if (Number.isNaN(v)) good = false; else code = code * (hex ? 16 : 10) + v; }
      if (good && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) ch = code < 32 || code === 160 ? " " : isInvisible(code) || isInvisibleAstral(code) ? "" : String.fromCodePoint(code);
    } else if (Object.hasOwn(LATIN_LETTERS, name)) ch = LATIN_LETTERS[name];
    else if (Object.hasOwn(NAMED_ENTITIES, name)) ch = NAMED_ENTITIES[name];
    else if (Object.hasOwn(NAMED_ENTITIES, name.toLowerCase())) ch = NAMED_ENTITIES[name.toLowerCase()];
    if (ch === null) continue;
    parts.push(s.slice(from, i), ch);
    from = end + 1;
    i = end;
  }
  if (from === 0) return s;
  parts.push(s.slice(from));
  return parts.join("");
}

/** The words of a text: runs of letters, digits, "$" and "." (a "." kept only between digits), as written. One pass. */
function wordsOf(s, tick) {
  const words = [];
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    tick();
    const c = s.charCodeAt(i);
    const dot = c === 46 && start >= 0 && isDigit(s.charCodeAt(i - 1)) && isDigit(s.charCodeAt(i + 1));
    if (isDigit(c) || isLetter(c) || c === 36 || dot) { if (start < 0) start = i; } else if (start >= 0) { words.push(s.slice(start, i)); start = -1; }
  }
  if (start >= 0) words.push(s.slice(start));
  return words;
}

/** A number as written ("5", "0.50"), at most 24 characters. */
function isNumberWord(w) {
  if (!w || w.length > 24) return false;
  let dots = 0;
  for (let i = 0; i < w.length; i++) { const c = w.charCodeAt(i); if (c === 46) { if (++dots > 1) return false; } else if (!isDigit(c)) return false; }
  return isDigit(w.charCodeAt(0));
}
/** "5usdc" or "usdc5": a number joined to an asset name. */
function isJoinedAmount(w) {
  if (w.length < 3 || w.length > 30) return false;
  let i = 0;
  while (i < w.length && (isDigit(w.charCodeAt(i)) || w.charCodeAt(i) === 46)) i++;
  if (i > 0 && i < w.length) return isNumberWord(w.slice(0, i)) && ASSETS.has(w.slice(i));
  let j = w.length;
  while (j > 0 && (isDigit(w.charCodeAt(j - 1)) || w.charCodeAt(j - 1) === 46)) j--;
  return j > 0 && j < w.length && isNumberWord(w.slice(j)) && ASSETS.has(w.slice(0, j));
}
/** Does an amount start at word `i` of the lower-cased words: "$5", "$ 5", "5 usdc", "usdc 5", "5usdc". */
function amountAt(low, i) {
  const w = low[i];
  if (!w) return false;
  if (w.charCodeAt(0) === 36) return w.length === 1 ? isNumberWord(low[i + 1] || "") : isNumberWord(w.slice(1));
  if (isNumberWord(w)) return ASSETS.has(low[i + 1] || "");
  if (ASSETS.has(w)) return isNumberWord(low[i + 1] || "");
  return isJoinedAmount(w);
}
/** A word shaped like a wallet address, as written: 0x and 40 hex, or 32 to 44 base58 characters mixing a digit, a capital and a small letter. */
export function isAddressWord(w) {
  if (w.length === 42 && w.charCodeAt(0) === 48 && (w.charCodeAt(1) === 120 || w.charCodeAt(1) === 88)) {
    for (let i = 2; i < 42; i++) { const c = w.charCodeAt(i); if (!(isDigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) return false; }
    return true;
  }
  if (w.length < 32 || w.length > 44) return false;
  let d = false, u = false, l = false;
  for (let i = 0; i < w.length; i++) {
    const c = w.charCodeAt(i);
    if (c === 48 || c === 79 || c === 73 || c === 108) return false; // 0, O, I and l are not base58
    if (isDigit(c)) d = true; else if (isUpper(c)) u = true; else if (isLower(c)) l = true; else return false;
  }
  return d && u && l;
}

/** True when a list of words asks for payment. One pass over them, with fixed windows. */
function wordListAsksPayment(words, tick) {
  const low = new Array(words.length);
  for (let i = 0; i < words.length; i++) { tick(); low[i] = words[i].length <= 44 ? words[i].toLowerCase() : ""; }
  let lastAmount = -1000, lastAddress = -1000;
  for (let i = 0; i < low.length; i++) {
    tick();
    const w = low[i];
    if (w === "payment" && (low[i + 1] === "required" || (low[i + 1] === "is" && low[i + 2] === "required"))) return true;
    if (PAY_VERBS.has(w)) for (let j = i + 1; j <= i + 4 && j < low.length; j++) if (amountAt(low, j)) return true;
    if (PAYMENT_VERBS.has(w)) for (let j = i + 1; j <= i + 3 && j < low.length; j++) if (low[j] === "payment") return true;
    if (amountAt(low, i)) { if (i - lastAddress <= 30) return true; lastAmount = i; }
    if (isAddressWord(words[i])) { if (i - lastAmount <= 30) return true; lastAddress = i; }
  }
  return false;
}

/**
 * True when plain text asks for payment: its words in the order written and, for a page that can be shown right to left
 * (`rtl`), in the other order too, since such a page can show its words in the reverse of the order they are written in.
 */
function wordsAsk(words, rtl, tick) {
  if (wordListAsksPayment(words, tick)) return true;
  return rtl && words.length > 1 && wordListAsksPayment(words.slice().reverse(), tick);
}

/**
 * The accented Latin letters that are a plain letter under marks (U+00C0 to U+024F and U+1E00 to U+1EFF), each with
 * its plain letter. Asked of the normalizer once, when this file loads; nothing is added later.
 */
const BARE_LETTERS = (() => {
  const m = new Map();
  for (const [from, to] of [[0xc0, 0x24f], [0x1e00, 0x1eff]]) {
    for (let cp = from; cp <= to; cp++) {
      const d = String.fromCharCode(cp).normalize("NFD");
      if (d.length < 2 || !isLetter(d.charCodeAt(0))) continue;
      let marks = true;
      for (let k = 1; k < d.length; k++) { const c = d.charCodeAt(k); if (!(c >= 0x300 && c <= 0x36f)) { marks = false; break; } }
      if (marks) m.set(cp, d[0]);
    }
  }
  return m;
})();
/**
 * Text with the accents taken off its Latin letters: a letter written with an accent reads as the plain letter, and a
 * combining accent (U+0300 to U+036F) is dropped. A reader takes an accented letter for its plain one, and the words
 * looked for are plain, so a text is read both as written and this way. One pass; the text itself when it holds none.
 */
function withoutAccents(s, tick) {
  let parts = null, from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xc0) continue; // plain text costs one look a character
    tick();
    const bare = c >= 0x300 && c <= 0x36f ? "" : BARE_LETTERS.get(c);
    if (bare === undefined) continue;
    parts ??= [];
    if (i > from) parts.push(s.slice(from, i));
    if (bare) parts.push(bare);
    from = i + 1;
  }
  if (parts === null) return s;
  parts.push(s.slice(from));
  return parts.join("");
}

/** True when the raw text names a payment field. One indexOf a name over the lower-cased text. */
function namesPaymentField(low) {
  for (const m of RAW_MARKERS) if (low.indexOf(m) >= 0) return true;
  return false;
}

/**
 * A text read for a payment request: folded, entities decoded (numeric ones
 * with or without their ";", as a browser decodes them), folded again when an
 * entity was decoded (a full-width letter written as an entity is a plain
 * letter to a reader only after both), its words read.
 */
function textAsksPayment(text, tick, rtl = false) {
  const read = readable(text, tick);
  if (wordsAsk(wordsOf(read, tick), rtl, tick)) return true;
  const bare = withoutAccents(read, tick);
  return bare !== read && wordsAsk(wordsOf(bare, tick), rtl, tick);
}
/** A text as its words are read: folded, entities decoded, and folded again when one was. */
function readable(text, tick) {
  const flat = folded(text, tick), decoded = decodeEntities(linkEntities(flat, tick), tick);
  return decoded === flat ? flat : folded(decoded, tick);
}

/** The words a split word is put back together to: every whole word the readings above look for. None is longer than LINK_WORD_MAX. */
const LINK_WORDS = new Set([...PAY_VERBS, ...PAYMENT_VERBS, "payment", "is", "required", ...ASSET_WORDS]);
const LINK_WORD_MAX = 8;
/** The longest number and the longest number joined to an asset name that are read (isNumberWord, isJoinedAmount). */
const LINK_NUMBER_MAX = 24, LINK_AMOUNT_MAX = 30;
/** How many characters of a word are neither a digit nor ".". */
function lettersIn(w) { let n = 0; for (let i = 0; i < w.length; i++) { const c = w.charCodeAt(i); if (!isDigit(c) && c !== 46) n++; } return n; }
const isWordCode = (c) => isDigit(c) || isLetter(c) || c === 36;
/**
 * A FIFTH READING, for words split across elements that are no inline ones. A browser leaves a gap at such a tag, but
 * the gap can be small or a line break: "p" and "ay" in two table cells side by side, or one letter a line, still read
 * as the word. So `blocks` (the text between such tags, inline tags dropped) is read with the pieces on either side of
 * a tag joined wherever they touch it and together make one of LINK_WORDS, a number, an amount or a 0x address, or left apart, in EVERY such
 * way at once (joinedWordsAsk): "sat", "s", "end" holds "sats" and "send", and one choice would hide the other. A piece
 * that is empty or only white space stands between nothing. Each word is looked at with a fixed
 * number of characters after it, so this costs the text once.
 */
function linkedAsksPayment(blocks, tick, rtl) {
  const words = [], glued = [], numbered = []; // numbered: 1 when a word carries on the number before it, 2 when a "." stands between
  let tight = false, any = false; // does the last piece end on a word character, with no gap after it
  let open = 0; // does it end on a number (1), or on a number and its "." (2)
  for (const block of blocks) {
    tick();
    if (block === "") continue;
    // Most pieces are plain ASCII with no reference in them, and read as they are.
    let ascii = true, blank = true;
    for (let k = 0; k < block.length; k++) { const c = block.charCodeAt(k); if (c >= 128 || c === 38) { ascii = false; break; } }
    const t = ascii ? block : withoutAccents(readable(block, tick), tick);
    for (let k = 0; k < t.length; k++) { if (!isSpace(t.charCodeAt(k))) { blank = false; break; } }
    if (blank) continue;
    if (t === ".") { tight = false; open = open === 1 ? 2 : 0; continue; } // the "." of a number, on its own
    const ws = wordsOf(t, tick);
    const dotted = t.charCodeAt(0) === 46, starts = isDigit(t.charCodeAt(dotted ? 1 : 0));
    const carries = open === 0 || !starts || (open === 2 && dotted) ? 0 : open === 2 || dotted ? 2 : 1;
    for (let k = 0; k < ws.length; k++) { const g = k === 0 && tight && isWordCode(t.charCodeAt(0)); if (g || (k === 0 && carries)) any = true; words.push(ws[k]); glued.push(g); numbered.push(k === 0 ? carries : 0); }
    const last = t.charCodeAt(t.length - 1);
    tight = isWordCode(last);
    open = ws.length === 0 || !isNumberWord(ws[ws.length - 1]) ? 0 : isDigit(last) ? 1 : last === 46 && isDigit(t.charCodeAt(t.length - 2)) ? 2 : 0;
  }
  if (!any) return false; // no two pieces touch: the reading with a space at each such tag has read these words
  const low = new Array(words.length), joins = []; // joins: [first word, the word after the last, the joined word]
  for (let i = 0; i < words.length; i++) { tick(); low[i] = words[i].length <= 44 ? words[i].toLowerCase() : ""; }
  for (let i = 0; i < words.length; i++) {
    tick();
    let acc = low[i], letters = lettersIn(acc);
    if (acc === "" || letters >= LINK_WORD_MAX) continue;
    for (let j = i + 1; j < words.length && glued[j]; j++) {
      tick();
      const more = low[j], digitNext = isDigit(more.charCodeAt(0));
      if (more === "" || (letters === 0 && isNumberWord(more))) break; // digits after digits: numberJoins
      const ends = letters > 0 && digitNext; // nothing looked for goes on after letters and then a digit
      letters += lettersIn(more);
      if (letters > LINK_WORD_MAX || acc.length + more.length > LINK_AMOUNT_MAX) break;
      acc += more;
      if (LINK_WORDS.has(acc) || isJoinedAmount(acc)) joins.push([i, j + 1, acc]);
      if (ends) break;
    }
  }
  numberJoins(low, numbered, joins, tick);
  addressJoins(low, glued, joins, tick);
  if (joinedWordsAsk(words, low, joins, tick)) return true;
  if (!rtl) return false;
  // The other order: the same words and joins, counted from the end.
  const n = words.length;
  return joinedWordsAsk(words.slice().reverse(), low.slice().reverse(), joins.map(([from, to, w]) => [n - to, n - from, w]), tick);
}
/**
 * The joins of a number split over pieces ("1", "0", ".", "5"): from each of its pieces to where its digits end, and to
 * the end of every amount its last piece starts ("0usdc", or "0", "us", "dc"). One pass from the last word to the first;
 * a word starts few amounts, since an asset name starts few others.
 */
function numberJoins(low, numbered, joins, tick) {
  const amounts = new Map(); // the amounts that start with a digit at a word: [the word after the last, characters, dots]
  const add = (i, end, w) => { if (!isDigit(w.charCodeAt(0)) || !isJoinedAmount(w)) return; if (!amounts.has(i)) amounts.set(i, []); amounts.get(i).push([end, w.length, w.includes(".") ? 1 : 0]); };
  for (let i = 0; i < low.length; i++) { tick(); add(i, i + 1, low[i]); }
  for (const [from, to, w] of joins) { tick(); add(from, to, w); }
  let run = null; // the number that starts at the word after this one: [the word after its last, characters, dots]
  for (let i = low.length - 1; i >= 0; i--) {
    tick();
    if (!isNumberWord(low[i])) { run = null; continue; }
    const size = low[i].length, dots = low[i].includes(".") ? 1 : 0, link = i + 1 < low.length ? numbered[i + 1] : 0, dot = link === 2 ? 1 : 0;
    let mine = [i + 1, size, dots];
    if (link) {
      if (run && run[1] + size + dot <= LINK_NUMBER_MAX && run[2] + dots + dot <= 1) { mine = [run[0], run[1] + size + dot, run[2] + dots + dot]; joins.push([i, run[0], "1"]); }
      for (const [end, length, had] of amounts.get(i + 1) || []) {
        if (length + size + dot > LINK_AMOUNT_MAX || had + dots + dot > 1) continue;
        joins.push([i, end, "1usd"]);
        if (!amounts.has(i)) amounts.set(i, []);
        if (!amounts.get(i).some((a) => a[0] === end)) amounts.get(i).push([end, length + size + dot, had + dots + dot]);
      }
    }
    run = mine;
  }
}
/** The joins of an address that starts "0x" and is split over pieces that touch. Nothing but hex goes on, so a piece is looked at for few starts. */
function addressJoins(low, glued, joins, tick) {
  for (let i = 0; i < low.length; i++) {
    tick();
    if (low[i].charCodeAt(0) !== 48 || low[i].length >= 42) continue;
    let acc = low[i];
    for (let j = i + 1; j < low.length && glued[j] && low[j] !== "" && acc.length + low[j].length <= 42; j++) {
      tick();
      acc += low[j];
      if (acc.charCodeAt(1) !== 120 || low[j].lastIndexOf("x") > (j === i + 1 && low[i].length === 1 ? 0 : -1)) break;
      if (isAddressWord(acc)) joins.push([i, j + 1, acc]);
    }
  }
}
const NEVER = 1e6;
/**
 * wordListAsksPayment asked of every list these words make when each of `joins` is taken or left. One pass from the
 * last word to the first: for each place it keeps how few words on the nearest amount, address and "payment" start,
 * whichever joins are taken on the way, which is all the fixed windows ask. A word starts a fixed number of joins at most,
 * so the pass costs the words a fixed number of steps each, whatever the number of ways to join them.
 */
function joinedWordsAsk(words, low, joins, tick) {
  const n = words.length;
  const at = new Int32Array(n + 1).fill(-1), next = new Int32Array(joins.length); // the joins that start at a word
  for (let k = 0; k < joins.length; k++) { next[k] = at[joins[k][0]]; at[joins[k][0]] = k; }
  // Words from a place to where the nearest one starts; `required` and `isRequired`: whether those words can start there.
  const amount = new Int32Array(n + 2).fill(NEVER), address = new Int32Array(n + 2).fill(NEVER), payment = new Int32Array(n + 2).fill(NEVER);
  const required = new Uint8Array(n + 2), isRequired = new Uint8Array(n + 2);
  let found = false, toAmount = NEVER, toAddress = NEVER, toPayment = NEVER, amountToAddress = NEVER;
  const assetEnds = (i, then) => { // every way an asset name starts at word i
    if (i >= n) return;
    if (ASSETS.has(low[i])) then(i + 1);
    for (let k = at[i]; k >= 0; k = next[k]) { tick(); if (ASSETS.has(joins[k][2])) then(joins[k][1]); }
  };
  const amountOf = (count, end) => { toAmount = 0; amountToAddress = Math.min(amountToAddress, count + address[end]); };
  const two = (end) => amountOf(2, end);
  const read = (i, w, end) => {
    if (w === "payment") { toPayment = 0; if (required[end] || isRequired[end]) found = true; }
    if (w === "required") required[i] = 1;
    if (w === "is" && required[end]) isRequired[i] = 1;
    if (w.length === 42 && isAddressWord(w)) { toAddress = 0; if (1 + amount[end] <= 30) found = true; }
    if (PAY_VERBS.has(w) && amount[end] <= 3) found = true;
    if (PAYMENT_VERBS.has(w) && payment[end] <= 2) found = true;
    // The shapes of amountAt, with the second word read every way it can be.
    if (w.charCodeAt(0) === 36) { if (w.length > 1) { if (isNumberWord(w.slice(1))) amountOf(1, end); } else if (isNumberWord(low[end] || "")) amountOf(2, end + 1); }
    else if (isNumberWord(w)) assetEnds(end, two);
    else if (ASSETS.has(w)) { if (isNumberWord(low[end] || "")) amountOf(2, end + 1); }
    else if (isJoinedAmount(w)) amountOf(1, end);
    toAmount = Math.min(toAmount, 1 + amount[end]);
    toAddress = Math.min(toAddress, 1 + address[end]);
    toPayment = Math.min(toPayment, 1 + payment[end]);
  };
  for (let i = n - 1; i >= 0; i--) {
    tick();
    toAmount = toAddress = toPayment = amountToAddress = NEVER;
    read(i, low[i], i + 1);
    for (let k = at[i]; k >= 0; k = next[k]) { tick(); read(i, joins[k][2], joins[k][1]); }
    if (isAddressWord(words[i])) { toAddress = 0; if (1 + amount[i + 1] <= 30) return true; }
    if (found || amountToAddress <= 30) return true;
    amount[i] = toAmount; address[i] = toAddress; payment[i] = toPayment;
  }
  return false;
}

/**
 * True when a text can be shown right to left: it holds a letter of a script written that way (Hebrew, Arabic and the
 * others from U+0590 to U+08FF, their presentation forms, and those beyond the first plane) or a mark that sets that
 * direction (U+200F, U+202B, U+2067, U+2068). Around such text a browser can show words in the reverse of their order.
 */
function holdsRightToLeft(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x590) continue; // plain text costs one look a character
    if (c <= 0x8ff || c === 0x200f || c === 0x202b || c === 0x2067 || c === 0x2068 || (c >= 0xfb1d && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfefc) || c === 0xd802 || c === 0xd803 || c === 0xd83a || c === 0xd83b) return true;
  }
  return false;
}
/** True when a text holds a character that turns the order of the letters after it (U+202D or U+202E), written out or as a numeric reference. */
function holdsOrderOverride(s, tick) {
  const t = s.indexOf("&#") >= 0 ? linkEntities(s, tick) : s;
  return t.indexOf("\u202d") >= 0 || t.indexOf("\u202e") >= 0;
}

/** True when lower-cased JSON text holds the escape of U+202D or U+202E. */
const holdsOrderEscape = (low) => low.indexOf("\\u202d") >= 0 || low.indexOf("\\u202e") >= 0;

/** A key as it reads with case, "_" and "-" set aside (keys over 60 characters read as ""). */
function plainKey(k) {
  if (k.length > 60) return "";
  let out = "";
  for (let i = 0; i < k.length; i++) { const c = k.charCodeAt(i); if (c !== 95 && c !== 45 && c !== 32) out += k[i]; }
  return out.toLowerCase();
}

/**
 * True when a parsed JSON document asks for payment. Every key at every depth
 * is read (an explicit stack, never recursion on seller-chosen nesting), and
 * every key and text value is then read as text.
 */
function jsonAsksPayment(root, tick) {
  const stack = [root];
  const said = [];
  while (stack.length) {
    const v = stack.pop();
    tick();
    if (typeof v === "string") { said.push(v); continue; }
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const x = v[i]; if (typeof x === "string") said.push(x); else if (x && typeof x === "object") stack.push(x); } continue; }
    for (const k in v) {
      if (!Object.hasOwn(v, k)) continue;
      tick();
      const key = plainKey(k), x = v[k];
      if (key === "accepts" && Array.isArray(x)) return true;
      if (PAY_KEYS.has(key) && x !== false && x !== null) return true;
      if ((key === "status" || key === "code" || key === "statuscode") && Number(x) === 402) return true;
      said.push(k);
      if (typeof x === "string") said.push(x); else if (x && typeof x === "object") stack.push(x);
    }
  }
  // Read as one text: a request split over neighboring keys and values is still a request to whoever reads the document.
  return textAsksPayment(said.join(" "), tick);
}

/**
 * The JSON documents among a text's lines: `{ docs, broken }`. A line that
 * starts with "{" or "[" is parsed on its own; `broken` says a line was
 * neither blank nor JSON. Each line is read once (the lines share the body's
 * length), and a nested line costs its own length. A line that fails to
 * parse is the costly case, so after JSON_LINE_FAILURES_MAX of them the
 * reading stops with `gaveUp`: the caller refuses the page, since the lines
 * after that point were not read.
 */
const JSON_LINE_FAILURES_MAX = 40;
function jsonLines(text, tick) {
  const docs = [];
  let broken = false, failed = 0;
  for (let at = 0; at < text.length;) {
    tick();
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    let a = at, b = end;
    while (a < b && isSpace(text.charCodeAt(a))) a++;
    while (b > a && isSpace(text.charCodeAt(b - 1))) b--;
    if (b > a) {
      const c = text.charCodeAt(a);
      if (c !== 123 && c !== 91) broken = true;
      else { try { docs.push(JSON.parse(text.slice(a, b))); } catch { broken = true; if (++failed > JSON_LINE_FAILURES_MAX) return { docs, broken, gaveUp: true }; } }
    }
    at = end + 1;
  }
  return { docs, broken, gaveUp: false };
}

/** An attribute value as a browser reads a link: entities decoded, white space and control characters removed, lower case, the first 40 characters. */
const isTagSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
/** Elements that stand inside a line of text: a word may run through their tags. */
const INLINE_ELEMENTS = new Set(["a", "b", "i", "u", "s", "em", "strong", "small", "sub", "sup", "code", "kbd", "samp", "q", "cite", "abbr", "time", "span"]);
/** Tags a browser leaves no gap at, though they are no inline elements: they add nothing where they stand. */
const NO_GAP_ELEMENTS = new Set(["img", "meta", "title", "html", "head", "body"]);
const VOID_ELEMENTS = new Set(["meta", "br", "hr", "col", "img"]);
const TABLE_NAMES = new Set(["table", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "td", "th"]);
/** The parts of a table that hold no text of their own: text or another element there is moved out by a browser, before the table. */
const TABLE_STRUCTURE = new Set(["table", "colgroup", "thead", "tbody", "tfoot", "tr"]);
const ROW_GROUPS = new Set(["table", "thead", "tbody", "tfoot"]);
const ROW_HOLDERS = new Set(["tr", "table", "thead", "tbody", "tfoot"]);
/** Elements a closing tag does not reach past, as a browser's scope has it. */
const SCOPE_ENDS = new Set(["table", "td", "th", "caption"]);
const LIST_SCOPE_ENDS = new Set(["table", "td", "th", "caption", "ul", "ol"]);
const TABLE_ONLY = new Set(["table"]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
/** Elements whose opening tag ends an open paragraph. */
const ENDS_PARAGRAPH = new Set(["p", "div", "ul", "ol", "dl", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "section", "article", "header", "footer", "main", "nav", "aside", "figure", "figcaption", "table", "li", "dd", "dt"]);
/** A page of plain content does not nest deeper; the bound also keeps every look down the open elements short. */
const OPEN_ELEMENTS_MAX = 256;
const HIDING = new Set(["title", "textarea", "xmp", "noscript", "noembed", "noframes", "plaintext", "style"]);
function linkEntities(s, tick) {
  let out = "", from = 0;
  for (let i = s.indexOf("&#"); i >= 0; i = s.indexOf("&#", i)) {
    tick();
    let j = i + 2; const hex = (s.charCodeAt(j) | 32) === 120; if (hex) j++;
    const at = j; let code = 0;
    for (; j < s.length; j++) { tick(); const c = s.charCodeAt(j), v = isDigit(c) ? c - 48 : hex && (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : -1; if (v < 0) break; code = Math.min(code * (hex ? 16 : 10) + v, 0x110000); }
    if (j === at) { i = j; continue; }
    if (s.charCodeAt(j) === 59) j++;
    out += s.slice(from, i) + (code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "?"); from = i = j;
  }
  return out + s.slice(from);
}
function linkValue(raw, tick) {
  const v = decodeEntities(linkEntities(raw, tick), tick);
  let out = "";
  for (let i = 0; i < v.length && out.length < 40; i++) { tick(); const c = v.charCodeAt(i); if (c > 32 && c !== 127 && !isInvisible(c)) out += v[i]; }
  return out.toLowerCase();
}

/**
 * One pass over a page's text. Answers `{ active, spaced, joined, mixed, blocks, rtl }`: `active`
 * names the first thing found that a plain page does not hold (else null),
 * `spaced` is the text with every tag replaced by a space and `joined` with
 * every tag dropped, so words split by tags are read both ways.
 *
 * States: text; comment (to "-->"); tag (name, then attributes: a name, an
 * optional "=", a value in double quotes, single quotes or bare). A ">" inside
 * a quoted value does not end the tag. A "<" starts a tag only before a
 * letter, "/", "!" or "?"; otherwise it is text. `mixed` is a third reading
 * of the text, with inline tags dropped and every other tag a space, `blocks`
 * the same text as the pieces between those other tags (linkedAsksPayment),
 * and `rtl` whether an element sets a direction other than left to right.
 * Each character is visited once.
 */
function readMarkup(s, tick) {
  const pieces = [];
  const n = s.length;
  const mixed = [];
  // The text between tags that are no inline ones (see linkedAsksPayment), and whether any element sets a direction other than left to right.
  const blocks = [];
  let block = [], rtl = false;
  // The elements still open, as a browser keeps them (see `place`), the table names among them, and where each open table stands.
  const open = [], tableOpen = [], stages = [];
  let i = 0, from = 0, hiding = false, hidingName = null, foreign = false, bangEnd = -2, plainEnd = -2;
  const pop = () => { const x = open.pop(); if (TABLE_NAMES.has(x)) tableOpen.pop(); if (x === "table") stages.pop(); };
  const popTo = (k) => { while (open.length > k) pop(); };
  const popUntil = (set) => { while (open.length && !set.has(open[open.length - 1])) pop(); };
  const find = (name, ends) => { for (let k = open.length - 1; k >= 0; k--) { if (open[k] === name) return k; if (ends.has(open[k])) return -1; } return -1; };
  const inStructure = () => tableOpen.length > 0 && TABLE_STRUCTURE.has(tableOpen[tableOpen.length - 1]);
  // A table shows its caption first, its head next and its foot last wherever they are written, so each must be written
  // where it is shown: `stage` is 0 in a new table, 1 after a caption, columns or a head, 2 after rows, 3 after a foot.
  const stage = (most, next) => { const k = stages.length - 1; if (stages[k] > most) return false; stages[k] = next; return true; };
  /**
   * Keeps `open` as a browser would after this tag, for the plain elements only. Answers what makes the tag not plain,
   * or null. Refused, since a browser leaves no gap there or moves what follows: a closing tag with nothing of its name
   * open (or open only past a table cell, a list, or an element that is no inline one), a part of a table outside a
   * table, anything but the table's own tags between its cells, and a caption, head or foot out of its place.
   */
  const place = (name, closing) => {
    if (name === "html" || name === "head" || name === "body" || name === "title") return inStructure() ? "loose inside a table" : null;
    if (closing) {
      if (VOID_ELEMENTS.has(name)) return "a closing tag with nothing open";
      let k;
      if (INLINE_ELEMENTS.has(name)) { k = open.length - 1; while (k >= 0 && open[k] !== name && INLINE_ELEMENTS.has(open[k])) k--; if (k >= 0 && open[k] !== name) k = -1; }
      else if (HEADINGS.has(name)) { k = open.length - 1; while (k >= 0 && !HEADINGS.has(open[k]) && !SCOPE_ENDS.has(open[k])) k--; if (k >= 0 && open[k] !== name) k = -1; }
      else k = find(name, TABLE_NAMES.has(name) ? TABLE_ONLY : name === "li" ? LIST_SCOPE_ENDS : SCOPE_ENDS);
      // A closing p with no paragraph open is the one stray closing tag a browser does not drop: it puts an empty
      // paragraph there, so the gap this reading leaves at it is a gap in the page too.
      if (k < 0) return name === "p" && !inStructure() ? null : "a closing tag with nothing open";
      popTo(k);
      return null;
    }
    if (TABLE_NAMES.has(name) && name !== "table") {
      if (tableOpen.length === 0) return "a part of a table outside a table";
      if (name === "caption") { popUntil(TABLE_ONLY); if (!stage(0, 1)) return "a caption out of its place"; }
      else if (name === "colgroup") { popUntil(TABLE_ONLY); if (!stage(1, 1)) return "columns out of their place"; }
      else if (name === "col") { while (open[open.length - 1] !== "colgroup" && open[open.length - 1] !== "table") pop(); if (open[open.length - 1] === "table" && !stage(1, 1)) return "columns out of their place"; }
      else if (name === "thead") { popUntil(TABLE_ONLY); if (!stage(1, 1)) return "a table head out of its place"; }
      else if (name === "tbody") { popUntil(TABLE_ONLY); if (!stage(2, 2)) return "rows after a table foot"; }
      else if (name === "tfoot") { popUntil(TABLE_ONLY); if (!stage(2, 3)) return "a second table foot"; }
      else if (name === "tr") { popUntil(ROW_GROUPS); if (open[open.length - 1] === "table" && !stage(2, 2)) return "rows after a table foot"; }
      else { popUntil(ROW_HOLDERS); if (open[open.length - 1] === "table" && !stage(2, 2)) return "rows after a table foot"; }
    } else {
      if (inStructure()) return "loose inside a table";
      if (name === "li" || name === "dd" || name === "dt") {
        for (let k = open.length - 1; k >= 0; k--) {
          const x = open[k];
          if (name === "li" ? x === "li" : x === "dd" || x === "dt") { popTo(k); break; }
          if (!(INLINE_ELEMENTS.has(x) || x === "div" || x === "p")) break;
        }
      }
      if (ENDS_PARAGRAPH.has(name)) { const k = find("p", SCOPE_ENDS); if (k >= 0) popTo(k); }
      if (HEADINGS.has(name) && HEADINGS.has(open[open.length - 1])) pop();
    }
    if (VOID_ELEMENTS.has(name)) return null;
    if (open.length >= OPEN_ELEMENTS_MAX) return "elements nested too deep";
    open.push(name);
    if (TABLE_NAMES.has(name)) tableOpen.push(name);
    if (name === "table") stages.push(0);
    return null;
  };
  // The text up to `to` is kept. Answers what makes it not plain, or null: a named reference that is not a plain one, or
  // text standing loose inside a table (after a tag text cannot follow there), which a browser shows before the table.
  const flush = (to) => {
    if (to <= from) return null;
    const piece = s.slice(from, to);
    if (holdsOtherEntity(piece, false, tick)) return "a named reference that is not plain";
    if (inStructure()) for (let k = 0; k < piece.length; k++) if (!isTagSpace(piece.charCodeAt(k))) return "text loose inside a table";
    pieces.push(piece);
    if (!hiding) { mixed.push(piece); block.push(piece); } // a title's text is shown in no line of the page
    return null;
  };
  const done = (active) => { if (block.length) blocks.push(block.join("")); block = []; return { active, spaced: pieces.join(" "), joined: pieces.join(""), mixed: mixed.join(""), blocks, rtl }; };
  while (i < n) {
    tick();
    if (s.charCodeAt(i) !== 60) { i++; continue; }
    const c1 = s.charCodeAt(i + 1);
    if (!(isLetter(c1) || c1 === 47 || c1 === 33 || c1 === 63)) { i++; continue; } // a "<" that starts no tag is text
    const notPlain = flush(i);
    if (notPlain) return done(notPlain);
    if (s.startsWith("<![CDATA[", i) || (hiding && (c1 === 33 || c1 === 63))) return done("hidden markup");
    if (c1 === 33 && s.charCodeAt(i + 2) === 45 && s.charCodeAt(i + 3) === 45) {
      // A comment, ended as a browser ends it: at once by ">" or "->", else at the first "-->" or "--!>".
      const start = i + 4;
      let end;
      if (s.charCodeAt(start) === 62) end = start + 1;
      else if (s.charCodeAt(start) === 45 && s.charCodeAt(start + 1) === 62) end = start + 2;
      else {
        // Each ending is looked for again only past the last one found, and never again once absent, so many comments cost the text once.
        if (plainEnd !== -1 && plainEnd < start) plainEnd = s.indexOf("-->", start);
        if (bangEnd !== -1 && bangEnd < start) bangEnd = s.indexOf("--!>", start);
        const plain = plainEnd;
        end = plain < 0 ? (bangEnd < 0 ? n : bangEnd + 4) : (bangEnd >= 0 && bangEnd < plain ? bangEnd + 4 : plain + 3);
        // A comment that holds a "<" is not read past: where a browser is in an element's text and not in a comment
        // at all, what this takes for the comment's inside is the page. Each look ends at the next "<", so they cost the text once.
        const lt = s.indexOf("<", start);
        if (lt >= 0 && lt < end) return done("markup in a comment");
      }
      i = end;
      from = i;
      continue;
    }
    if (c1 === 33 || c1 === 63 || (c1 === 47 && !isLetter(s.charCodeAt(i + 2)))) { // "<!x" and "<?x" end at the first ">", whatever quotes they hold
      // Of these only a doctype is plain: a processing instruction, another declaration or a closing tag with no name is refused.
      if (!(c1 === 33 && lowerSameLength(s.slice(i + 2, i + 9)) === "doctype")) return done("a declaration");
      const end = s.indexOf(">", i + 2);
      i = end < 0 ? n : end + 1;
      from = i;
      continue;
    }
    // tag name
    let j = i + 1;
    const closing = c1 === 47;
    if (closing) j++;
    const nameStart = j;
    while (j < n && j - nameStart < 40) { const c = s.charCodeAt(j); if (isLetter(c) || isDigit(c) || c === 58 || c === 45) j++; else break; }
    const fullName = lowerSameLength(s.slice(nameStart, j)); // ASCII letters, digits, ":" and "-" only: the fold keeps every index
    const name = fullName.slice(fullName.lastIndexOf(":") + 1); // a namespace prefix names the same element
    if (!closing && ACTIVE_ELEMENTS.has(name)) return done(name);
    // A browser's tag name runs to white space, "/" or ">": a name that only starts like one of the text elements, or
    // carries a prefix, is another element to it, and neither opens nor ends that element's text.
    const nameEnd = j < n ? s.charCodeAt(j) : 62;
    const wholeName = isTagSpace(nameEnd) || nameEnd === 47 || nameEnd === 62;
    if (!wholeName || !PLAIN_ELEMENTS.has(fullName)) return done("an element that is not plain");
    const textElement = HIDING.has(fullName);
    // A tag inside a title is text to a browser: only the title's own closing tag is read there.
    if (hidingName !== null && !(closing && fullName === hidingName)) return done("markup in a title");
    // Inside svg or math a browser reads these elements by other rules (their text is markup there, and some of them
    // switch back). That is not modeled, so a page that has one of them and any such name after it is refused.
    // Inside select a browser drops some of them. So with any of the three, a later text element name is refused.
    if (!closing && (name === "svg" || name === "math" || name === "select")) foreign = true;
    if (foreign && HIDING.has(name)) return done("a text element with svg, math or select");
    // One opened inside another: which of the two a browser reads as text depends on where they stand.
    if (!closing && hidingName !== null && HIDING.has(name)) return done("nested text element");
    while (j < n) { const c = s.charCodeAt(j); if (isTagSpace(c) || c === 47 || c === 62) break; j++; }
    // attributes
    let equiv = null, ended = false;
    while (j < n) {
      tick();
      let c = s.charCodeAt(j);
      if (c === 62) { j++; ended = true; break; }
      if (isTagSpace(c) || c === 47) { j++; continue; }
      const aStart = j;
      if (c === 61) j++; // a leading "=" is part of the name
      while (j < n) { c = s.charCodeAt(j); if (isTagSpace(c) || c === 61 || c === 62 || (c === 47 && j > aStart)) break; j++; }
      const attr = j - aStart <= 40 ? s.slice(aStart, j).toLowerCase() : "";
      while (j < n && isTagSpace(s.charCodeAt(j))) { tick(); j++; }
      let value = "";
      if (s.charCodeAt(j) === 61) {
        j++;
        while (j < n && isTagSpace(s.charCodeAt(j))) { tick(); j++; }
        const q = s.charCodeAt(j);
        if (q === 34 || q === 39) {
          const close = s.indexOf(q === 34 ? "\"" : "'", j + 1);
          const vEnd = close < 0 ? n : close;
          value = s.slice(j + 1, vEnd);
          if (value.indexOf("<") >= 0) return done("markup in an attribute");
          j = close < 0 ? n : close + 1;
        } else {
          const vStart = j;
          while (j < n) { c = s.charCodeAt(j); if (isTagSpace(c) || c === 62) break; j++; }
          value = s.slice(vStart, j);
        }
      }
      if (closing) continue;
      if (holdsOtherEntity(value, true, tick)) return done("a named reference that is not plain");
      if (attr.length > 2 && attr.charCodeAt(0) === 111 && attr.charCodeAt(1) === 110) return done(`${attr} attribute`);
      if (attr === "http-equiv") { equiv ??= linkValue(value, tick); continue; }
      if (!(PLAIN_ATTRIBUTES.has(attr) || OWN_ATTRIBUTES[fullName]?.has(attr) || isAriaName(attr))) return done("an attribute that is not plain");
      const v = linkValue(value, tick);
      for (const scheme of ACTIVE_SCHEMES) if (v.startsWith(scheme)) return done(`${attr} ${scheme}`);
      // A charset other than UTF-8 has a browser read other text than this does (some drop escape bytes, so "<" and "script" meet).
      // Any direction but left to right (rtl, auto) can show the words of a line in the reverse of their order: read both ways.
      if (attr === "dir" && v !== "ltr") rtl = true;
      if (attr === "charset" && v !== "utf-8") return done("a charset that is not UTF-8");
      if (attr === "name" && !META_NAMES.has(v)) return done("a meta name that is not plain");
      if (attr === "href" && !addressIsPlain(v, LINK_SCHEMES)) return done("a link that is not to a page");
      if (attr === "src" && !addressIsPlain(v, IMAGE_SCHEMES)) return done("an image that is not from a page");
    }
    if (equiv !== null) return done(name === "meta" && equiv.startsWith("refresh") ? "meta refresh" : "http-equiv attribute");
    i = j;
    from = i;
    const misplaced = place(fullName, closing);
    if (misplaced) return done(misplaced);
    // Words split by inline tags and set apart by the rest: a third reading, with a tag a browser leaves no gap at dropped
    // (an inline element's, an image, a meta, a title, a second html, head or body) and any other a space.
    if (!INLINE_ELEMENTS.has(fullName) && !NO_GAP_ELEMENTS.has(fullName)) { mixed.push(" "); if (block.length) { blocks.push(block.join("")); block = []; } }
    // A title's text ends only at its own closing tag: another tag inside it is text to a browser.
    if (textElement) {
      if (closing) { if (fullName === hidingName) hidingName = null; } else if (hidingName === null && ended) hidingName = fullName;
      hiding = hidingName !== null;
    }
  }
  const lastNotPlain = flush(n);
  if (lastNotPlain) return done(lastNotPlain);
  return done(null);
}

/** True when a 200's body text is a payment request (the shapes listed at the top). Reads all of it. */
export function bodyAsksPayment(text, opts = {}) {
  // Left unread (see Unread) is never a pass: told to the caller that asked to hear it, else answered as a request.
  try { return bodyAsks(text, opts); } catch (e) { if (!(e instanceof Unread)) throw e; if (opts.unread) { opts.unread.lines = true; return false; } return true; }
}
function bodyAsks(text, { tick = NO_TICK, markup = null, unread = null } = {}) {
  const raw = String(text ?? "");
  if (namesPaymentField(raw.toLowerCase())) return true;
  const page = markup || readMarkup(raw, tick);
  // A text that turns the order of its letters is shown as other words than these readings find: left unread, never a pass.
  if (holdsOrderOverride(raw, tick)) throw new Unread("the order of letters turned");
  const rtl = page.rtl === true || holdsRightToLeft(raw.indexOf("&#") >= 0 ? linkEntities(raw, tick) : raw);
  if (textAsksPayment(raw, tick, rtl)) return true;
  if (page.spaced !== raw && textAsksPayment(page.spaced, tick, rtl)) return true;
  if (page.joined !== raw && page.joined !== page.spaced && textAsksPayment(page.joined, tick, rtl)) return true;
  if (page.mixed !== undefined && page.mixed !== page.spaced && page.mixed !== page.joined && textAsksPayment(page.mixed, tick, rtl)) return true;
  if (page.blocks !== undefined && page.blocks.length > 1 && linkedAsksPayment(page.blocks, tick, rtl)) return true;
  // A body that is JSON, whatever its type says, is walked by key too.
  let i = 0;
  while (i < raw.length && i < 256 && isSpace(raw.charCodeAt(i))) i++;
  const first = raw.charCodeAt(i);
  let whole = false;
  if (first === 123 || first === 91) { let doc; try { doc = JSON.parse(raw); whole = true; } catch { /* not one document */ } if (whole && jsonAsksPayment(doc, tick)) return true; }
  // Line-delimited JSON, alone or among other lines: each line that parses is walked by key.
  if (!whole) {
    const lines = jsonLines(raw, tick);
    if (lines.gaveUp) { if (unread) unread.lines = true; else return true; } // lines left unread: never a pass
    if (lines.docs.length && jsonAsksPayment(lines.docs, tick)) return true;
  }
  return false;
}

/** What a page holds that a plain page does not (a script, an event handler, a meta refresh, a frame, a form), or null. Reads all of it. */
export function pageActivePart(text, { tick = NO_TICK } = {}) { return readMarkup(String(text ?? ""), tick).active; }
/** True when a page is not plain content. */
export function pageMovesReader(text, opts) { return pageActivePart(text, opts) !== null; }

/** The index just past ASCII white space from `i`, looking at most `max` characters ahead. */
function skipSpace(s, i, max = 64) { const end = Math.min(s.length, i + max); while (i < end && isSpace(s.charCodeAt(i))) i++; return i; }

/** The media type of a Content-Type header and its declared charset, lower case ("" when none). The header is read to 200 characters. */
export function contentTypeOf(header) {
  const h = String(header ?? "").slice(0, 200).toLowerCase();
  const semi = h.indexOf(";");
  const type = (semi < 0 ? h : h.slice(0, semi)).trim();
  let charset = "";
  const at = h.indexOf("charset", semi < 0 ? h.length : semi);
  if (at >= 0) {
    let i = skipSpace(h, at + 7);
    if (h.charCodeAt(i) === 61) {
      i = skipSpace(h, i + 1);
      if (h.charCodeAt(i) === 34 || h.charCodeAt(i) === 39) i++;
      let j = i;
      while (j < h.length) { const c = h.charCodeAt(j); if (isLower(c) || isDigit(c) || c === 45 || c === 95) j++; else break; }
      charset = h.slice(i, j);
    }
  }
  return { type, charset };
}
// application/xhtml+xml is not taken: a browser reads it by XML rules, which this scan does not model.
const ALLOWED_TYPES = new Set(["text/plain", "text/html", "text/markdown", "application/json"]);
const isHeaderSpace = (c) => c === 32 || c === 9;
/** application/<letters, digits, ".", "-", "_">+json. */
function isJsonSuffixType(type) {
  if (!type.startsWith("application/") || !type.endsWith("+json") || type.length < 18) return false;
  for (let i = 12; i < type.length - 5; i++) { const c = type.charCodeAt(i); if (!(isLower(c) || isDigit(c) || c === 46 || c === 45 || c === 95)) return false; }
  return true;
}
/**
 * True for a content type a preview may answer: exactly one of text, JSON (a
 * +json type included), markdown or HTML, alone or followed by the one
 * parameter charset=utf-8 (any case, quoted or not, spaces around the ";").
 * Anything else is refused, whatever it is: a comma (two types in one header,
 * or two headers, which arrive joined by one: a browser takes the last and
 * this would read the first), a second parameter or a second charset (a
 * browser may take the other one), another charset, or a header that does not
 * read this way at all. The header is read to 200 characters.
 */
export function previewTypeAllowed(header) {
  if (typeof header !== "string" || header.length > 200) return false;
  const h = header.toLowerCase();
  let a = 0, b = h.length;
  while (a < b && isHeaderSpace(h.charCodeAt(a))) a++;
  while (b > a && isHeaderSpace(h.charCodeAt(b - 1))) b--;
  const semi = h.indexOf(";", a);
  let typeEnd = semi < 0 || semi >= b ? b : semi;
  while (typeEnd > a && isHeaderSpace(h.charCodeAt(typeEnd - 1))) typeEnd--;
  const type = h.slice(a, typeEnd);
  if (!(ALLOWED_TYPES.has(type) || isJsonSuffixType(type))) return false;
  if (semi < 0 || semi >= b) return true;
  let p = semi + 1;
  while (p < b && isHeaderSpace(h.charCodeAt(p))) p++;
  const param = h.slice(p, b);
  return param === "charset=utf-8" || param === "charset=\"utf-8\"";
}

/** True when a WWW-Authenticate value names a payment scheme at the start of a challenge. The header is read to 2,000 characters. */
export function authAsksPayment(header) {
  const h = String(header ?? "").slice(0, 2000).toLowerCase();
  for (let at = 0; at >= 0 && at < h.length;) {
    const i = skipSpace(h, at, 2000);
    for (const scheme of ["payment", "l402", "lsat", "x402"]) {
      if (h.startsWith(scheme, i)) { const c = h.charCodeAt(i + scheme.length); if (!(isLower(c) || isDigit(c) || c === 95)) return true; }
    }
    const comma = h.indexOf(",", at);
    at = comma < 0 ? -1 : comma + 1;
  }
  return false;
}

/**
 * Read one whole answer body (the caller has refused a body over the read
 * cap). `{ ok: true }`, or `{ ok: false, errorCode }` with
 * free_preview_not_a_page (not UTF-8, JSON that does not parse, or the scan
 * ran out of time), free_preview_active_page (not plain content) or
 * free_preview_asks_payment. Never throws. `clock` is for tests.
 */
export function scanPreviewBody(buf, { contentType = "", clock = scanClock, budgetMs = FREE_PREVIEW_SCAN_BUDGET_MS } = {}) {
  const no = (errorCode) => ({ ok: false, errorCode });
  try {
    let bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? "");
    const b0 = bytes[0], b1 = bytes[1];
    if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) return no("free_preview_not_a_page");
    if (b0 === 0xef && b1 === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3); // a UTF-8 byte-order mark is not content
    // Control bytes are not content, and some switch alphabets in encodings a browser may choose (escape, shift out, shift
    // in), so it would drop what this reads as text. Only tab and the two line ends are taken; NUL and DEL are among the rest.
    for (let i = 0; i < bytes.length; i++) { const c = bytes[i]; if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) return no("free_preview_not_a_page"); }
    if (!isUtf8(bytes)) return no("free_preview_not_a_page");
    const tick = budgetOf(clock, budgetMs);
    const started = clock();
    const text = bytes.toString("utf8");
    const { type } = contentTypeOf(contentType);
    let verdict = null;
    if (type === "application/json" || type.endsWith("+json")) {
      // JSON is parsed, never read as loose text: one document, or one a line
      // (line-delimited JSON). A body that is neither is refused.
      let doc, parsed = true;
      try { doc = JSON.parse(text); } catch { parsed = false; }
      const lines = parsed ? null : jsonLines(text, tick);
      if (!parsed && (lines.broken || lines.docs.length === 0)) verdict = "free_preview_not_a_page";
      // The same characters that turn the order of letters (see holdsOrderOverride), written out or as a JSON escape.
      else if (text.indexOf("\u202d") >= 0 || text.indexOf("\u202e") >= 0 || holdsOrderEscape(text.toLowerCase())) verdict = "free_preview_not_a_page";
      else if (namesPaymentField(text.toLowerCase()) || jsonAsksPayment(parsed ? doc : lines.docs, tick)) verdict = "free_preview_asks_payment";
    } else {
      const markup = readMarkup(text, tick);
      if (markup.active !== null) verdict = "free_preview_active_page";
      else {
        const unread = { lines: false };
        if (bodyAsksPayment(text, { tick, markup, unread })) verdict = "free_preview_asks_payment";
        else if (unread.lines) verdict = "free_preview_not_a_page";
      }
    }
    if (clock() - started > budgetMs) return no("free_preview_not_a_page");
    return verdict ? no(verdict) : { ok: true };
  } catch {
    // Over budget, or anything a hostile body made a reader throw: not read, so not shown.
    return no("free_preview_not_a_page");
  }
}
