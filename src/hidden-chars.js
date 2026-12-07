// Hidden characters: code points that render as nothing (or as a glyph change
// nobody notices) and so can carry text a reader never sees. One scan, shared
// by the listing-injection screen (src/x402-index.js) and the repo check on
// the instruction files (scripts/test-hidden-chars.js), so the two never
// disagree about what counts as hidden.
//
// Kinds:
//   tag                 U+E0000..U+E007F, the TAG block. U+E0020..U+E007E is a
//                       hidden copy of printable ASCII; decodeTagCharacters()
//                       turns it back into the text it spells.
//   zero-width          U+200B..U+200D, U+2060..U+2064, U+FEFF, U+180E,
//                       U+FFF9..U+FFFB
//   bidi                U+202A..U+202E, U+2066..U+2069 (embedding, override and
//                       isolate controls; they reorder the text that follows),
//                       and the direction marks U+200E, U+200F and U+061C
//   variation-selector  U+FE00..U+FE0F, U+E0100..U+E01EF (256 selectors, enough
//                       to carry one byte each after a single visible base), and
//                       the Mongolian free variation selectors U+180B..U+180D,
//                       U+180F
//   soft-hyphen         U+00AD
//   default-ignorable   every other Default_Ignorable_Code_Point (the Unicode
//                       property, read from the runtime's own Unicode data by
//                       \p{Default_Ignorable_Code_Point}, so a code point the
//                       standard adds is covered with no list to edit): the
//                       combining grapheme joiner, the Hangul fillers, the
//                       Khmer inherent vowels, the deprecated format controls
//                       U+206A..U+206F, the shorthand and musical format
//                       controls, and the reserved ones
//
// What is allowed, because real text needs it:
//   - a zero-width joiner between two pictographs (family, flag and profession
//     emoji), looking through a presentation selector, skin tone or keycap mark;
//   - U+200C / U+200D between letters of a script that joins with them
//     (Arabic, the Indic scripts, Khmer, Tibetan, Mongolian, Myanmar);
//   - one presentation selector (U+FE0E / U+FE0F) right after an emoji base,
//     keycap digits included; one other selector right after a Han, Mongolian,
//     Myanmar or math base (ideographic and math variation sequences); one
//     Mongolian free variation selector right after a Mongolian letter;
//   - a TAG run spelling a subdivision flag: the waving black flag followed by
//     up to six tag letters or digits and the cancel tag;
//   - a direction mark (U+200E, U+200F, U+061C) anywhere but inside a word:
//     mixed-direction text puts one beside a space, a digit or punctuation,
//     never between two letters (the nearest characters on each side that are
//     not themselves default-ignorable are read, so a run of marks is read as
//     one);
//   - a Hangul choseong filler (U+115F) right before a jungseong, and a
//     jungseong filler (U+1160) right after a choseong: the conjoining jamo
//     spelling of a syllable with no initial or no vowel (the two fillers side
//     by side, or a filler beside a Latin letter, are hidden text; the
//     compatibility fillers U+3164 and U+FFA0 stand alone and are always
//     hidden text);
//   - the combining grapheme joiner (U+034F) before a combining mark;
//   - a Khmer inherent vowel (U+17B4, U+17B5) right after another Khmer
//     character; a shorthand format control (U+1BCA0..U+1BCA3) between two
//     Duployan letters; a musical format control (U+1D173..U+1D17A) next to a
//     musical symbol that is not one.
// A second selector on the same base, a joiner next to a Latin letter, a
// direction mark or filler inside a Latin word, any other bidi control, any
// other default-ignorable code point and any other TAG character are hidden
// text.

// Every default-ignorable code point (the TAG block, the variation selectors
// and the zero-width and bidi controls among them) and the interlinear
// annotation controls, which render as nothing but are not in the property.
const QUICK = /[\p{Default_Ignorable_Code_Point}\ufff9-\ufffb]/u;
const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

const PICTOGRAPH = /^[\p{Extended_Pictographic}♀♂⚕⚖✈❤⬛⬜]$/u;
const EMOJI_BASE = /^[\p{Emoji}\p{Extended_Pictographic}]$/u;
const VARIANT_BASE = /^[\p{Script=Han}\p{Script=Mongolian}\p{Script=Myanmar}\p{Sm}]$/u;
const JOINER_SCRIPT = /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Tibetan}\p{Script=Mongolian}]$/u;
// Marks that sit between a pictograph and the joiner that follows it.
const EMOJI_TRAILER = /^[︎️⃣\u{1f3fb}-\u{1f3ff}]$/u;

const BLACK_FLAG = 0x1f3f4;
const TAG_LO = 0xe0000, TAG_HI = 0xe007f, TAG_CANCEL = 0xe007f;
const isTag = (cp) => cp >= TAG_LO && cp <= TAG_HI;
const isTagAlnum = (cp) => (cp >= 0xe0061 && cp <= 0xe007a) || (cp >= 0xe0030 && cp <= 0xe0039);
const isVS = (cp) => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
const isPresentationVS = (cp) => cp === 0xfe0e || cp === 0xfe0f;

