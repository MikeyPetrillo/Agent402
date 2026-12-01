// Finds counted-pause waits for an outcome in a script's source.
//
// A counted wait is a loop bounded by an iteration count (`i < 400`,
// `tries++ < 50`) that pauses each turn (an awaited setTimeout promise or a
// sleep/wait/delay helper) and can end early on an outcome (a second term in
// its condition, or a break or return in its body). Its real limit is the
// count times the pause, and a loaded runner stretches every pause, so the
// wait gives up early and reads as the outcome never happening. The form that
// holds on any host is a deadline: `await waitUntil(cond, { deadlineMs })`
// (`scripts/lib/wait-until.js`).
//
// A loop with no early exit is a fixed run of pauses (a quiet period, or a
// driver that spaces its steps) and is not reported here.
//
// The reader is a small tokenizer (strings, templates, comments and regex
// literals skipped), not a parser: it needs loop headers, bodies and a few
// keywords, and nothing the repo does not already install.

const PAUSE_NAMES = /^(sleep|wait|delay|pause|nap|snooze|setTimeoutP|setTimeoutPromise|tick)$/i;
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>", "return", "typeof", "case", "do", "else", "in", "of", "void", "await", "yield", "&&", "||", "??", "==", "===", "!=", "!==", "<=", ">="]);
const PUNCT3 = ["===", "!==", "...", "**=", "<<=", ">>=", "&&=", "||=", "??=", ">>>"];
const PUNCT2 = ["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "++", "--", "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>", "?.", "&=", "|=", "^="];

export function tokenize(src) {
  const out = [];
  let i = 0, line = 1;
  const push = (t, kind, start, l) => out.push({ t, kind, start, line: l });
  const prevSig = () => out[out.length - 1];
  // Template nesting: a stack of brace depths at which a `${` opened.
  const tpl = [];
  let braceDepth = 0;
  const readTemplate = () => {
    // at a char inside a template (after ` or after the } closing a ${ })
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "\n") line++;
      if (ch === "`") { i++; return; }
      if (ch === "$" && src[i + 1] === "{") { i += 2; tpl.push(braceDepth); braceDepth++; push("${", "punct", i - 2, line); return; }
      i++;
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? src.length : e + 2; for (let k = i; k < end; k++) if (src[k] === "\n") line++; i = end; continue; }
    if (ch === "'" || ch === "\"") {
      const s = i, l = line; i++;
      while (i < src.length && src[i] !== ch) { if (src[i] === "\\") i++; else if (src[i] === "\n") break; i++; }
      i++; push(src.slice(s, i), "str", s, l); continue;
    }
    if (ch === "`") { const s = i, l = line; i++; readTemplate(); push("`", "str", s, l); continue; }
    if (ch === "/") {
      const p = prevSig();
      const regexOk = !p || (p.kind === "punct" && REGEX_PREV.has(p.t)) || (p.kind === "word" && REGEX_PREV.has(p.t));
      if (regexOk) {
        const s = i, l = line; i++;
        let cls = false;
        while (i < src.length && src[i] !== "\n") {
          if (src[i] === "\\") { i += 2; continue; }
          if (src[i] === "[") cls = true; else if (src[i] === "]") cls = false;
          else if (src[i] === "/" && !cls) break;
          i++;
        }
        i++; while (/[a-z]/i.test(src[i] || "")) i++;
        push(src.slice(s, i), "regex", s, l); continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) { const s = i; while (i < src.length && /[\w$]/.test(src[i])) i++; push(src.slice(s, i), "word", s, line); continue; }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) { const s = i; while (i < src.length && /[\w.]/.test(src[i])) i++; push(src.slice(s, i), "num", s, line); continue; }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    const p = PUNCT3.includes(three) ? three : PUNCT2.includes(two) ? two : ch;
    if (p === "{") braceDepth++;
    if (p === "}") {
      if (tpl.length && tpl[tpl.length - 1] === braceDepth - 1) { tpl.pop(); braceDepth--; push("}", "punct", i, line); i++; readTemplate(); continue; }
      braceDepth--;
    }
    push(p, "punct", i, line); i += p.length;
  }
  return out;
}

