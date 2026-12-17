// Citation density for a research report, after the synthesis and with no
// model call: code that adds a citation only where the report and the
// source text already prove it, keeps a list with the sentence that
// introduces it, and counts the paragraphs that still cite nothing.
//
// densifyCitations(prose, sourceText, sourceCount) answers
//   { prose, added, joined, paragraphs, uncited, uncitedDetail }
// where `sourceText(n)` is the text of source n (1..sourceCount) the model was
// given (null for a number that names no source). Three steps, in order:
//
//   1. A LIST KEEPS ITS LEAD-IN: a paragraph made only of list items, right
//      after a text paragraph whose last line ends with a colon ("Logical
//      replication supports [4]:"), is joined to it (the blank line between
//      them goes; markdown renders the same list). `joined` counts them.
//   2. A CITATION FOLLOWS ITS FIGURE OR QUOTE: a sentence (or list item) with
//      no [n] gets [n] when
//        - it repeats a figure (three or more digits, or a figure with a
//          currency sign, a percent sign or a decimal; a bare year never) that
//          another sentence of the report cites to source n, and source n's
//          own text holds that figure; or
//        - it quotes, between quotation marks, three or more words that one or
//          two sources' text holds word for word.
//      At most CARRY_MAX_TAGS tags per sentence. `added` counts the sentences.
//   3. COUNTED, NEVER REWRITTEN: a paragraph of more than UNCITED_MIN_WORDS
//      words (headings and tables aside) that still carries no [n] is counted
//      in `uncited`, with its opening words in `uncitedDetail` (at most
//      UNCITED_DETAIL_MAX). The closing note on what the material does not
//      cover is a list of gaps, not a claim, and is not counted.
// A citation is never moved, removed or renumbered, and no sentence's words
// change. Never throws: a failure inside answers the prose as given.

export const UNCITED_MIN_WORDS = 25;
export const UNCITED_DETAIL_MAX = 10;
export const CARRY_MAX_TAGS = 3;
const QUOTE_MIN_WORDS = 3;
const QUOTE_MIN_CHARS = 15;
const PROSE_MAX_CHARS = 400_000;
const SOURCE_MAX_CHARS = 200_000;

