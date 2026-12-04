// Text passes that read their input once, for text written outside this server
// (a fetched page, an API answer, an error body). Pure, no imports.

/** `s` with every <...> replaced by `by`: the same text as
 *  s.replace(/<[^>]+>/g, by). Only what comes before the last ">" can hold one. */
export function withoutTags(s, by = " ") {
  const end = s.lastIndexOf(">") + 1;
  return end ? s.slice(0, end).replace(/<[^>]+>/g, by) + s.slice(end) : s;
}

/** `s` with every <name ...>...</name> element replaced by `by`, for each of
 *  `names`: an element that is never closed is left as it is. */
export function withoutElements(s, names, by = " ") {
  const open = new RegExp(`<(${names.join("|")})\\b`, "gi");
  const close = Object.fromEntries(names.map((n) => [n, new RegExp(`</${n}>`, "gi")]));
  const unclosed = new Set();
  let out = "", at = 0;
  for (let m = open.exec(s); m && unclosed.size < names.length; m = open.exec(s)) {
    const name = m[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const gt = s.indexOf(">", open.lastIndex);
    if (gt < 0) break;
    close[name].lastIndex = gt + 1;
    const c = close[name].exec(s);
    if (!c) { unclosed.add(name); continue; }
    out += s.slice(at, m.index) + by;
    at = open.lastIndex = close[name].lastIndex;
  }
  return out + s.slice(at);
}

/** `s` with tags removed until none is left, so a tag that only appears once
 *  another is removed goes too: /<\/?[a-z][^<>]*>/gi repeated to its end. */
export function withoutNestedTags(s) {
  if (!s.includes("<") || !s.includes(">")) return s;
  const out = [], opens = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "<") opens.push(out.length);
    else if (c === ">") {
      const at = opens.pop();
      if (at !== undefined && /[a-z]/i.test(out[out[at + 1] === "/" ? at + 2 : at + 1] ?? "")) { out.length = at; continue; }
      opens.length = 0; // this ">" stays, so no earlier "<" can reach past it
    }
    out.push(c);
  }
  return out.join("");
}

/** Replace every bracketed label followed by a target: `open` ("[" or "!["), a
 *  label with no "]" (and no line break unless `lines`), "]", then what `tail`
 *  reads. `tail(s, at)` is given the place after the "]" and answers
 *  { end, value } or null; `min` is the shortest label; `write(whole, label, value)` gives the new text. */
export function replaceLabelled(s, open, tail, write, { lines = false, min = 0 } = {}) {
  let out = "", at = 0, kept = 0;
  for (let close = s.indexOf("]"); close >= 0; close = s.indexOf("]", at)) {
    const part = s.slice(at, close);
    const start = part.indexOf(open, lines ? 0 : part.lastIndexOf("\n") + 1);
    const t = start < 0 || part.length - start - open.length < min ? null : tail(s, close + 1);
    if (!t) { at = close + 1; continue; }
    out += s.slice(kept, at + start) + write(s.slice(at + start, t.end), part.slice(start + open.length), t.value);
    at = kept = t.end;
  }
  return out + s.slice(kept);
}

/** A reader for `head`, a run of characters outside `stop`, then `rest` (sticky),
 *  that finds each run's end once however many places it is asked from. */
export function runTail(head, stop, rest) {
  let stopAt = -1, after = null, known = false;
  return (s, at) => {
    head.lastIndex = at;
    if (!head.exec(s)) return null;
    const from = head.lastIndex;
    if (!known || stopAt < from) {
      known = true;
      stop.lastIndex = from;
      const m = stop.exec(s);
      stopAt = m ? m.index : Infinity;
      rest.lastIndex = stopAt;
      after = m && rest.exec(s) ? rest.lastIndex : null;
    }
    return after === null ? null : { end: after, value: s.slice(from, stopAt) };
  };
}
