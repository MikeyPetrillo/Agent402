// Linear readers for the shell's own passes over a rendered page (the page
// head marks and the off-site link marks in src/ledger-chrome.js). Each reads
// the markup exactly as the regular expression named beside it would under a
// global exec loop, but in time linear in the page: a backtracking expression
// retried at every "<" is quadratic on a run of unclosed comments, quotes or
// tags, and a page carries text other people wrote. The answers are measured
// or used to place a class, never decoded into markup.

const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = (c) => isAlpha(c) || (c >= 48 && c <= 57) || c === 45;
const boundaryAt = (s, i) => isWord(s.charCodeAt(i - 1)) !== isWord(s.charCodeAt(i));
// Where a candidate starts: fixed names, each a literal with no repetition
// before the name, so a search is one pass. (?![A-Za-z0-9_]) is \b after a
// name. Each is used synchronously from a lastIndex set just before.
const ANCHOR_START = /<a(?![A-Za-z0-9_])/gi;
const OPEN_OR_CLOSE = { div: /<\/?div(?![A-Za-z0-9_])/gi, span: /<\/?span(?![A-Za-z0-9_])/gi };
const RAW_START = /<(?:(script|style|textarea|title|pre)(?![A-Za-z0-9_])|!--)/gi;
const RAW_CLOSE = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi, textarea: /<\/textarea\s*>/gi, title: /<\/title\s*>/gi, pre: /<\/pre\s*>/gi };

// A reader over one string. A walk that finds no tag end is remembered by
// position, so no stretch of the page is walked twice.
export function htmlTagReader(s) {
  s = String(s);
  const n = s.length;
  // A ", ' or > read outside quotes from which no tag closes. A tag that
  // closes moves the reader past its ">", so only a failed walk is ever met again.
  const dead = new Set();
  let noCommentClose = Infinity; // a "<!--" at or after this index has no "-->" after it
  const noRawClose = new Map(); // raw element name -> index from which no closing tag follows
  const SPECIAL = /["'>]/g;
  const scan = (p) => { SPECIAL.lastIndex = p; const m = SPECIAL.exec(s); return m ? m.index : n; };
  // The first ", ' or > after a tag's name. Names come in page order, so the
  // last answer serves every name that ends before it.
  let lastFrom = -1, lastAt = -1;
  const firstSpecial = (p) => {
    if (p >= lastFrom && p <= lastAt) return lastAt;
    lastFrom = p;
    lastAt = scan(p);
    return lastAt;
  };
  // The index past the ">" that closes a tag whose attributes start at p, as
  // (?:"[^"]*"|'[^']*'|[^'">])*> reads it; -1 when the tag never closes.
  function tagEnd(p) {
    const path = [];
    let r, q = firstSpecial(p);
    for (;;) {
      if (q >= n) { r = -1; break; }
      if (dead.has(q)) { r = -1; break; }
      path.push(q);
      const c = s.charCodeAt(q);
      if (c === 62) { r = q + 1; break; }
      const close = s.indexOf(c === 34 ? '"' : "'", q + 1);
      if (close < 0) { r = -1; break; }
      q = scan(close + 1);
    }
    if (r < 0) for (const x of path) dead.add(x);
    return r;
  }
  // The next comment or tag at or after `from`, read as
  // /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/g:
  // { index, end, closing, name } (name null for a comment), or null.
  function nextTag(from) {
    let i = from;
    for (;;) {
      const j = s.indexOf("<", i);
      if (j < 0) return null;
      i = j + 1;
      if (j < noCommentClose && s.startsWith("<!--", j)) {
        const k = s.indexOf("-->", j + 4);
        if (k >= 0) return { index: j, end: k + 3, closing: false, name: null };
        noCommentClose = j;
      }
      let p = j + 1;
      const closing = s.charCodeAt(p) === 47;
      if (closing) p++;
      if (!isAlpha(s.charCodeAt(p))) continue;
      let e = p + 1;
      while (e < n && isNameChar(s.charCodeAt(e))) e++;
      while (e > p + 1 && !boundaryAt(s, e)) e--;
      if (!boundaryAt(s, e)) continue;
      const end = tagEnd(e);
      if (end < 0) continue;
      return { index: j, end, closing, name: s.slice(p, e) };
    }
  }
  // The next anchor opening tag at or after `from`, read as
  // /<a\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi: { index, end }, or null.
  function nextAnchor(from) {
    const re = ANCHOR_START;
    re.lastIndex = from;
    for (let m; (m = re.exec(s)); ) {
      const end = tagEnd(m.index + 2);
      if (end >= 0) return { index: m.index, end };
      re.lastIndex = m.index + 1;
    }
    return null;
  }
  // The next opening or closing div or span tag (`name`) at or after `from`,
  // read as /<(\/?)div\b[^>]*>/gi (or span): { index, end, closing }, or null.
  function nextOpenOrClose(name, from) {
    const re = OPEN_OR_CLOSE[name];
    re.lastIndex = from;
    const m = re.exec(s);
    if (!m) return null;
    const gt = s.indexOf(">", m.index + m[0].length);
    if (gt < 0) return null;
    return { index: m.index, end: gt + 1, closing: m[0].charCodeAt(1) === 47 };
  }
  // The next raw element (script, style, textarea, title or pre, its body
  // included) or comment at or after `from`, read as
  // /<(script|style|textarea|title|pre)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi:
  // { index, end }, or null.
  function nextRawOrComment(from) {
    const re = RAW_START;
    re.lastIndex = from;
    for (let m; (m = re.exec(s)); ) {
      const j = m.index;
      re.lastIndex = j + 1;
      if (m[1]) {
        const name = m[1].toLowerCase();
        const gt = s.indexOf(">", j + m[0].length);
        const shut = gt < 0 ? -1 : closeOf(name, gt + 1);
        if (shut >= 0) return { index: j, end: shut };
        continue;
      }
      if (j < noCommentClose) {
        const k = s.indexOf("-->", j + 4);
        if (k >= 0) return { index: j, end: k + 3 };
        noCommentClose = j;
      }
    }
    return null;
  }
  // The index past the first </name\s*> at or after `from`; -1 when none.
  function closeOf(name, from) {
    if (from >= (noRawClose.get(name) ?? Infinity)) return -1;
    const re = RAW_CLOSE[name];
    re.lastIndex = from;
    const m = re.exec(s);
    if (!m) { noRawClose.set(name, from); return -1; }
    return m.index + m[0].length;
  }
  return { nextTag, nextAnchor, nextOpenOrClose, nextRawOrComment };
}

// The text of a stretch of markup between its tags, read as
// str.split(/<[^>]*>/) in time linear in its length.
export function textPartsOutsideTags(str) {
  const s = String(str);
  const parts = [];
  let i = 0;
  for (;;) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) break;
    parts.push(s.slice(i, lt));
    i = gt + 1;
  }
  parts.push(s.slice(i));
  return parts;
}