const TAG_RE = /\[(\d{1,3})\]/g;
const tagsOf = (s) => [...String(s).matchAll(TAG_RE)].map((m) => Number(m[1]));
const LIST_LINE = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+\S/;
const isHeading = (b) => /^[ \t]{0,3}#{1,6}[ \t]/.test(b);
const isTable = (b) => /^[ \t]*\|/.test(b);
const isList = (b) => {
  const lines = b.split("\n").filter((l) => l.trim());
  return lines.length > 0 && LIST_LINE.test(lines[0]) && lines.every((l) => LIST_LINE.test(l) || /^[ \t]{2,}\S/.test(l));
};
// The closing note the synthesis prompt asks for ("Not covered by the
// material"), or a paragraph that opens by saying what the material lacks.
const GAP_NOTE = /^[\s>*_#-]*(?:not covered by the material|the material (?:provided )?here does not (?:include|cover)|the material provided does not (?:include|cover))/i;
const wordCount = (b) => b.replace(TAG_RE, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

// A figure as the audit reads it (auditCitations): digits with their commas
// and decimals, a leading currency sign, a trailing percent sign; never digits
// glued to a word (a version, a code, a name).
const FIGURE_RE = /(?<![\p{L}\p{N}_.$])\$?\d[\d,]*(?:\.\d+)?%?(?![\p{L}\p{N}_])/gu;
const norm = (t) => String(t || "").replace(/[,\s]/g, "").toLowerCase();
const figureKey = (f) => norm(f).replace(/^\$/, "").replace(/%$/, "").replace(/\.$/, "");
// A source as figures are matched in it: thousands commas dropped, case
// folded, every other character kept, so a figure is read whole: "15" is
// not found inside "2015" or "15.5", nor "234" inside "1,234".
const figureHay = (t) => String(t || "").replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").toLowerCase();
/** Does `hay` (figureHay) hold the figure key `f` as a whole number? */
export function holdsFigure(hay, f) {
  if (!hay || !f) return false;
  for (let i = hay.indexOf(f); i >= 0; i = hay.indexOf(f, i + 1)) {
    const before = hay[i - 1] || "", after = hay.slice(i + f.length, i + f.length + 2);
    if (/[\d.]/.test(before) && !(before === "." && !/\d/.test(hay[i - 2] || ""))) continue;
    if (/^\d/.test(after) || /^[.,]\d/.test(after)) continue;
    return true;
  }
  return false;
}
function figuresOf(sentence) {
  const out = [];
  for (const m of sentence.replace(TAG_RE, " ").matchAll(FIGURE_RE)) {
    const f = m[0].replace(/(?<![,.])[,.]+$/, "");
    const digits = f.replace(/\D/g, "");
    const marked = /[$%.]/.test(f);
    if (!marked && /^(?:19|20)\d\d$/.test(digits)) continue;   // a year
    if (digits.length < 3 && !marked) continue;                 // a small count
    if (digits.length < 2) continue;
    out.push(figureKey(f));
  }
  return out;
}
const QUOTE_RE = /["\u201c]([^"\u201c\u201d\n]{3,400})["\u201d]/g;
const flatText = (t) => String(t || "").replace(/[\u201c\u201d]/g, "\"").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").toLowerCase();
function quotesOf(sentence) {
  const out = [];
  for (const m of sentence.matchAll(QUOTE_RE)) {
    const q = flatText(m[1]).trim();
    if (q.length >= QUOTE_MIN_CHARS && q.split(" ").filter(Boolean).length >= QUOTE_MIN_WORDS) out.push(q);
  }
  return out;
}

// A line split into sentences with the text between them kept, so a rebuild
// is the line as written.
const SENTENCE_SPLIT = /(?<=[.!?])(\s+)(?=\S)/;
function sentencesOf(line) { return line.split(SENTENCE_SPLIT); }

// Insert tags before the sentence's closing punctuation and any emphasis
// around it ("text [4].", "**text [4].**"), else at its end.
function withTags(sentence, tags) {
  const t = tags.map((n) => `[${n}]`).join("");
  // Trailing space is cut first, so the pattern reads a bounded tail (scripts/test-outside-text.js).
  const body = sentence.trimEnd();
  const m = /(?:\*\*|__|[*_])?[.!?:;]?(?:\*\*|__|[*_])?$/.exec(body);
  const tail = (m ? m[0] : "") + sentence.slice(body.length);
  return `${sentence.slice(0, sentence.length - tail.length)} ${t}${tail}`;
}

export function densifyCitations(prose, sourceText, sourceCount = 0) {
  try {
    return densify(prose, sourceText, sourceCount);
  } catch {
    const text = String(prose ?? "");
    return { prose: text, added: 0, joined: 0, paragraphs: 0, uncited: 0, uncitedDetail: [] };
  }
}
function densify(prose, sourceText, sourceCount) {
  const count = Math.max(0, Math.min(999, Math.floor(Number(sourceCount) || 0)));
  const text = String(prose || "");
  if (!text || text.length > PROSE_MAX_CHARS) return { prose: text, added: 0, joined: 0, paragraphs: 0, uncited: 0, uncitedDetail: [] };
  const texts = new Map();
  const srcText = (n) => {
    if (!texts.has(n)) {
      const t = sourceText(n);
      texts.set(n, typeof t === "string" ? t.slice(0, SOURCE_MAX_CHARS) : null);
    }
    return texts.get(n);
  };
  const normed = new Map();
  const srcNorm = (n) => { if (!normed.has(n)) normed.set(n, srcText(n) == null ? null : figureHay(srcText(n))); return normed.get(n); };
  const flat = new Map();
  const srcFlat = (n) => { if (!flat.has(n)) flat.set(n, srcText(n) == null ? null : flatText(srcText(n))); return flat.get(n); };

  // 1. A list keeps its lead-in.
  const parts = text.split(/(\n[ \t]*\n+)/);   // blocks at even indexes, separators at odd
  let joined = 0;
  for (let i = 2; i < parts.length; i += 2) {
    const prev = parts[i - 2], cur = parts[i];
    if (!isList(cur) || isHeading(prev) || isTable(prev) || isList(prev)) continue;
    const lastLine = prev.split("\n").filter((l) => l.trim()).pop() || "";
    // Ends in ":" (then an optional closing "**" or "__"), spaces aside: read from the trimmed end, in one pass.
    if (!lastLine.replace(TAG_RE, "").trimEnd().replace(/(?:\*\*|__)$/, "").trimEnd().endsWith(":")) continue;
    parts[i - 1] = "\n";
    joined++;
  }
  const blocks = [];
  for (let i = 0; i < parts.length; i += 2) {
    let block = parts[i];
    while (i + 1 < parts.length && parts[i + 1] === "\n") { block += `\n${parts[i + 2]}`; i += 2; }
    blocks.push({ block, sep: parts[i + 1] ?? "" });
  }

  // 2. A citation follows its figure or quote. The figures each source is
  // cited for, from every sentence that carries a tag.
  const citedFor = new Map();
  for (const { block } of blocks) {
    if (isHeading(block)) continue;
    for (const line of block.split("\n")) {
      for (const s of sentencesOf(line)) {
        const tags = tagsOf(s);
        if (!tags.length) continue;
        for (const f of figuresOf(s)) {
          let set = citedFor.get(f);
          if (!set) citedFor.set(f, (set = new Set()));
          for (const n of tags) set.add(n);
        }
      }
    }
  }
  let added = 0;
  for (const b of blocks) {
    if (isHeading(b.block) || isTable(b.block) || GAP_NOTE.test(b.block)) continue;
    b.block = b.block.split("\n").map((line) => sentencesOf(line).map((s, k) => {
      if (k % 2 === 1 || !s.trim() || tagsOf(s).length) return s;
      const tags = new Set();
      for (const f of figuresOf(s)) {
        for (const n of [...(citedFor.get(f) || [])].sort((a, c) => a - c)) {
          const hay = n >= 1 && n <= count ? srcNorm(n) : null;
          if (hay && holdsFigure(hay, f)) tags.add(n);
        }
      }
      for (const q of quotesOf(s)) {
        const holders = [];
        for (let n = 1; holders.length <= 2 && n <= count; n++) {
          const hay = srcFlat(n);
          if (hay && hay.includes(q)) holders.push(n);
        }
        if (holders.length >= 1 && holders.length <= 2) holders.forEach((n) => tags.add(n));
      }
      if (!tags.size) return s;
      added++;
      return withTags(s, [...tags].sort((a, c) => a - c).slice(0, CARRY_MAX_TAGS));
    }).join("")).join("\n");
  }

  // 3. Counted, never rewritten.
  let paragraphs = 0, uncited = 0;
  const uncitedDetail = [];
  for (const { block } of blocks) {
    if (isHeading(block) || isTable(block) || wordCount(block) <= UNCITED_MIN_WORDS) continue;
    paragraphs++;
    if (tagsOf(block).length || GAP_NOTE.test(block)) continue;
    uncited++;
    if (uncitedDetail.length < UNCITED_DETAIL_MAX) uncitedDetail.push(block.replace(/\s+/g, " ").trim().slice(0, 120));
  }
  return { prose: blocks.map((b) => b.block + b.sep).join(""), added, joined, paragraphs, uncited, uncitedDetail };
}
