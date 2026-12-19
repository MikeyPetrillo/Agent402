// PDF text to markdown, and the count of its words. Pure, with no imports:
// the PDF text worker (pdf-text-worker.js) runs it beside the extraction, so a
// document whose text is millions of short lines holds that worker, under its
// deadline, and never the server's event loop.

/** Plain extracted PDF text -> readable markdown. Deterministic heuristics:
 *  blank-line paragraphs, short un-punctuated Title-Case/CAPS lines become
 *  headings, obvious bullets normalize to "-". The text layer's page markers
 *  ("-- 2 of 6 --") and running page headers ("Form X (Rev. 3-2024) Page 2")
 *  are dropped, never headings. A line is not a heading when it reads as prose
 *  continuing from the line before: it holds a comma, ends on a small joining
 *  word in lower case ("as a", "of the"; "Sign In" is a title), or opens on a
 *  number and reads as a sentence (numberedHeading). Exported for unit tests. */
export const PDF_PAGE_MARKER = /^--\s*\d+\s+of\s+\d+\s*--$/;
export const PDF_RUNNING_HEADER = /(?:^|\s)Page\s+\d+(?:\s+of\s+\d+)?$/i;
const JOINING_WORD = /\b(?:a|an|the|of|to|and|or|for|in|on|as|by|with|at|from|that|is|are|be)$/;
// A line reads as a title: every word is capitalized, a
// number, or a small word of up to three letters.
const titleWords = (words) => words.every((w) => /^[A-Z0-9("'\u201c]/.test(w) || w.length <= 3);
// A numbered line opening on one of these is a step to carry out, not a title.
const STEP_VERB = /^(?:add|ask|attach|choose|click|delete|do|enter|fill|follow|go|insert|install|keep|make|multiply|put|remove|save|see|send|submit|subtract|write)$/i;
// These also open titles ("Use of Proceeds", "Call to Order", "Open Issues"):
// a step only when the next word points at something ("Press the", "Sign here").
const STEP_OR_NOUN = /^(?:answer|call|check|close|complete|copy|download|find|mail|open|pay|place|press|print|read|repeat|run|select|set|sign|take|tap|turn|type|use|visit|wait)$/i;
const STEP_OBJECT = /^(?:the|a|an|your|this|that|these|those|it|us|here|all|each|any|only)$/i;
const isStep = (words) => STEP_VERB.test(words[0]) || (STEP_OR_NOUN.test(words[0]) && STEP_OBJECT.test(words[1] || ""));
/** Whether a line opening on a number is a heading: "2.1 Methods", "2. Related
 *  party transactions", "2024 Annual Report". Not one: a step ("1. Enter your
 *  name", "2. Press the button"; isStep), a number followed by a
 *  lower-case word ("1040 on line 1"), or a sentence of more than ten words. */
function numberedHeading(t) {
  const m = /^(\d+(?:\.\d+)*)\.?\s+(\S.*)$/.exec(t);
  const words = m[2].split(" ");
  if (!/^[A-Z]/.test(m[2]) || words.length > 10) return false;
  if (/^(?:19|20)\d{2}$/.test(m[1])) return titleWords(words); // a year opening a title
  return /^\d{1,2}(?:\.\d+)*$/.test(m[1]) && !isStep(words);
}
// A longer line is never a heading, so it is not normalized to find out.
const HEADING_SCAN_MAX = 400;
export function textToMarkdown(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  // A "Page N" line is a running header only when the same words recur on at
  // least two pages and, where the text layer marks its pages ("-- k of n --",
  // which closes page k), every copy names the page it sits on. A pointer to
  // another page ("Continued on Page 2", "Continued from Page 1") is the
  // author's text and stays; so does a header numbered apart from the physical
  // pages (after an unnumbered cover), as plain text, never a heading.
  const headerKey = (line) => line.replace(PDF_RUNNING_HEADER, "").trim().toLowerCase();
  const headerPage = (line) => Number((line.match(/Page\s+(\d+)(?:\s+of\s+\d+)?$/i) || [])[1]);
  const marked = lines.some((raw) => PDF_PAGE_MARKER.test(raw.trim()));
  const headerSeen = new Map(); // key -> { count, offsets: Set of N - page }
  {
    let p = 1;
    for (const raw of lines) {
      const line = raw.trim();
      if (PDF_PAGE_MARKER.test(line)) { p++; continue; }
      if (line.length <= 80 && PDF_RUNNING_HEADER.test(line)) {
        const k = headerKey(line);
        const seen = headerSeen.get(k) || { count: 0, pages: 0, lastPage: 0, offsets: new Set() };
        const n = headerPage(line);
        seen.count++;
        if (seen.lastPage !== p) { seen.pages++; seen.lastPage = p; }
        // Only a copy naming its own page counts; a number past the safe
        // range is not a page.
        seen.offsets.add(Number.isSafeInteger(n) && n === p ? 0 : NaN);
        headerSeen.set(k, seen);
      }
    }
  }
  const isRunningHeader = (line) => {
    if (line.length > 80 || !PDF_RUNNING_HEADER.test(line)) return false;
    const seen = headerSeen.get(headerKey(line));
    return Boolean(seen) && seen.count >= 2 && (!marked || (seen.pages >= 2 && seen.offsets.size === 1 && !seen.offsets.has(NaN)));
  };
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(para.join(" ").replace(/\s+/g, " ").trim());
    para = [];
  };
  const isHeading = (s) => {
    if (s.length > HEADING_SCAN_MAX) return false;
    const t = s.trim().replace(/\s+/g, " ");
    if (t.length < 3 || t.length > 80) return false;
    if (/[.;:,]$/.test(t) || /, /.test(t) || JOINING_WORD.test(t) || PDF_RUNNING_HEADER.test(t)) return false;
    if (/^\d+(\.\d+)*\.?\s+\S/.test(t)) return numberedHeading(t);
    if (t === t.toUpperCase() && /[A-Z]{3}/.test(t)) return true; // ALL CAPS
    const words = t.split(/\s+/);
    return words.length <= 8 && words.every((w) => /^[A-Z0-9(]/.test(w) || w.length <= 3);
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (PDF_PAGE_MARKER.test(line)) { flush(); continue; }
    if (isRunningHeader(line)) { flush(); continue; }
    if (/^[•◦▪‣·*]\s*/.test(line)) { flush(); out.push("- " + line.replace(/^[•◦▪‣·*]\s*/, "")); continue; }
    if (isHeading(line) && para.length === 0) { out.push("## " + line); continue; }
    para.push(line);
  }
  flush();
  return out.join("\n\n");
}

/** Words in the returned markdown: a heading or bullet mark alone is not one. */
export const markdownWords = (md) => String(md).split(/\s+/).filter((w) => /[^#-]/.test(w)).length;