// The text of a stretch of markup with its tags taken out, read as
// str.replace(/<[^>]*>/g, "") in time linear in its length. The answer is
// only measured (its length, whether any is left), never written into a page.
export function textOutsideTags(str) {
  return textPartsOutsideTags(str).join("");
}

// A link text's trailing arrow, read as
// /(?:\s|&#160;|&nbsp;)*(?:→|&rarr;|&#8594;)(\s*(?:<\/[a-z]+>\s*)*)$/i.exec(text)
// from the end in time linear in its length: { index, tail } (where the
// spaces before the arrow start, and the closing tags and spaces after it),
// or null when the text does not end in the arrow.
const SPACE = /\s/;
const endsWithCi = (s, end, word) => end >= word.length && s.slice(end - word.length, end).toLowerCase() === word;
export function trailingArrow(text) {
  const s = String(text);
  let t = s.length;
  for (;;) {
    if (t > 0 && SPACE.test(s[t - 1])) { t--; continue; }
    if (t > 0 && s.charCodeAt(t - 1) === 62) {
      let k = t - 1;
      while (k > 0 && isAlpha(s.charCodeAt(k - 1))) k--;
      if (k < t - 1 && k >= 2 && s.charCodeAt(k - 1) === 47 && s.charCodeAt(k - 2) === 60) { t = k - 2; continue; }
    }
    break;
  }
  let a = -1;
  if (t > 0 && s[t - 1] === "→") a = t - 1;
  else if (endsWithCi(s, t, "&rarr;")) a = t - 6;
  else if (endsWithCi(s, t, "&#8594;")) a = t - 7;
  if (a < 0) return null;
  let i = a;
  for (;;) {
    if (i > 0 && SPACE.test(s[i - 1])) i--;
    else if (endsWithCi(s, i, "&#160;")) i -= 6;
    else if (endsWithCi(s, i, "&nbsp;")) i -= 6;
    else break;
  }
  return { index: i, tail: s.slice(t) };
}