export const hex = (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

const isDirectionMark = (cp) => cp === 0x200e || cp === 0x200f || cp === 0x61c;
const isMongolianFVS = (cp) => (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f;
const isChoseong = (cp) => (cp >= 0x1100 && cp <= 0x115e) || (cp >= 0xa960 && cp <= 0xa97c);
const isJungseong = (cp) => (cp >= 0x1161 && cp <= 0x11a7) || (cp >= 0xd7b0 && cp <= 0xd7c6);
const isDuployan = (cp) => cp >= 0x1bc00 && cp <= 0x1bc9f;
const isMusicFormat = (cp) => cp >= 0x1d173 && cp <= 0x1d17a;
const isMusicSymbol = (cp) => cp >= 0x1d100 && cp <= 0x1d1ff && !isMusicFormat(cp);
const WORDISH = /^[\p{L}\p{M}]$/u;
const KHMER = /^\p{Script=Khmer}$/u;
const MONGOLIAN = /^\p{Script=Mongolian}$/u;
const MARK = /^\p{M}$/u;

function kindOf(cp, ch) {
  if (cp < 0xad) return null;
  if (isTag(cp)) return "tag";
  if (cp === 0xad) return "soft-hyphen";
  if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || isDirectionMark(cp)) return "bidi";
  if (isVS(cp) || isMongolianFVS(cp)) return "variation-selector";
  if ((cp >= 0x200b && cp <= 0x200d) || (cp >= 0x2060 && cp <= 0x2064) || cp === 0xfeff || cp === 0x180e || (cp >= 0xfff9 && cp <= 0xfffb)) return "zero-width";
  if (IGNORABLE.test(ch)) return "default-ignorable";
  return null;
}

/** The TAG block spells printable ASCII at U+E0020..U+E007E. This reads it back
 *  as that ASCII, and drops the other tag code points (language tag, cancel),
 *  so a text screen sees the words the tags hide. Everything else is unchanged. */
export function decodeTagCharacters(text) {
  const s = String(text || "");
  if (!/[\u{e0000}-\u{e007f}]/u.test(s)) return s;
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (!isTag(cp)) { out += ch; continue; }
    if (cp >= 0xe0020 && cp <= 0xe007e) out += String.fromCodePoint(cp - TAG_LO);
  }
  return out;
}

/** Every hidden character in `text` that no allowance covers, in order:
 *  `{ index, cp, hex, kind }`, with `index` the UTF-16 offset into the string. */
export function hiddenCharacters(text) {
  const s = String(text || "");
  if (!QUICK.test(s)) return [];
  const chars = Array.from(s);
  const cps = chars.map((c) => c.codePointAt(0));
  const found = [];
  let index = 0;
  for (let i = 0; i < chars.length; i++, index += chars[i - 1].length) {
    const cp = cps[i];
    const kind = kindOf(cp, chars[i]);
    if (!kind) continue;
    if (kind === "tag") {
      // The subdivision-flag sequence: black flag, 1..6 tag letters/digits, cancel.
      if (i > 0 && cps[i - 1] === BLACK_FLAG && isTagAlnum(cp)) {
        let j = i;
        while (j < cps.length && isTagAlnum(cps[j]) && j - i < 6) j++;
        if (j < cps.length && cps[j] === TAG_CANCEL) {
          // Skip the whole run (the loop's own increment steps past the cancel).
          for (let k = i; k < j; k++) index += chars[k].length;
          i = j;
          continue;
        }
      }
      found.push({ index, cp, hex: hex(cp), kind });
      continue;
    }
    if (isMongolianFVS(cp)) {
      if (i > 0 && MONGOLIAN.test(chars[i - 1]) && !isMongolianFVS(cps[i - 1])) continue;
      found.push({ index, cp, hex: hex(cp), kind });
      continue;
    }
    if (kind === "variation-selector") {
      const prev = i > 0 ? chars[i - 1] : "";
      const prevCp = i > 0 ? cps[i - 1] : -1;
      if (prev && !isVS(prevCp)) {
        if (isPresentationVS(cp) ? EMOJI_BASE.test(prev) : VARIANT_BASE.test(prev)) continue;
      }
      found.push({ index, cp, hex: hex(cp), kind });
      continue;
    }
    if (cp === 0x200d || cp === 0x200c) {
      const next = i + 1 < chars.length ? chars[i + 1] : "";
      if (cp === 0x200d) {
        let p = i - 1;
        while (p >= 0 && EMOJI_TRAILER.test(chars[p])) p--;
        if (p >= 0 && PICTOGRAPH.test(chars[p]) && PICTOGRAPH.test(next)) continue;
      }
      const prev = i > 0 ? chars[i - 1] : "";
      if (JOINER_SCRIPT.test(prev) && JOINER_SCRIPT.test(next)) continue;
    }
    if (allowedInContext(cp, chars, cps, i)) continue;
    found.push({ index, cp, hex: hex(cp), kind });
  }
  return found;
}