const OPEN = { "(": ")", "[": "]", "{": "}", "${": "}" };
function matchClose(toks, at) {
  let depth = 0;
  for (let k = at; k < toks.length; k++) {
    const t = toks[k].t;
    if (toks[k].kind === "punct" && OPEN[t]) depth++;
    else if (toks[k].kind === "punct" && (t === ")" || t === "]" || t === "}")) { depth--; if (depth === 0) return k; }
  }
  return toks.length - 1;
}

// The extent of a statement starting at `at`: a block, or up to the first
// `;` at depth 0 (a nested if/for/while header is stepped over).
function statementEnd(toks, at) {
  if (toks[at]?.t === "{") return matchClose(toks, at);
  let depth = 0;
  for (let k = at; k < toks.length; k++) {
    const { t, kind } = toks[k];
    if (kind === "punct" && OPEN[t]) depth++;
    else if (kind === "punct" && (t === ")" || t === "]" || t === "}")) { depth--; if (depth < 0) return k - 1; }
    else if (depth === 0 && kind === "punct" && t === ";") {
      // `if (...) a; else b;` keeps the else branch in the same statement.
      if (toks[k + 1]?.t === "else") continue;
      return k;
    }
  }
  return toks.length - 1;
}

function isPauseAt(toks, k) {
  // toks[k] is `await`
  const a = toks[k + 1], b = toks[k + 2], c = toks[k + 3];
  if (!a) return false;
  if (a.t === "new" && b?.t === "Promise" && c?.t === "(") {
    const end = matchClose(toks, k + 3);
    for (let q = k + 4; q < end; q++) if (toks[q].t === "setTimeout") return true;
    return false;
  }
  if (a.kind === "word" && b?.t === "(" && (PAUSE_NAMES.test(a.t) || a.t === "setTimeout")) return true;
  if (a.kind === "word" && b?.t === "." && c?.kind === "word" && toks[k + 4]?.t === "(" && (c.t === "setTimeout" || PAUSE_NAMES.test(c.t))) return true;
  return false;
}

// Facts about a loop body between [from, to]: a pause, and an early exit
// (return, a labeled break, or a break that is the loop's own). Nested
// function bodies are skipped; a break inside a nested loop or switch is its own.
function bodyFacts(toks, from, to) {
  let pause = false, exit = false;
  const innerEnds = [];
  for (let k = from; k <= to; k++) {
    while (innerEnds.length && k > innerEnds[innerEnds.length - 1]) innerEnds.pop();
    const { t, kind } = toks[k];
    if (kind !== "word" && t !== "=>") continue;
    if (t === "=>" && toks[k + 1]?.t === "{") { k = matchClose(toks, k + 1); continue; }
    if (t === "function") { let q = k + 1; while (q <= to && toks[q].t !== "(") q++; q = matchClose(toks, q) + 1; if (toks[q]?.t === "{") k = matchClose(toks, q); continue; }
    if (t === "await" && isPauseAt(toks, k)) pause = true;
    if (t === "return") exit = true;
    if (t === "break" && (toks[k + 1]?.kind === "word" && toks[k + 1].line === toks[k].line ? true : innerEnds.length === 0)) exit = true;
    if ((t === "for" || t === "while" || t === "switch") && toks[k + 1]?.t === "(") {
      const close = matchClose(toks, k + 1);
      innerEnds.push(statementEnd(toks, close + 1));
    }
    if (t === "do") innerEnds.push(statementEnd(toks, k + 1));
  }
  return { pause, exit };
}

function steppedNames(toks, from, to) {
  const names = new Set();
  for (let k = from; k <= to; k++) {
    const { t } = toks[k];
    if ((t === "++" || t === "--") ) {
      if (toks[k - 1]?.kind === "word") names.add(toks[k - 1].t);
      if (toks[k + 1]?.kind === "word") names.add(toks[k + 1].t);
    }
    // A step of one is a count; a larger step walks an offset over data.
    if ((t === "+=" || t === "-=") && toks[k - 1]?.kind === "word" && toks[k + 1]?.t === "1") names.add(toks[k - 1].t);
  }
  return names;
}