// The nearest character before and after each position that is not itself
// default-ignorable ("" at either end of the text), built once per text in one
// forward and one backward sweep, so a run of direction marks costs one read
// per mark and never a walk across the run for each mark.
const neighborTables = new WeakMap();
function visibleNeighbors(chars) {
  // Only the array hiddenCharacters makes from a string reaches here; anything
  // else reads as no neighbors, never a walk to a length it carries.
  if (!Array.isArray(chars)) return { before: [], after: [] };
  let t = neighborTables.get(chars);
  if (t) return t;
  const n = chars.length, before = new Array(n), after = new Array(n);
  let seen = "";
  for (let j = 0; j < n; j++) { before[j] = seen; if (!QUICK.test(chars[j])) seen = chars[j]; }
  seen = "";
  for (let j = n - 1; j >= 0; j--) { after[j] = seen; if (!QUICK.test(chars[j])) seen = chars[j]; }
  t = { before, after };
  neighborTables.set(chars, t);
  return t;
}
// The allowances for the default-ignorable characters real text puts in a
// sentence (the list at the top of this file).
function allowedInContext(cp, chars, cps, i) {
  if (isDirectionMark(cp)) {
    const { before, after } = visibleNeighbors(chars);
    const prev = before[i], next = after[i];
    return !(WORDISH.test(prev) && WORDISH.test(next));
  }
  if (cp === 0x115f) return i + 1 < cps.length && isJungseong(cps[i + 1]);
  if (cp === 0x1160) return i > 0 && isChoseong(cps[i - 1]);
  if (cp === 0x34f) return i + 1 < chars.length && MARK.test(chars[i + 1]);
  if (cp === 0x17b4 || cp === 0x17b5) return i > 0 && KHMER.test(chars[i - 1]) && cps[i - 1] !== 0x17b4 && cps[i - 1] !== 0x17b5;
  if (cp >= 0x1bca0 && cp <= 0x1bca3) return i > 0 && i + 1 < cps.length && isDuployan(cps[i - 1]) && isDuployan(cps[i + 1]);
  if (isMusicFormat(cp)) return (i > 0 && isMusicSymbol(cps[i - 1])) || (i + 1 < cps.length && isMusicSymbol(cps[i + 1]));
  return false;
}

export const hasHiddenCharacters = (text) => hiddenCharacters(text).length > 0;

// Formatting carriers: the invisible characters a copy from a web page or a
// word processor leaves in ordinary text (a zero-width space at a line-break
// hint, a soft hyphen, a byte-order mark, a bidi mark around a URL). In text
// a BUYER wrote (a query, a wish) they are noise, not a message. TAG text,
// variation-selector runs and the invisible math operators are not on this
// list: nothing a person types puts them in a sentence, so they stay hidden
// text for the screen that runs after this.
const FORMATTING_CARRIERS = new Set([
  0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad, 0x200e, 0x200f, 0x61c,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

/** `text` with every formatting carrier the scan above reports removed: the
 *  zero-width space, word joiner and byte-order mark, the soft hyphen, the
 *  bidi controls, and U+200C / U+200D where no emoji or joining script needs
 *  them (an allowed joiner is not reported, so it is kept). The hidden text
 *  that is not a formatting carrier is left in place for the screen. For
 *  buyer text only; a listing is screened as written. */
export function stripFormattingCarriers(text) {
  const s = String(text || "");
  return removeAt(s, hiddenCharacters(s).filter((h) => FORMATTING_CARRIERS.has(h.cp)));
}

/** `text` with EVERY hidden character the scan reports removed: TAG text,
 *  zero-width and bidi controls, variation-selector carriers and soft hyphens.
 *  The allowances above are kept, since the scan does not report them. For
 *  third-party text at serve time; the listing screen still reads the text as
 *  written, so a finding is never hidden by this. */
export function stripHiddenCharacters(text) {
  const s = String(text ?? "");
  return removeAt(s, hiddenCharacters(s));
}

/** Caller-written text echoed into our own output, as a JSON string literal
 *  of at most `max` characters with every hidden character removed: a quote
 *  or line break in it is escaped, so it cannot close the quote and read on as
 *  our own words. The MCP connector's refusals and its prompt arguments
 *  (src/skills.js buildPromptMessages) use it. */
export function quotedCallerText(value, max = 80) {
  // Only a bounded prefix is scanned (room for the shown characters with
  // hidden ones among them), so the scan's cost never grows with the input.
  const raw = String(value ?? "");
  const scan = callerScanChars(max);
  const s = stripHiddenCharacters(raw.length > scan ? raw.slice(0, scan) : raw);
  return JSON.stringify(s.length > max ? s.slice(0, max) : s);
}
/** The prefix of caller text quotedCallerText scans for `max` shown characters. */
export const callerScanChars = (max) => Math.max(64, 8 * max);

function removeAt(s, drop) {
  if (!drop.length) return s;
  let out = "";
  let from = 0;
  for (const h of drop) {
    out += s.slice(from, h.index);
    from = h.index + String.fromCodePoint(h.cp).length;
  }
  return out + s.slice(from);
}