function conditionFacts(toks, from, to, stepped) {
  let counted = false, extra = false, depth = 0;
  for (let k = from; k <= to; k++) {
    const { t, kind } = toks[k];
    if (kind === "punct" && OPEN[t]) depth++;
    else if (kind === "punct" && (t === ")" || t === "]" || t === "}")) depth--;
    if (depth === 0 && (t === "&&" || t === "||")) extra = true;
    if (["<", "<=", ">", ">="].includes(t)) {
      const near = [toks[k - 1], toks[k - 2], toks[k + 1], toks[k + 2]];
      // A bound read off a collection (`i < list.length`) walks data, not time.
      let q = k + 1;
      while (toks[q]?.kind === "word" && toks[q + 1]?.t === "." && toks[q + 2]?.kind === "word") q += 2;
      const overData = q > k + 1 && (toks[q].t === "length" || toks[q].t === "size");
      if (!overData && near.some((x) => x && x.kind === "word" && stepped.has(x.t))) counted = true;
    }
  }
  return { counted, extra };
}

export function countedWaits(source) {
  const toks = tokenize(source);
  const found = [];
  for (let k = 0; k < toks.length; k++) {
    const { t, kind } = toks[k];
    if (kind !== "word") continue;
    if (toks[k - 1]?.t === ".") continue;
    let condFrom, condTo, headFrom, headTo, bodyFrom, bodyTo;
    if ((t === "for" || t === "while") && toks[k + 1]?.t === "(") {
      if (t === "while" && toks[k - 1]?.t === "}" && isDoTail(toks, k)) continue;
      const close = matchClose(toks, k + 1);
      headFrom = k + 2; headTo = close - 1;
      if (t === "for") {
        const semis = [];
        let depth = 0;
        for (let q = headFrom; q <= headTo; q++) {
          const x = toks[q];
          if (x.kind === "punct" && OPEN[x.t]) depth++;
          else if (x.kind === "punct" && (x.t === ")" || x.t === "]" || x.t === "}")) depth--;
          else if (depth === 0 && x.t === ";") semis.push(q);
        }
        if (semis.length !== 2) continue; // for-of / for-in
        condFrom = semis[0] + 1; condTo = semis[1] - 1;
      } else { condFrom = headFrom; condTo = headTo; }
      bodyFrom = close + 1; bodyTo = statementEnd(toks, bodyFrom);
    } else if (t === "do") {
      bodyFrom = k + 1; bodyTo = statementEnd(toks, bodyFrom);
      if (toks[bodyTo + 1]?.t !== "while" || toks[bodyTo + 2]?.t !== "(") continue;
      const close = matchClose(toks, bodyTo + 2);
      headFrom = condFrom = bodyTo + 3; headTo = condTo = close - 1;
    } else continue;
    const stepped = steppedNames(toks, headFrom, headTo);
    for (const n of steppedNames(toks, bodyFrom, bodyTo)) stepped.add(n);
    const c = conditionFacts(toks, condFrom, condTo, stepped);
    if (!c.counted) continue;
    const b = bodyFacts(toks, bodyFrom, bodyTo);
    if (b.pause && (c.extra || b.exit)) {
      const lineStart = source.lastIndexOf("\n", toks[k].start) + 1;
      const lineEnd = source.indexOf("\n", toks[k].start);
      found.push({ line: toks[k].line, text: source.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 160) });
    }
  }
  return found;
}

// `} while (...)` closing a do block.
function isDoTail(toks, k) {
  let depth = 0;
  for (let q = k - 1; q >= 0; q--) {
    const x = toks[q];
    if (x.kind === "punct" && (x.t === "}" || x.t === ")" || x.t === "]")) depth++;
    else if (x.kind === "punct" && OPEN[x.t]) { depth--; if (depth === 0) return toks[q - 1]?.t === "do"; }
  }
  return false;
}
